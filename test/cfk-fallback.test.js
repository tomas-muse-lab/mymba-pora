import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runJob } from '../scripts/job.js';
import { buildDataset, reuseCfk } from '../scripts/build-dataset.js';
import { fetchCfk } from '../scripts/fetch-cfk.js';
import { computeVerdict } from '../src/verdict.js';

const read = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const raw = {
  cfk: { items: read('cfk-raw.json'), parents: read('cfk-parents-raw.json'), fetchedAt: '2026-11-16T15:46:18.010Z', sourceUrl: 'u' },
  lb: { items: read('lb-raw.json'), fetchedAt: 't', sourceUrl: 'u' },
  cfi: { items: read('cfi-raw.json'), fetchedAt: 't', sourceUrl: 'u' },
};
const SMALL = { cfk: 1, lb: 1, cfi: 1 };
const PRIVATE = Object.assign(new Error('Cruelty-Free Kitty page 1: HTTP 401 (cfk_rest_private)'), { status: 401, code: 'cfk_rest_private' });

// A job whose CFK fetch throws `cfkError`, run against the dataset an earlier successful run produced.
async function run({ cfkError, previous, minimums = SMALL, lbFails = false } = {}) {
  const writes = [];
  const logs = [];
  const deps = {
    fetchers: {
      cfk: async () => { if (cfkError) throw cfkError; return raw.cfk; },
      lb: async () => { if (lbFails) throw new Error('boom'); return raw.lb; },
      cfi: async () => raw.cfi,
    },
    loadPrevious: () => previous ?? null,
    loadAliases: () => ({}),
    refreshDetails: async () => ({}),
    write: (out) => writes.push(out),
    log: (m) => logs.push(m),
    minimums,
  };
  const result = await runJob(deps).then(() => null, (e) => e);
  return { error: result, writes, logs };
}

const firstRun = async () => (await run()).writes[0].dataset;

test('a cfk_rest_private 401 reuses the previous CFK entries, warns with the data date and stamps the dataset', async () => {
  const previous = await firstRun();
  const { error, writes, logs } = await run({ cfkError: PRIVATE, previous });
  assert.equal(error, null);
  assert.equal(writes.length, 1);
  const { dataset } = writes[0];
  assert.deepEqual(dataset.cfk_stale, { reason: 'cfk_rest_private', data_date: '2026-11-16T15:46:18.010Z' });
  assert.deepEqual(dataset.counts, previous.counts);
  const warning = logs.find((m) => m.includes('cfk_rest_private'));
  assert.match(warning, /^warning: .*2026-11-16/);
  assert.deepEqual(
    dataset.brands.filter((b) => b.sources.cfk).map((b) => b.sources.cfk),
    previous.brands.filter((b) => b.sources.cfk).map((b) => b.sources.cfk),
  );
});

test('the reused date stays the original one across consecutive stale runs', async () => {
  const stale = (await run({ cfkError: PRIVATE, previous: await firstRun() })).writes[0].dataset;
  const again = (await run({ cfkError: PRIVATE, previous: stale })).writes[0].dataset;
  assert.equal(again.cfk_stale.data_date, '2026-11-16T15:46:18.010Z');
});

test('a successful CFK fetch refreshes the entries and clears the stale stamp', async () => {
  const stale = (await run({ cfkError: PRIVATE, previous: await firstRun() })).writes[0].dataset;
  const { error, writes } = await run({ previous: stale });
  assert.equal(error, null);
  assert.equal('cfk_stale' in writes[0].dataset, false);
  const fetchedAt = new Set(writes[0].dataset.brands.map((b) => b.sources.cfk?.fetched_at).filter(Boolean));
  assert.deepEqual([...fetchedAt], [raw.cfk.fetchedAt]);
});

test('Verdicts and Notes of CFK-only brands are the same through the fallback', async () => {
  const previous = await firstRun();
  const { dataset } = (await run({ cfkError: PRIVATE, previous })).writes[0];
  const cfkOnly = previous.brands.filter((b) => Object.keys(b.sources).join() === 'cfk');
  assert.ok(cfkOnly.length > 0);
  for (const before of cfkOnly) {
    const after = dataset.brands.find((b) => b.key === before.key);
    assert.deepEqual(computeVerdict(after), computeVerdict(before));
  }
});

test('other CFK failures stay fatal and write nothing', async () => {
  const previous = await firstRun();
  const cases = {
    'HTTP 500': Object.assign(new Error('page 1: HTTP 500'), { status: 500 }),
    '401 with another code': Object.assign(new Error('page 1: HTTP 401 (rest_forbidden)'), { status: 401, code: 'rest_forbidden' }),
    'cfk_rest_private code on another status': Object.assign(new Error('page 1: HTTP 403'), { status: 403, code: 'cfk_rest_private' }),
    'network error': new Error('fetch failed'),
  };
  for (const [name, cfkError] of Object.entries(cases)) {
    const { error, writes } = await run({ cfkError, previous });
    assert.match(error?.message ?? '', /Cruelty-Free Kitty fetch failed/, name);
    assert.equal(writes.length, 0, name);
  }
});

test('cfk_rest_private with no previous CFK data is fatal', async () => {
  for (const previous of [null, { counts: {}, brands: [{ name: 'X', key: 'x', sources: {} }] }]) {
    const { error, writes } = await run({ cfkError: PRIVATE, previous });
    assert.match(error?.message ?? '', /Cruelty-Free Kitty fetch failed/);
    assert.equal(writes.length, 0);
  }
});

test('the fallback leaves other Source failures and count rails fatal', async () => {
  const previous = await firstRun();
  const lb = await run({ cfkError: PRIVATE, previous, lbFails: true });
  assert.match(lb.error.message, /Leaping Bunny fetch failed/);
  assert.equal(lb.writes.length, 0);
  const regressed = await run({ cfkError: PRIVATE, previous: { ...previous, counts: { ...previous.counts, lb: 100 } } });
  assert.match(regressed.error.message, /Leaping Bunny/);
  assert.equal(regressed.writes.length, 0);
});

test('fetchCfk reports WordPress error status and code from a non-OK response', async () => {
  const body = { code: 'cfk_rest_private', message: 'Authentication required.', data: { status: 401 } };
  const err = await fetchCfk({ fetchImpl: async () => Response.json(body, { status: 401 }), delayMs: 0 }).catch((e) => e);
  assert.equal(err.status, 401);
  assert.equal(err.code, 'cfk_rest_private');
  assert.match(err.message, /HTTP 401/);
  const plain = await fetchCfk({ fetchImpl: async () => new Response('down', { status: 503 }), delayMs: 0 }).catch((e) => e);
  assert.equal(plain.status, 503);
  assert.equal(plain.code, undefined);
});

test('reused CFK entries are not hit again by a CFK ignore Alias that was already applied', () => {
  const entry = (name) => ({ name, link: `l/${name}`, cruelty_free: 'Yes', parent_companies: [], certifications: [], fetched_at: '2026-11-16T15:46:18.010Z' });
  const aliases = { ignore: [{ source: 'cfk', name: 'Muji' }] };
  const { dataset, warnings } = buildDataset({ generatedAt: 'x', cfk: reuseCfk({ brands: [{ sources: { cfk: entry('MUJI') } }] }), aliases });
  assert.deepEqual(dataset.brands.map((b) => b.name), ['MUJI']);
  assert.deepEqual(warnings, []);
});
