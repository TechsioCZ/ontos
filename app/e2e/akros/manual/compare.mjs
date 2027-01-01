/**
 * Offline comparison of finished AKROS runs. It reads local files, sends nothing and prints one JSON object.
 *
 *   node manual/compare.mjs matched runs.json
 *     runs.json: [{ "file": "a1.ndjson", "window": "w1", "block": "1", "arm": "A", "targetCost": 0,
 *       "conditions": { "imports": "idle", "renewals": "unchanged", "site": "isolated", ... } }, ...]
 *     Paths are relative to runs.json.
 *     Each file is the whole output of one `browser.ts` or `k6-guest.js` (--log-format raw) run. A is the control.
 *     Every block needs both arms. `conditions` takes the keys of FACTORS, FIXED and PER_BLOCK below; the arms may
 *     differ in one factor only. `targetCost` is the measured cost that factor should change, such as import busy time.
 *     Only a complete, balanced design is a "controlled comparison". Anything less is a "descriptive pilot", and
 *     `design.warnings` and `problems` say why. The tool cannot check that a declared condition was true.
 *   node manual/compare.mjs traces quotes-linked.ndjson spans.ndjson imports.ndjson
 *     Passive labels on shared traffic. An association, never an effect of imports.
 *     imports.ndjson: one { "us", "ms" } per import, and one { "coverage": "complete", "us", "ms" } per period in which
 *     every active import is listed, also one that began earlier. Outside such a period "no import" is unknown.
 *
 * Keep inputs and results outside the repository. All differences are B - A, or exposed - unexposed, in milliseconds.
 * A failed action counts as slower than any finished one, so a median, maximum or percentile that lands on it is null.
 */
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const MIN_WINDOWS = 3;
/** The arms may differ in one of these. */
const FACTORS = ['imports', 'renewals'];
/** The same in every run. */
const FIXED = ['site', 'build', 'replay', 'backlog', 'catalog', 'cpu', 'memory', 'warmup', 'shopperRefreshes'];
/** The same in both arms of a block, free to change between blocks. */
const PER_BLOCK = ['revision', 'seed'];
/** Smallest number of observations in one cell and arm before a percentile is given. */
const PERCENTILES = {
  browser: [['p75', 0.75, 20]],
  http: [
    ['p95', 0.95, 200],
    ['p99', 0.99, 1000],
  ],
};

const ascending = (values) => values.toSorted((a, b) => (a === b ? 0 : a - b));
/** Nearest rank: always an observed value. */
export const percentile = (values, p) => ascending(values)[Math.ceil(p * values.length) - 1];

export function spread(values) {
  if (values.length === 0) return { n: 0 };
  const sorted = ascending(values);
  const half = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
  return { n: sorted.length, median, min: sorted[0], max: sorted.at(-1) };
}

/** Time covered by at least one `[start, end]`. Nested and parallel intervals count once. */
export function union(intervals) {
  let total = 0;
  let covered = -Infinity;
  for (const [start, end] of intervals.toSorted((a, b) => a[0] - b[0])) {
    total += Math.max(0, end - Math.max(start, covered));
    covered = Math.max(covered, end);
  }
  return total;
}

/** Names reach the output, so an address, a contact or free text stops the run. */
const name = (value) => {
  assert(typeof value === 'string' && /^[\w .-]{1,80}$/u.test(value), 'A name has unexpected characters');
  return value;
};
const duration = (value) => {
  assert(Number.isFinite(value) && value >= 0, 'A duration is missing or negative');
  return value;
};

// ---------- matched control ----------

/** The timed actions of one run, in the order they were written. Other records are left out. */
export function rowsOf(records) {
  return records.flatMap((record) => {
    const row = (client, cell, ms, ok) => {
      const at = Date.parse(record.at);
      assert(Number.isFinite(at), 'A record has no start time');
      return { client: name(client), cell: name(cell), at, ms: duration(ms), ok };
    };
    if (record.schema === 'akros-shopper/1' && record.type === 'step') {
      const cell = `${record.op} pass ${record.pass}`;
      return [
        row(record.layout, cell, record.ms, record.outcome === 'shown'),
        ...Object.entries(record.marks ?? {}).map(([mark, ms]) => row(record.layout, `${cell} ${mark}`, ms, true)),
      ];
    }
    // The record of a whole k6 journey has no `kind`: it is not a request.
    if (record.schema === 1 && record.kind !== undefined)
      return [row('k6', `${record.journey} ${record.action}`, record.ms, record.ok === true)];
    return [];
  });
}

const startOf = (rows) => Math.min(...rows.map(({ at }) => at));
const endOf = (rows) => Math.max(...rows.map(({ at, ms }) => at + ms));

function orderOf({ A, B }) {
  if (endOf(A.rows) <= startOf(B.rows)) return 'AB';
  return endOf(B.rows) <= startOf(A.rows) ? 'BA' : 'overlap';
}

/** Two names for one period would count the same evidence twice. */
function assertSeparateWindows(runs) {
  const periods = [...Map.groupBy(runs, ({ window }) => window).values()]
    .map((group) => group.flatMap(({ rows }) => rows))
    .map((rows) => [startOf(rows), endOf(rows)])
    .toSorted((a, b) => a[0] - b[0]);
  for (const [index, [start]] of periods.entries())
    assert(index === 0 || start >= periods[index - 1][1], 'Two windows overlap in time: they are not independent');
}

/** The one factor that differs between the arms. Contradicting conditions stop the run, missing ones are a warning. */
function conditionsOf(runs, blocks) {
  const declared = runs.filter(({ conditions }) => conditions !== undefined);
  if (declared.length === 0) return { warnings: ['conditions not declared'] };
  assert(declared.length === runs.length, 'Some runs declare no conditions');
  const known = [...FACTORS, ...FIXED, ...PER_BLOCK];
  const keys = [...new Set(runs.flatMap(({ conditions }) => Object.keys(conditions)))];
  for (const key of keys) {
    assert(known.includes(key), 'A condition is not a known one');
    for (const { conditions } of runs) {
      assert(Object.hasOwn(conditions, key), `Some runs do not declare ${key}`);
      assert(Number.isFinite(conditions[key]) || name(conditions[key]), `The condition ${key} has no value`);
    }
    if (PER_BLOCK.includes(key))
      assert(
        blocks.every(({ A, B }) => A.conditions[key] === B.conditions[key]),
        `The arms of a block differ in ${key}`,
      );
    if (FIXED.includes(key))
      assert(new Set(runs.map(({ conditions }) => conditions[key])).size === 1, `The runs differ in ${key}`);
    if (FACTORS.includes(key))
      for (const group of Map.groupBy(runs, ({ arm }) => arm).values())
        assert(new Set(group.map(({ conditions }) => conditions[key])).size === 1, `One arm has several ${key}`);
  }
  const [{ A, B }] = blocks;
  const changed = FACTORS.filter((key) => A.conditions[key] !== B.conditions[key]);
  assert(changed.length <= 1, 'The arms differ in more than one factor');
  const missing = known.filter((key) => !keys.includes(key));
  const [factor] = changed;
  return {
    ...(factor && { factor, A: A.conditions[factor], B: B.conditions[factor] }),
    warnings: [
      missing.length > 0 && `conditions not declared: ${missing.join(', ')}`,
      !factor && 'the arms have the same conditions',
      keys.includes('site') && A.conditions.site !== 'isolated' && 'the site is not isolated',
    ].filter(Boolean),
  };
}

/** A control that did not move its own target says nothing about the shopper. */
function targetWarning(runs, blocks) {
  const measured = runs.filter(({ targetCost }) => targetCost !== undefined);
  if (measured.length === 0) return 'target cost not measured';
  assert(measured.length === runs.length, 'Some runs have no target cost');
  for (const { targetCost } of runs)
    assert(Number.isFinite(targetCost) && targetCost >= 0, 'A target cost is not a finite positive number or zero');
  const signs = new Set(blocks.map(({ A, B }) => Math.sign(B.targetCost - A.targetCost)));
  return (signs.size > 1 || signs.has(0)) && 'target cost did not change the same way in every block';
}

function summarize(rows, kind) {
  const values = rows.map(({ ms, ok }) => (ok ? ms : Infinity));
  const failed = rows.filter(({ ok }) => !ok).map(({ ms }) => ms);
  const windows = new Set(rows.map(({ window }) => window)).size;
  const allowed = PERCENTILES[kind].filter(([, , least]) => rows.length >= least && windows >= MIN_WINDOWS);
  // A statistic that lands on a failure has no finite value.
  const finite = (value) => (Number.isFinite(value) ? value : null);
  const { n, ...statistics } = spread(values);
  return {
    n,
    ...Object.fromEntries(Object.entries(statistics).map(([key, value]) => [key, finite(value)])),
    windows,
    failures: failed.length,
    ...(failed.length > 0 && { slowestFailedMs: Math.max(...failed) }),
    ...Object.fromEntries(allowed.map(([key, p]) => [key, finite(percentile(values, p))])),
  };
}

/**
 * Pairs the same action of A and B inside one block, then takes one median difference per window. Windows, not
 * actions, are the sample: `coverage` is the exact chance that the range of n independent windows holds the median
 * window effect, 1 - 2^(1 - n). It assumes nothing else about the distribution.
 */
export function matched(runs) {
  const blocks = new Map();
  assert(runs.length > 0, 'No runs');
  for (const run of runs) {
    const { window, block, arm, rows } = run;
    assert(arm === 'A' || arm === 'B', 'An arm is A or B');
    assert(rows.length > 0, 'A run has no timed action');
    const [{ client }] = rows;
    assert(
      rows.every((row) => row.client === client),
      'A run mixes clients',
    );
    const key = JSON.stringify([client, name(window), name(block)]);
    const entry = blocks.get(key) ?? { client, window };
    assert(!entry[arm], 'A block has two runs of one arm and client');
    blocks.set(key, { ...entry, [arm]: run });
  }
  const entries = [...blocks.values()];
  assert(
    entries.every(({ A, B }) => A && B),
    'A block lacks one arm',
  );
  assertSeparateWindows(runs);
  const conditions = conditionsOf(runs, entries);
  const design = { ...conditions, warnings: [...conditions.warnings, targetWarning(runs, entries)].filter(Boolean) };

  const cells = new Map();
  for (const entry of entries) {
    const order = orderOf(entry);
    const actions = new Map();
    for (const arm of ['A', 'B']) {
      const seen = new Map();
      for (const row of entry[arm].rows) {
        const nth = seen.get(row.cell) ?? 0;
        seen.set(row.cell, nth + 1);
        const key = JSON.stringify([row.cell, nth]);
        actions.set(key, { ...actions.get(key), cell: row.cell, [arm]: { ...row, window: entry.window } });
      }
    }
    for (const action of actions.values()) {
      const key = JSON.stringify([entry.client, action.cell]);
      const cell = cells.get(key) ?? { client: entry.client, cell: action.cell, actions: [] };
      cell.actions.push({ ...action, entry, order });
      cells.set(key, cell);
    }
  }
  return {
    design,
    cells: [...cells.values()].map(compareCell).map((cell) => ({
      claim: design.warnings.length + cell.problems.length === 0 ? 'controlled comparison' : 'descriptive pilot',
      ...cell,
    })),
  };
}

function compareCell({ client, cell, actions }) {
  const kind = client === 'k6' ? 'http' : 'browser';
  const pairs = actions.filter(({ A, B }) => A && B);
  const finished = pairs.filter(({ A, B }) => A.ok && B.ok);
  const windows = [...Map.groupBy(finished, ({ entry }) => entry.window)].map(([window, group]) => ({
    window,
    pairs: group.length,
    medianDifference: spread(group.map(({ A, B }) => B.ms - A.ms)).median,
  }));
  const effect = spread(windows.map(({ medianDifference }) => medianDifference));
  const orders = { AB: 0, BA: 0, overlap: 0 };
  for (const [, [{ order }]] of Map.groupBy(actions, ({ entry }) => entry)) orders[order] += 1;
  const unpaired = actions.length - pairs.length;
  const problems = [
    windows.length < MIN_WINDOWS && `fewer than ${MIN_WINDOWS} windows`,
    orders.AB !== orders.BA && 'AB and BA not balanced',
    orders.overlap > 0 && 'arms overlap in time',
    finished.length < pairs.length && 'failed actions',
    unpaired > 0 && 'actions without a counterpart',
  ].filter(Boolean);
  let direction = 'mixed';
  if (effect.min > 0) direction = 'B slower in every window';
  if (effect.max < 0) direction = 'B faster in every window';
  if (effect.n === 0) direction = 'unknown';
  return {
    client,
    cell,
    A: summarize(
      actions.flatMap(({ A }) => A ?? []),
      kind,
    ),
    B: summarize(
      actions.flatMap(({ B }) => B ?? []),
      kind,
    ),
    unpaired,
    failedPairs: pairs.length - finished.length,
    orders,
    windows,
    effect: { ...effect, ...(effect.n > 0 && { coverage: 1 - 2 ** (1 - effect.n) }), direction },
    problems,
  };
}

// ---------- traces ----------

const interval = ({ us, ms }) => {
  assert(Number.isFinite(us), 'A span or import has no start time');
  return [us / 1000, us / 1000 + duration(ms)];
};

/**
 * Splits each quote into SQL, server time outside SQL, and time no server span covers. The three add up to the
 * client's duration. `uncoveredMs` is negative when the spans outlast the client. The pool wait is the longest
 * single one: a transaction and its statements report it again, and inside a transaction it is not a checkout.
 * Exposed means an import was already active when the first quote request reached a server. Overlap with the whole
 * quote would label long quotes as exposed because they are long. Without an active import `exposed` is false only
 * inside a period declared complete, and null (unknown) elsewhere.
 */
export function attribute(quotes, spans, imports) {
  // A quote without a trace is unlinked, not a repeat of another one.
  const ids = quotes.flatMap(({ trace }) => trace ?? []);
  assert(new Set(ids).size === ids.length, 'A quote is listed twice');
  assert(
    imports.every(({ coverage }) => coverage === undefined || coverage === 'complete'),
    'Coverage can only be complete',
  );
  const active = imports.filter(({ coverage }) => coverage === undefined).map(interval);
  const complete = imports.filter(({ coverage }) => coverage === 'complete').map(interval);
  const exposure = (at) => {
    const within = ([from, to]) => from <= at && at < to;
    if (active.some(within)) return true;
    return complete.some(within) ? false : null;
  };
  const traces = Map.groupBy(spans, ({ trace }) => trace);
  return quotes.map((quote) => {
    const own = traces.get(quote.trace) ?? [];
    const of = (span) => own.filter((item) => item.span === span);
    const requests = of('http.server').filter((item) => item.quote_route);
    const base = { client: name(quote.tag), label: name(quote.label), ms: duration(quote.duration) };
    if (requests.length === 0) return { ...base, linked: false };
    const start = Math.min(...requests.map(({ us }) => us / 1000));
    const sql = of('postgres');
    const sqlMs = union(sql.map(interval));
    const coveredMs = union([...of('http.server'), ...sql].map(interval));
    return {
      ...base,
      linked: true,
      start,
      exposed: exposure(start),
      errors: quote.errors.length,
      sqlMs,
      serverOnlyMs: coveredMs - sqlMs,
      uncoveredMs: base.ms - coveredMs,
      gateMs: union(of('ModuleStateGate.recheckWrite').map(interval)),
      longestPoolWaitMs: Math.max(0, ...own.map((item) => duration(item.pool_ms))),
      sqlCalls: sql.length,
      transactions: of('sql.transaction').length,
      sqlByService: Object.fromEntries(
        [...Map.groupBy(sql, ({ service }) => name(service))].map(([service, group]) => [
          service,
          { calls: group.length, ms: union(group.map(interval)) },
        ]),
      ),
    };
  });
}

/**
 * Two passes of the same client, path and action, where exactly one was exposed and neither is unknown.
 * Clusters are client and path.
 */
export function associate(rows) {
  const groups = [...Map.groupBy(rows, ({ client, label }) => JSON.stringify([client, label])).values()];
  const pairs = groups.filter((group) => group.length === 2 && group.every(({ linked }) => linked));
  const known = pairs.filter((group) => group.every(({ exposed }) => exposed !== null));
  const switched = known
    .filter(([a, b]) => a.exposed !== b.exposed)
    .map(([a, b]) => {
      const [exposed, other] = a.exposed ? [a, b] : [b, a];
      return {
        cluster: `${a.client} ${a.label[0]}`,
        difference: exposed.ms - other.ms,
        exposedLater: exposed.start > other.start,
        errors: a.errors + b.errors,
      };
    });
  const describe = (items) => ({
    ...spread(items.map(({ difference }) => difference)),
    slower: items.filter(({ difference }) => difference > 0).length,
  });
  const unlinked = rows.filter(({ linked }) => !linked).length;
  const unmatchedGroups = groups.length - pairs.length;
  const unknownPairs = pairs.length - known.length;
  return {
    claim: 'association only',
    warnings: [
      unknownPairs > 0 && 'pairs with unknown import exposure are left out',
      unmatchedGroups > 0 && 'actions without exactly two linked passes are left out',
      switched.length === 0 && 'no pair switched exposure',
    ].filter(Boolean),
    unlinked,
    unmatchedGroups,
    pairs: pairs.length,
    unknownPairs,
    exposedLater: switched.filter(({ exposedLater }) => exposedLater).length,
    pairsWithErrors: switched.filter(({ errors }) => errors > 0).length,
    switched: describe(switched),
    clusters: [...Map.groupBy(switched, ({ cluster }) => cluster)].map(([cluster, items]) => ({
      cluster,
      ...describe(items),
      withoutIt: describe(switched.filter((item) => item.cluster !== cluster)),
    })),
  };
}

// ---------- command ----------

const records = (text) =>
  text
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));

/** A copy or a link of a file is the same evidence. */
function readAll(files) {
  const paths = files.map((file) => realpathSync(file));
  assert(new Set(paths).size === paths.length, 'A file is listed twice');
  const texts = paths.map((path) => readFileSync(path, 'utf8'));
  assert(new Set(texts).size === texts.length, 'Two files have the same content');
  return texts.map(records);
}

function main([command, ...files]) {
  if (command === 'matched' && files.length === 1) {
    const [manifest] = files;
    const runs = JSON.parse(readFileSync(manifest, 'utf8'));
    const inputs = readAll(runs.map(({ file }) => resolve(dirname(manifest), file)));
    return matched(runs.map((run, index) => ({ ...run, rows: rowsOf(inputs[index]) })));
  }
  if (command === 'traces' && files.length === 3) {
    const quotes = attribute(...readAll(files));
    return { association: associate(quotes), quotes };
  }
  throw new Error('Usage: compare.mjs matched runs.json | traces quotes-linked.ndjson spans.ndjson imports.ndjson');
}

if (import.meta.main) console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
