/**
 * Offline comparison of finished AKROS runs. It reads local files, sends nothing and prints one JSON object.
 *
 *   node manual/compare.ts matched runs.json
 *     runs.json: [{ "file": "a1.ndjson", "window": "w1", "block": "1", "arm": "A", "targetCost": 0,
 *       "conditions": { "imports": "idle", "renewals": "unchanged", "site": "isolated", ... } }, ...]
 *     Paths are relative to runs.json.
 *     Each file is the whole output of one `browser.ts` or `k6-guest.ts` (--log-format raw) run. A is the control.
 *     Every block needs both arms. `conditions` takes the keys of FACTORS, FIXED and PER_BLOCK in matched.ts; the arms may
 *     differ in one factor only. `targetCost` is the measured cost that factor should change, such as import busy time.
 *     Only a complete, balanced design is a "controlled comparison". Anything less is a "descriptive pilot", and
 *     `design.warnings` and `problems` say why. The tool cannot check that a declared condition was true.
 *     A run that stopped early, lost records or failed a check keeps its actions in the result, is listed in
 *     `design.incomplete` and makes the whole comparison descriptive.
 *   node manual/compare.ts traces quotes-linked.ndjson spans.ndjson imports.ndjson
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

import { matched, rowsOf, spread } from './matched.ts';
import { name, duration } from './measure.ts';
/** Time covered by at least one `[start, end]`. Nested and parallel intervals count once. */
export function union(intervals: readonly Interval[]) {
  let total = 0;
  let covered = -Infinity;
  for (const [start, end] of intervals.toSorted((a, b) => a[0] - b[0])) {
    total += Math.max(0, end - Math.max(start, covered));
    covered = Math.max(covered, end);
  }
  return total;
}

// ---------- traces ----------

type Interval = readonly [number, number];
interface Timed {
  us: number;
  ms: number;
}
export interface Quote {
  trace?: string | null;
  tag: string;
  label: string;
  duration: number;
  errors: readonly unknown[];
}
export interface Span extends Timed {
  trace: string;
  sid: string;
  parent?: string;
  span: string;
  service: string;
  pool_ms: number;
  quote_route?: number | boolean;
  dbop?: string;
  phase?: string;
  operation?: string;
  routine?: string;
}
type ImportPeriod = Timed & { coverage?: string };
const interval = ({ us, ms }: Timed): Interval => {
  assert(Number.isFinite(us), 'A span or import has no start time');
  return [us / 1000, us / 1000 + duration(ms)];
};

const validTrace = (id: unknown) => typeof id === 'string' && /^(?!0{32}$)[0-9a-f]{32}$/u.test(id);
const validSpan = (id: unknown) => typeof id === 'string' && /^(?!0{16}$)[0-9a-f]{16}$/u.test(id);

/** A retried export is the same observation. Span ids are unique inside a trace only. */
function indexSpans(spans: readonly Span[]) {
  const traces = new Map<string, Map<string, Span>>();
  for (const item of spans) {
    assert(validTrace(item.trace), 'Invalid trace id');
    assert(validSpan(item.sid), 'Invalid span id');
    const byId = traces.get(item.trace) ?? new Map<string, Span>();
    if (byId.has(item.sid)) assert.deepEqual(byId.get(item.sid), item, 'Conflicting copies of a span');
    else byId.set(item.sid, item);
    traces.set(item.trace, byId);
  }
  return traces;
}

const functions = new Set([
  'Merchandise.quoteOrder',
  'QuoteSnapshot.loadQuoteSnapshot',
  'ModuleStateGate.recheckWrite',
  'BulkImportQueue.waitPermit',
  'BulkImportQueue.waitAdvisory',
]);
const controls = new Set(['BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'ROLLBACK TO SAVEPOINT', 'RELEASE SAVEPOINT']);
// Closed export vocabulary from database-routines.ts. Old exports may have routine names but no phase.
const phases = new Set([
  'scope',
  'scope_lock',
  'advisory_lock',
  'row_lock',
  'routine_lock',
  'authorization',
  'invocation',
  'evidence',
  'snapshot',
  'routine',
  'state_read',
  'state_write',
]);
const phaseOf = (item: Span) =>
  controls.has(item.dbop ?? '')
    ? 'control'
    : item.phase !== undefined && phases.has(item.phase)
      ? item.phase
      : 'unknown';
const grouped = (items: Span[], key: (item: Span) => string, withMax = false) =>
  Object.fromEntries(
    [...Map.groupBy(items, key)].map(([label, group]) => [
      label,
      {
        calls: group.length,
        ms: union(group.map(interval)),
        ...(withMax && { maxMs: Math.max(...group.map(({ ms }) => ms)) }),
      },
    ]),
  );

/** Count owner actions with a pricing descendant, not paired HTTP spans or guessed successful outcomes. */
function executions(own: Span[], byId: ReadonlyMap<string, Span>) {
  const actions = new Set(
    own
      .filter((item) => item.span === 'action' && item.operation === 'demo.merchandise.place-storefront-order')
      .map(({ sid }) => sid),
  );
  const priced = new Set<string>();
  let unattachedPricingCalls = 0;
  for (const price of own.filter((item) => item.span === 'Merchandise.quoteOrder')) {
    let next = price.parent;
    const seen = new Set([price.sid]);
    while (next !== undefined && byId.has(next) && !actions.has(next)) {
      assert(!seen.has(next), 'Cyclic pricing ancestry');
      seen.add(next);
      next = byId.get(next)?.parent;
    }
    if (next !== undefined && actions.has(next)) priced.add(next);
    else unattachedPricingCalls += 1;
  }
  return { orderActions: actions.size, pricedActions: priced.size, unattachedPricingCalls };
}

function sqlSummary(sql: Span[], sqlMs: number) {
  const sqlKinds = { control: 0, named: 0, other: 0 };
  for (const item of sql) {
    if (controls.has(item.dbop ?? '')) sqlKinds.control += 1;
    else if (item.routine) sqlKinds.named += 1;
    else sqlKinds.other += 1;
  }
  const sqlByPhase = grouped(sql, phaseOf);
  return {
    sqlKinds,
    sqlByPhase,
    sqlByService: grouped(sql, ({ service }) => name(service)),
    // Conservative: time overlapping even one unknown operation remains unclassified.
    phaseCoverage: sqlMs > 0 ? (sqlMs - (sqlByPhase.unknown?.ms ?? 0)) / sqlMs : null,
  };
}

/**
 * Splits each quote into SQL, server time outside SQL, and time no server span covers. The three add up to the
 * client's duration. `uncoveredMs` is negative when the spans outlast the client. The longest driver handoff can include compilation
 * and a reserved transaction connection. It is not pure pool wait. SQL and function times are client-side intervals;
 * neither nested functions nor parallel service intervals may be added together.
 * Exposed means an import was already active when the first quote request reached a server. Overlap with the whole
 * quote would label long quotes as exposed because they are long. Without an active import `exposed` is false only
 * inside a period declared complete, and null (unknown) elsewhere.
 */
export function attribute(quotes: readonly Quote[], spans: readonly Span[], imports: readonly ImportPeriod[]) {
  // A quote without a trace is unlinked, not a repeat of another one.
  const ids = quotes.flatMap(({ trace }) => trace ?? []);
  assert(ids.every(validTrace), 'Invalid trace id');
  assert(new Set(ids).size === ids.length, 'A quote is listed twice');
  assert(
    imports.every(({ coverage }) => coverage === undefined || coverage === 'complete'),
    'Coverage can only be complete',
  );
  const active = imports.filter(({ coverage }) => coverage === undefined).map(interval);
  const complete = imports.filter(({ coverage }) => coverage === 'complete').map(interval);
  const exposure = (at: number) => {
    const within = ([from, to]: Interval) => from <= at && at < to;
    if (active.some(within)) return true;
    return complete.some(within) ? false : null;
  };
  const traces = indexSpans(spans);
  return quotes.map((quote) => {
    const byId = traces.get(quote.trace ?? '') ?? new Map<string, Span>();
    const own = [...byId.values()];
    const of = (span: string) => own.filter((item) => item.span === span);
    const requests = of('http.server').filter((item) => item.quote_route === 1 || item.quote_route === true);
    const base = { client: name(quote.tag), label: name(quote.label), ms: duration(quote.duration) };
    if (requests.length === 0) return { ...base, linked: false as const, exposed: null };
    const start = Math.min(...requests.map(({ us }) => us / 1000));
    const sql = of('postgres');
    const sqlMs = union(sql.map(interval));
    const coveredMs = union([...of('http.server'), ...sql].map(interval));
    return {
      ...base,
      linked: true as const,
      start,
      exposed: exposure(start),
      errors: quote.errors.length,
      sqlMs,
      serverOnlyMs: coveredMs - sqlMs,
      uncoveredMs: base.ms - coveredMs,
      gateMs: union(of('ModuleStateGate.recheckWrite').map(interval)),
      longestDriverHandoffMs: Math.max(0, ...own.map((item) => duration(item.pool_ms))),
      sqlCalls: sql.length,
      transactions: of('sql.transaction').length,
      ...sqlSummary(sql, sqlMs),
      ...executions(own, byId),
      functions: grouped(
        own.filter((item) => functions.has(item.span)),
        (item) => item.span,
        true,
      ),
    };
  });
}

/**
 * Two passes of the same client, path and action, where exactly one was exposed and neither is unknown.
 * Clusters are client and path.
 */
export function associate(rows: ReturnType<typeof attribute>) {
  const groups = [...Map.groupBy(rows, ({ client, label }) => JSON.stringify([client, label])).values()];
  type Linked = Extract<(typeof rows)[number], { linked: true }>;
  const pairs = groups.filter(
    (group): group is [Linked, Linked] => group.length === 2 && group.every(({ linked }) => linked),
  );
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
  const describe = (items: typeof switched) => ({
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

const records = (text: string) =>
  text
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));

/** A copy or a link of a file is the same evidence. */
function readAll(files: string[]) {
  const paths = files.map((file) => realpathSync(file));
  assert(new Set(paths).size === paths.length, 'A file is listed twice');
  const texts = paths.map((path) => readFileSync(path, 'utf8'));
  assert(new Set(texts).size === texts.length, 'Two files have the same content');
  return texts.map(records);
}

function main([command, ...files]: string[]) {
  if (command === 'matched' && files.length === 1) {
    const [manifest] = files;
    assert(manifest);
    type ManifestEntry = Omit<Parameters<typeof matched>[0][number], 'rows'> & { file: string };
    const runs: ManifestEntry[] = JSON.parse(readFileSync(manifest, 'utf8'));
    const inputs = readAll(runs.map(({ file }) => resolve(dirname(manifest), file)));
    return matched(runs.map((run, index) => ({ ...run, rows: rowsOf(inputs[index] ?? []) })));
  }
  if (command === 'traces' && files.length === 3) {
    const [links, spans, imports] = readAll(files);
    assert(links && spans && imports);
    const quotes = attribute(links, spans, imports);
    return { association: associate(quotes), quotes };
  }
  throw new Error('Usage: compare.ts matched runs.json | traces quotes-linked.ndjson spans.ndjson imports.ndjson');
}

if (import.meta.main) console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
