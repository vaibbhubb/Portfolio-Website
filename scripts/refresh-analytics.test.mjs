import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { collectSnapshot, requestPage, serialize, validatePage } from './refresh-analytics.mjs';

const day = '2026-08-27';
const hours = n => [n, ...Array(23).fill(0)];
const row = (id, n) => ({ path_id: id, path: '/page-' + id, title: 'Page ' + id, event: false, count: n, stats: [
  { day, daily: n, hourly: hours(n) },
] });
const api = (hits, total, more = false) => ({ hits, total, more });
const valid = api([row(1, 4)], 4);
const options = overrides => ({
  key: 'test-key',
  end: day,
  wait: async () => {},
  timestamp: () => '2026-08-27T02:17:00.000Z',
  ...overrides,
});
const response = (payload, status = 200) => ({
  status, ok: status === 200, json: async () => payload,
});

test('retries a transient 404, including the recorded production response', async () => {
  let calls = 0;
  const result = await requestPage(new URL('https://example.invalid/'), 'test-key', {
    fetcher: async (_url, config) => {
      assert.equal(config.redirect, 'error');
      return ++calls === 1 ? response({ error: 'not found' }, 404) : response(valid);
    },
    wait: async () => {},
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, valid);
});

test('fails after bounded attempts and does not retry authorization errors', async () => {
  for (const [status, attempts] of [[404, 4], [401, 1], [403, 1]]) {
    let calls = 0;
    await assert.rejects(requestPage('https://example.invalid/', 'test-key', {
      fetcher: async () => { calls++; return response({}, status); },
      wait: async () => {},
    }), new RegExp('HTTP ' + status));
    assert.equal(calls, attempts);
  }
  await assert.rejects(collectSnapshot(options({ key: '', fetcher: () => assert.fail('must not request') })), /Actions secrets/);
});

test('rejects incomplete dates, malformed data, and counts that do not reconcile', () => {
  const broken = row(1, 4);
  assert.throws(() => validatePage(valid, [day, '2026-08-28']), /incomplete/);
  assert.throws(() => validatePage({ error: 'not found' }, [day]), /schema/);
  assert.throws(() => validatePage(api([broken], 8), [day]), /totals did not reconcile/);
  broken.stats[0].hourly[0] = 9;
  assert.throws(() => validatePage(api([broken], 4), [day]), /day row/);
});

test('fetches all result pages, validates each, and marks the covered date', async () => {
  let pages = 0;
  const snapshot = await collectSnapshot(options({
    fetcher: async url => {
      ++pages;
      if (pages === 1) {
        assert.equal(url.searchParams.get('exclude_paths'), null);
        return response(api([row(1, 4)], 4, true));
      }
      assert.equal(url.searchParams.get('exclude_paths'), '1');
      return response(api([row(2, 3)], 3));
    },
  }));
  assert.equal(pages, 2);
  assert.equal(snapshot.total, 7);
  assert.equal(snapshot.more, false);
  assert.equal(snapshot.snapshot.through, day);
  assert.equal(snapshot.hits.length, 2);
});

test('publishes complete days only and recalculates all counts after trimming today', async () => {
  const nextDay = '2026-08-28';
  const page = row(1, 4);
  page.stats.push({ day: nextDay, daily: 3, hourly: hours(3) });
  page.count = 7;
  const snapshot = await collectSnapshot(options({
    end: nextDay, through: day,
    fetcher: async url => {
      assert.equal(url.searchParams.get('end'), nextDay);
      return response(api([page], 7));
    },
  }));
  assert.equal(snapshot.snapshot.through, day);
  assert.equal(snapshot.total, 4);
  assert.equal(snapshot.hits[0].count, 4);
  assert.deepEqual(snapshot.hits[0].stats.map(stat => stat.day), [day]);
});

test('rejects repeated pages and never replaces known traffic with unexplained zero', async () => {
  await assert.rejects(collectSnapshot(options({
    fetcher: async () => response(api([row(1, 4)], 4, true)),
  })), /duplicate page IDs/);
  await assert.rejects(collectSnapshot(options({
    previous: valid,
    fetcher: async () => response(api([], 0)),
  })), /unexpected zero/);
  await assert.rejects(collectSnapshot(options({
    previous: { ...valid, snapshot: { through: '2026-08-28' } },
    fetcher: async () => response(valid),
  })), /older one/);
});

test('JSON and legacy bundled JS always contain the same escaped snapshot', () => {
  const sample = api([{ ...row(1, 4), title: 'Less than < and emoji 🙌' }], 4);
  const { json, javascript } = serialize(sample);
  assert.ok(!json.includes('<'));
  const sandbox = { window: {} };
  vm.runInNewContext(javascript, sandbox);
  assert.equal(JSON.stringify(sandbox.window.GOATCOUNTER_DATA), JSON.stringify(sample));
  assert.deepEqual(JSON.parse(json), sample);
});

test('dashboard shows last-good coverage and no invented views for an uncovered date', async () => {
  const html = await readFile('analytics/index.html', 'utf8');
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
  const els = new Map();
  const document = {
    addEventListener() {},
    getElementById(id) {
      if (!els.has(id)) els.set(id, { dataset: {} });
      return els.get(id);
    },
  };
  const sandbox = { document, window: {} };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  const data = sandbox.normalizeData(valid);
  assert.equal(data.through, day);
  assert.equal(data.hits[0].stats.length, 1);
  assert.equal(sandbox.normalizeData({ ...valid, more: true }), null);
  assert.equal(sandbox.normalizeData({ ...valid, total: 0 }), null);
  sandbox.renderFreshness(data, true);
  assert.match(els.get('snapshot-note').textContent, /Traffic through.*Showing the bundled.*out of date/);
  sandbox.updateToday(null);
  assert.equal(els.get('stat-today').textContent, '—');
});

test('committed snapshot reconciles with the dashboard and GoatCounter schema', async () => {
  const data = JSON.parse(await readFile('analytics/data.json', 'utf8'));
  const days = data.hits[0].stats.map(x => x.day);
  const hits = validatePage(data, days);
  assert.equal(hits.reduce((sum, item) => sum + item.count, 0), data.total);
});
