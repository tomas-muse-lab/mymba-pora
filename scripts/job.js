// The data job with safety rails: fetch every Source, validate, and only then hand the result to `write`.
// Any problem throws, so the caller exits non-zero and nothing (dataset or cache) is written.
import { SOURCES, SOURCE_LABELS } from '../src/labels.js';
import { buildDataset, reuseCfk, CFK_PRIVATE_CODE } from './build-dataset.js';

const FIRST_RUN_MINIMUM_COUNTS = { cfk: 1300, lb: 2000, cfi: 350 };
export const FIRST_RUN_MINIMUMS = Object.fromEntries(SOURCES.map((s) => [s.key, FIRST_RUN_MINIMUM_COUNTS[s.key]]));
export const MIN_RATIO = { num: 9, den: 10 };

// `previous` is the previous dataset's counts (or null). A Source missing from it is a first run for that Source.
export function checkCounts(counts, previous, minimums = FIRST_RUN_MINIMUMS) {
  const problems = [];
  for (const source of Object.keys(minimums)) {
    const label = SOURCE_LABELS[source];
    const count = counts[source] ?? 0;
    const before = previous?.[source];
    if (Number.isFinite(before)) {
      if (count * MIN_RATIO.den < before * MIN_RATIO.num) {
        problems.push(`${label} returned ${count} brands, below 90% of the previous ${before}`);
      }
    } else if (count < minimums[source]) {
      problems.push(`${label} returned ${count} brands, below the first-run minimum of ${minimums[source]}`);
    }
  }
  if (problems.length) throw new Error(problems.join('; '));
}

export async function runJob({ fetchers, loadPrevious, loadAliases, refreshDetails, write, log, minimums = FIRST_RUN_MINIMUMS }) {
  const raw = {};
  const previous = loadPrevious();
  for (const { key: source } of SOURCES) {
    try {
      raw[source] = await fetchers[source]();
    } catch (err) {
      // Cruelty-Free Kitty made its REST API private: keep its entries from the previous dataset.
      // Every other failure, from any Source, is still fatal.
      const reused = source === 'cfk' && err.status === 401 && err.code === CFK_PRIVATE_CODE ? reuseCfk(previous) : null;
      if (reused) {
        raw.cfk = reused;
        log(`warning: ${CFK_PRIVATE_CODE}: Cruelty-Free Kitty's API now requires authentication (${err.message}). Reusing its data from ${reused.reused[0].fetched_at.slice(0, 10)}, which is stale.`);
        continue;
      }
      throw new Error(`${SOURCE_LABELS[source]} fetch failed: ${err.message}`);
    }
  }
  const lbDetails = await refreshDetails(raw.lb);
  const { dataset, warnings } = buildDataset({
    generatedAt: new Date().toISOString(),
    ...raw,
    lbDetails,
    aliases: loadAliases(),
  });
  checkCounts(dataset.counts, previous?.counts ?? null, minimums);
  for (const w of warnings) log(`warning: ${w}`);
  write({ dataset, cache: lbDetails });
  return dataset;
}
