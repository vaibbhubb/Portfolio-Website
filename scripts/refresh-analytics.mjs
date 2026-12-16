import { readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const start = '2026-08-27';
const endpoint = 'https://vaibbhubb.goatcounter.com/api/v0/stats/hits';
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const count = n => Number.isSafeInteger(n) && n >= 0;

function daysBetween(first, last) {
  const date = new Date(first + 'T00:00:00Z');
  const result = [];
  while (date.toISOString().slice(0, 10) <= last) {
    result.push(date.toISOString().slice(0, 10));
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return result;
}

export function validatePage(payload, expectedDays) {
  if (!payload || typeof payload.more !== 'boolean' || !count(payload.total) ||
      !(Array.isArray(payload.hits) || (payload.hits === null && payload.total === 0 && !payload.more))) {
    throw new Error('Unexpected GoatCounter response schema.');
  }
  const hits = (payload.hits ?? []).map(hit => {
    if (!hit || !Number.isSafeInteger(hit.path_id) || hit.path_id <= 0 || typeof hit.path !== 'string' ||
        typeof hit.title !== 'string' || typeof hit.event !== 'boolean' || !count(hit.count) ||
        !Array.isArray(hit.stats) || hit.stats.length !== expectedDays.length) {
      throw new Error('Invalid or incomplete GoatCounter page row.');
    }
    const stats = hit.stats.map((row, i) => {
      if (!row || row.day !== expectedDays[i] || !count(row.daily) ||
          !Array.isArray(row.hourly) || row.hourly.length !== 24 || !row.hourly.every(count) ||
          row.hourly.reduce((sum, n) => sum + n, 0) !== row.daily) {
        throw new Error('Invalid or incomplete GoatCounter day row.');
      }
      return { day: row.day, daily: row.daily, hourly: row.hourly };
    });
    if (stats.reduce((sum, d) => sum + d.daily, 0) !== hit.count) {
      throw new Error('GoatCounter page counts did not reconcile.');
    }
    return { path_id: hit.path_id, path: hit.path, title: hit.title, event: hit.event, count: hit.count, stats };
  });
  if (hits.reduce((sum, hit) => sum + hit.count, 0) !== payload.total) {
    throw new Error('GoatCounter response totals did not reconcile.');
  }
  return hits;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function requestPage(url, key, { fetcher = fetch, wait = sleep } = {}) {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response;
    try {
      response = await fetcher(url, {
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(45000),
      });
    } catch {
      if (attempt === maxAttempts) throw new Error('GoatCounter connection failed after bounded retries.');
      console.warn('GoatCounter connection failed; retrying.');
    }
    if (response?.ok) {
      try {
        return await response.json();
      } catch {
        throw new Error('GoatCounter returned invalid JSON.');
      }
    }
    if (response) {
      const retryable = response.status === 404 || response.status === 429 || response.status >= 500;
      // Do not print response bodies or credentials in the public workflow logs.
      if (!retryable || attempt === maxAttempts) throw new Error('GoatCounter returned HTTP ' + response.status + '.');
      console.warn('GoatCounter returned HTTP ' + response.status + '; retrying.');
    }
    await wait(15000 * 2 ** (attempt - 1));
  }
}

export async function collectSnapshot({ key, end, through = end, previous, fetcher, wait, timestamp = () => new Date().toISOString() }) {
  if (!key?.trim()) throw new Error('Set GOATCOUNTER_API_KEY in the repository Actions secrets.');
  if (!datePattern.test(end) || end < start || !Number.isFinite(Date.parse(end))) {
    throw new Error('Invalid analytics end date.');
  }
  if (!datePattern.test(through) || through < start || through > end || !Number.isFinite(Date.parse(through))) {
    throw new Error('Invalid analytics coverage date.');
  }
  const expectedDays = daysBetween(start, end);
  const seen = new Set();
  const hits = [];
  for (let page = 0; page < 10; page++) {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({ start, end, limit: '100' });
    if (seen.size) url.searchParams.set('exclude_paths', [...seen].join(','));
    const result = await requestPage(url, key, { fetcher, wait });
    const rows = validatePage(result, expectedDays);
    for (const row of rows) {
      if (seen.has(row.path_id)) throw new Error('GoatCounter pagination returned duplicate page IDs.');
      seen.add(row.path_id);
      hits.push(row);
    }
    if (result.more && rows.length === 0) throw new Error('GoatCounter pagination returned no progress.');
    if (result.more) continue;

    // Ask for the current day as an upper sentinel, then discard it. This
    // keeps the last published day complete even if a date-only API end is midnight.
    const coveredHits = hits.map(row => {
      const stats = row.stats.filter(day => day.day <= through);
      return { ...row, count: stats.reduce((sum, day) => sum + day.daily, 0), stats };
    }).filter(row => row.count > 0);
    const total = coveredHits.reduce((sum, row) => sum + row.count, 0);
    if (!count(total)) throw new Error('Analytics total is outside the supported range.');
    if (total === 0 && previous?.total > 0) {
      throw new Error('Refusing to replace a nonempty analytics snapshot with an unexpected zero.');
    }
    const priorEnd = previous?.snapshot?.through;
    if (typeof priorEnd === 'string' && priorEnd > through) {
      throw new Error('Refusing to replace the latest analytics snapshot with an older one.');
    }
    return { hits: coveredHits, total, more: false, snapshot: { fetched_at: timestamp(), through } };
  }
  throw new Error('GoatCounter pagination exceeded the supported depth; keeping the last good snapshot.');
}

export function serialize(snapshot) {
  // Also safe if an exported value is ever inlined into HTML.
  const json = JSON.stringify(snapshot).replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return { json: json + '\n', javascript: 'window.GOATCOUNTER_DATA = ' + json + ';\n' };
}

async function main() {
  const previous = JSON.parse(await readFile('analytics/data.json', 'utf8'));
  const now = new Date();
  const end = now.toISOString().slice(0, 10);
  now.setUTCDate(now.getUTCDate() - 1);
  const through = now.toISOString().slice(0, 10);
  const snapshot = await collectSnapshot({ key: process.env.GOATCOUNTER_API_KEY, end, through, previous });
  const { json, javascript } = serialize(snapshot);
  await writeFile('analytics/data.json.tmp', json);
  await writeFile('analytics/data.js.tmp', javascript);
  await rename('analytics/data.json.tmp', 'analytics/data.json');
  await rename('analytics/data.js.tmp', 'analytics/data.js');
  console.log('Validated snapshot: ' + snapshot.total + ' views across ' + snapshot.hits.length + ' paths through ' + snapshot.snapshot.through + '.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Analytics update failed.');
    process.exitCode = 1;
  });
}
