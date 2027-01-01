/** The matched comparison of `compare.ts`: what one run file proves, and the paired differences between two arms. */
import assert from 'node:assert/strict';
import { duration, name } from './measure.ts';

const MIN_WINDOWS = 3;
/** The arms may differ in one of these. */
const FACTORS = ['imports', 'renewals'];
/** The same in every run. */
const FIXED = ['site', 'build', 'replay', 'backlog', 'catalog', 'cpu', 'memory', 'warmup', 'shopperRefreshes'];
/** The same in both arms of a block, free to change between blocks. */
const PER_BLOCK = ['revision', 'seed'];

type Kind = 'browser' | 'http';
type PercentileKey = 'p75' | 'p95' | 'p99';
/** Smallest number of observations in one cell and arm before a percentile is given. */
const PERCENTILES: Record<Kind, readonly (readonly [key: PercentileKey, p: number, least: number])[]> = {
  browser: [['p75', 0.75, 20]],
  http: [
    ['p95', 0.95, 200],
    ['p99', 0.99, 1000],
  ],
};

const ARMS = ['A', 'B'] as const;
type Arm = (typeof ARMS)[number];
type Order = 'AB' | 'BA' | 'overlap';
type Condition = string | number;

/** One line of `browser.ts` or the k6 run. Only the fields read here are named. */
export interface LogRecord {
  schema?: string | number;
  at?: string;
  ms?: number | null;
  // The browser run.
  type?: string;
  run?: string;
  layout?: string;
  order?: string;
  passes?: number;
  path?: string;
  pass?: number;
  op?: string;
  marks?: Record<string, number>;
  outcome?: string;
  cartEmpty?: boolean;
  // The k6 run.
  journey?: string;
  plannedJourneys?: string | undefined;
  action?: string;
  kind?: string;
  requests?: number;
  ok?: boolean;
  [other: string]: unknown;
}

/** What the whole file says about its run. No problems means that it is complete and every check passed. */
interface Evidence {
  journeys: string[];
  problems: string[];
}

export interface TimedRow {
  client: string;
  cell: string;
  at: number;
  ms: number;
  ok: boolean;
  /** Set on every row read from a file. */
  evidence?: Evidence;
}

/** One entry of the manifest with the rows of its file. Nothing in it has been checked yet. */
export interface RunInput {
  window: string | undefined;
  block: string | undefined;
  arm: string | undefined;
  rows: readonly TimedRow[];
  targetCost?: number | undefined;
  conditions?: Record<string, Condition> | undefined;
}

interface Run extends RunInput {
  client: string;
  window: string;
  block: string;
  arm: Arm;
  evidence: Evidence | undefined;
}

interface Block {
  client: string;
  window: string;
  A: Run;
  B: Run;
}

interface Action {
  cell: string;
  entry: Block;
  order: Order;
  A?: TimedRow;
  B?: TimedRow;
}

interface CellActions {
  client: string;
  cell: string;
  actions: Action[];
}

/** Without values there is only `n`. */
export interface Spread {
  n: number;
  median?: number;
  min?: number;
  max?: number;
}

/** Null is a statistic that lands on a failed action. */
interface Summary extends Partial<Record<PercentileKey, number | null>> {
  n: number;
  median?: number | null;
  min?: number | null;
  max?: number | null;
  windows: number;
  failures: number;
  slowestFailedMs?: number;
}

interface Conditions {
  factor?: string;
  A?: Condition | undefined;
  B?: Condition | undefined;
  warnings: string[];
}

const said = (items: readonly (string | false)[]): string[] => items.filter((item) => item !== false);

const ascending = (values: readonly number[]) => values.toSorted((a, b) => (a === b ? 0 : a - b));
/** Nearest rank: always an observed value. */
export const percentile = (values: readonly number[], p: number): number | undefined =>
  ascending(values)[Math.ceil(p * values.length) - 1];

export function spread(values: readonly number[]): Spread {
  const sorted = ascending(values);
  const half = Math.floor(sorted.length / 2);
  const [min] = sorted;
  const max = sorted.at(-1);
  const upper = sorted[half];
  const lower = sorted.length % 2 === 1 ? upper : sorted[half - 1];
  if (min === undefined || max === undefined || lower === undefined || upper === undefined) return { n: 0 };
  return { n: sorted.length, median: (lower + upper) / 2, min, max };
}

// ---------- one run ----------

interface JourneyRecords {
  actions: readonly LogRecord[];
  ends: readonly LogRecord[];
  isGood: boolean;
}

/** One journey of a file: its timed actions, its final records and whether those say that every check passed. */
const journeyProblems = (key: string, { actions, ends, isGood }: JourneyRecords): string[] =>
  said([
    actions.length === 0 && `${key} has no timed action`,
    ends.length === 0 && `${key} did not finish`,
    ends.length > 1 && `${key} finished more than once`,
    ends.length > 0 && !isGood && `${key} failed a check`,
  ]);

/** `browser.ts` writes its plan first and its verdict last, so everything in between can be accounted for. */
function browserEvidence(records: readonly LogRecord[]): Evidence {
  const of = (type: string, from = records) => from.filter((record) => record.type === type);
  const starts = of('run-start');
  const ends = of('run-end');
  const { order = '', passes = 0 } = starts[0] ?? {};
  const planned = [...order].flatMap((path) => Array.from({ length: passes }, (_, index) => `${path}${index + 1}`));
  const visits = Map.groupBy(
    records.filter(({ path }) => path !== undefined),
    ({ path, pass }) => `${path}${pass}`,
  );
  const journeys = [...new Set([...planned, ...visits.keys()])].map((key) => name(key));
  return {
    journeys,
    problems: [
      ...said([
        planned.length === 0 && 'no record of the planned journeys',
        (starts.length > 1 || new Set(records.map(({ run }) => run)).size > 1) && 'more than one run in the file',
        ends.length === 0 && 'the run did not finish',
        ends.some(({ outcome }) => outcome !== 'verified') && 'the run was not verified',
      ]),
      ...journeys.flatMap((key) => {
        const own = visits.get(key) ?? [];
        const finals = of('journey-end', own);
        const isGood =
          of('finding', own).length === 0 &&
          finals.every(({ outcome, cartEmpty }) => outcome === 'verified' && cartEmpty === true);
        return journeyProblems(key, { actions: of('step', own), ends: finals, isGood });
      }),
    ],
  };
}

/**
 * Every k6 request names the journeys the run was asked for, and each journey closes with a record that counts its
 * requests. An aborted journey has no such record.
 */
function k6Evidence(records: readonly LogRecord[]): Evidence {
  const requests = records.filter(({ kind }) => kind !== undefined);
  const plans = new Set(requests.map(({ plannedJourneys }) => plannedJourneys));
  const planned = new Set([...plans].flatMap((plan) => [...(plan ?? '')]));
  const found = Map.groupBy(records, ({ journey }) => name(journey));
  const journeys = [...new Set([...planned, ...found.keys()])].map((key) => name(key));
  return {
    journeys,
    problems: [
      ...said([
        (planned.size === 0 || plans.has(undefined)) && 'no record of the planned journeys',
        plans.size > 1 && 'more than one run in the file',
      ]),
      ...journeys.flatMap((key) => {
        const own = found.get(key) ?? [];
        const actions = own.filter(({ kind }) => kind !== undefined);
        const ends = own.filter(({ kind, action }) => kind === undefined && action === 'journey');
        const isGood = ends.every(({ ok }) => ok === true);
        return [
          ...journeyProblems(key, { actions, ends, isGood }),
          ...said([
            ends.length === 1 && ends[0]?.requests !== actions.length && `${key} lacks some of its requests`,
            planned.size > 0 && !planned.has(key) && `${key} was not planned`,
          ]),
        ];
      }),
    ],
  };
}

/**
 * The timed actions of one run, in the order they were written. Other records are left out, but each row carries the
 * `evidence` of its whole file: early actions that passed do not show that the run later stopped or failed.
 */
export function rowsOf(records: readonly LogRecord[]): TimedRow[] {
  const browser = browserEvidence(records.filter(({ schema }) => schema === 'akros-shopper/1'));
  const k6 = k6Evidence(records.filter(({ schema }) => schema === 1));
  return records.flatMap((record) => {
    const row = (client: unknown, cell: string, ms: unknown, ok: boolean): TimedRow => {
      const at = Date.parse(record.at ?? '');
      assert(Number.isFinite(at), 'A record has no start time');
      return {
        client: name(client),
        cell: name(cell),
        at,
        ms: duration(typeof ms === 'number' ? ms : Number.NaN),
        ok,
        evidence: client === 'k6' ? k6 : browser,
      };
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

// ---------- design ----------

const startOf = (rows: readonly TimedRow[]) => Math.min(...rows.map(({ at }) => at));
const endOf = (rows: readonly TimedRow[]) => Math.max(...rows.map(({ at, ms }) => at + ms));

function orderOf({ A, B }: Block): Order {
  if (endOf(A.rows) <= startOf(B.rows)) return 'AB';
  return endOf(B.rows) <= startOf(A.rows) ? 'BA' : 'overlap';
}

/** Two names for one period would count the same evidence twice. */
function assertSeparateWindows(runs: readonly Run[]): void {
  const periods = [...Map.groupBy(runs, ({ window }) => window).values()]
    .map((group) => group.flatMap(({ rows }) => rows))
    .map((rows) => ({ start: startOf(rows), end: endOf(rows) }))
    .toSorted((a, b) => a.start - b.start);
  let previousEnd = -Infinity;
  for (const { start, end } of periods) {
    assert(start >= previousEnd, 'Two windows overlap in time: they are not independent');
    previousEnd = end;
  }
}

/** The one factor that differs between the arms. Contradicting conditions stop the run, missing ones are a warning. */
function conditionsOf(runs: readonly Run[], blocks: readonly Block[]): Conditions {
  const declared = runs.flatMap(({ conditions }) => (conditions ? [conditions] : []));
  if (declared.length === 0) return { warnings: ['conditions not declared'] };
  assert(declared.length === runs.length, 'Some runs declare no conditions');
  const known = [...FACTORS, ...FIXED, ...PER_BLOCK];
  const keys = [...new Set(declared.flatMap((conditions) => Object.keys(conditions)))];
  const differs = (key: string) => (block: Block) => block.A.conditions?.[key] !== block.B.conditions?.[key];
  const isOne = (group: readonly Run[], key: string) =>
    new Set(group.map(({ conditions }) => conditions?.[key])).size === 1;
  for (const key of keys) {
    assert(known.includes(key), 'A condition is not a known one');
    for (const conditions of declared) {
      assert(Object.hasOwn(conditions, key), `Some runs do not declare ${key}`);
      assert(Number.isFinite(conditions[key]) || name(conditions[key]), `The condition ${key} has no value`);
    }
    if (PER_BLOCK.includes(key)) assert(!blocks.some(differs(key)), `The arms of a block differ in ${key}`);
    if (FIXED.includes(key)) assert(isOne(runs, key), `The runs differ in ${key}`);
    if (FACTORS.includes(key))
      for (const group of Map.groupBy(runs, ({ arm }) => arm).values())
        assert(isOne(group, key), `One arm has several ${key}`);
  }
  // Each arm has one value of a factor, so any block shows the difference.
  const changed = FACTORS.filter((key) => blocks.some(differs(key)));
  assert(changed.length <= 1, 'The arms differ in more than one factor');
  const missing = known.filter((key) => !keys.includes(key));
  const [factor] = changed;
  const [first] = blocks;
  return {
    ...(factor !== undefined && { factor, A: first?.A.conditions?.[factor], B: first?.B.conditions?.[factor] }),
    warnings: said([
      missing.length > 0 && `conditions not declared: ${missing.join(', ')}`,
      factor === undefined && 'the arms have the same conditions',
      keys.includes('site') && declared.some(({ site }) => site !== 'isolated') && 'the site is not isolated',
    ]),
  };
}

/** A control that did not move its own target says nothing about the shopper. */
function targetWarning(runs: readonly Run[], blocks: readonly Block[]): string | false {
  const measured = runs.filter(({ targetCost }) => targetCost !== undefined);
  if (measured.length === 0) return 'target cost not measured';
  assert(measured.length === runs.length, 'Some runs have no target cost');
  const costOf = ({ targetCost = Number.NaN }: Run) => {
    assert(Number.isFinite(targetCost) && targetCost >= 0, 'A target cost is not a finite positive number or zero');
    return targetCost;
  };
  const signs = new Set(blocks.map(({ A, B }) => Math.sign(costOf(B) - costOf(A))));
  return (signs.size > 1 || signs.has(0)) && 'target cost did not change the same way in every block';
}

/** Runs read from a file must be whole and good, and the runs of one client must cover the same journeys. */
function evidenceOf(runs: readonly Run[]) {
  const incomplete = runs.flatMap(({ client, window, block, arm, evidence }) =>
    evidence && evidence.problems.length > 0 ? [{ client, window, block, arm, problems: evidence.problems }] : [],
  );
  const isUneven = [...Map.groupBy(runs, ({ client }) => client).values()].some(
    (group) => new Set(group.flatMap(({ evidence }) => evidence?.journeys.toSorted().join(' ') ?? [])).size > 1,
  );
  return {
    ...(incomplete.length > 0 && { incomplete }),
    warnings: said([
      incomplete.length > 0 && 'some runs are incomplete or failed',
      isUneven && 'the runs do not cover the same journeys',
    ]),
  };
}

// ---------- comparison ----------

function checked(run: RunInput): Run {
  const { window, block, arm, rows } = run;
  assert(arm === 'A' || arm === 'B', 'An arm is A or B');
  const [first] = rows;
  assert(first, 'A run has no timed action');
  const { client, evidence } = first;
  assert(
    rows.every((row) => row.client === client),
    'A run mixes clients',
  );
  return { ...run, client, evidence, window: name(window), block: name(block), arm };
}

function blocksOf(runs: readonly Run[]): Block[] {
  const groups = Map.groupBy(runs, ({ client, window, block }) => JSON.stringify([client, window, block]));
  return [...groups.values()].map((group) => {
    const [A, ...otherA] = group.filter(({ arm }) => arm === 'A');
    const [B, ...otherB] = group.filter(({ arm }) => arm === 'B');
    assert(otherA.length + otherB.length === 0, 'A block has two runs of one arm and client');
    assert(A && B, 'A block lacks one arm');
    return { client: A.client, window: A.window, A, B };
  });
}

/** The nth time A did something belongs to the nth time B did it. */
function actionsOf(entry: Block): Action[] {
  const order = orderOf(entry);
  const actions = new Map<string, Action>();
  for (const arm of ARMS) {
    const seen = new Map<string, number>();
    for (const row of entry[arm].rows) {
      const nth = seen.get(row.cell) ?? 0;
      seen.set(row.cell, nth + 1);
      const key = JSON.stringify([row.cell, nth]);
      const action = actions.get(key) ?? { cell: row.cell, entry, order };
      action[arm] = row;
      actions.set(key, action);
    }
  }
  return [...actions.values()];
}

function summarize(actions: readonly Action[], arm: Arm, kind: Kind): Summary {
  const own = actions.filter((action) => action[arm] !== undefined);
  const rows = own.flatMap((action) => action[arm] ?? []);
  const values = rows.map(({ ms, ok }) => (ok ? ms : Infinity));
  const failed = rows.filter(({ ok }) => !ok).map(({ ms }) => ms);
  const windows = new Set(own.map(({ entry }) => entry.window)).size;
  // A statistic that lands on a failure has no finite value.
  const finite = (value: number | undefined) => (value !== undefined && Number.isFinite(value) ? value : null);
  const { n, median, min, max } = spread(values);
  const summary: Summary = {
    n,
    ...(n > 0 && { median: finite(median), min: finite(min), max: finite(max) }),
    windows,
    failures: failed.length,
    ...(failed.length > 0 && { slowestFailedMs: Math.max(...failed) }),
  };
  for (const [key, p, least] of PERCENTILES[kind])
    if (n >= least && windows >= MIN_WINDOWS) summary[key] = finite(percentile(values, p));
  return summary;
}

function directionOf({ min, max }: Spread): string {
  if (min === undefined || max === undefined) return 'unknown';
  if (min > 0) return 'B slower in every window';
  return max < 0 ? 'B faster in every window' : 'mixed';
}

function compareCell({ client, cell, actions }: CellActions) {
  const kind = client === 'k6' ? 'http' : 'browser';
  const pairs = actions.flatMap(({ A, B, entry }) => (A && B ? [{ A, B, window: entry.window }] : []));
  const finished = pairs.filter(({ A, B }) => A.ok && B.ok);
  const windows = [...Map.groupBy(finished, ({ window }) => window)].map(([window, group]) => ({
    window,
    pairs: group.length,
    medianDifference: spread(group.map(({ A, B }) => B.ms - A.ms)).median,
  }));
  const effect = spread(windows.flatMap(({ medianDifference }) => medianDifference ?? []));
  const orders = { AB: 0, BA: 0, overlap: 0 };
  for (const order of new Map(actions.map((action) => [action.entry, action.order])).values()) orders[order] += 1;
  const unpaired = actions.length - pairs.length;
  return {
    client,
    cell,
    A: summarize(actions, 'A', kind),
    B: summarize(actions, 'B', kind),
    unpaired,
    failedPairs: pairs.length - finished.length,
    orders,
    windows,
    effect: {
      ...effect,
      ...(effect.n > 0 && { coverage: 1 - 2 ** (1 - effect.n) }),
      direction: directionOf(effect),
    },
    problems: said([
      windows.length < MIN_WINDOWS && `fewer than ${MIN_WINDOWS} windows`,
      orders.AB !== orders.BA && 'AB and BA not balanced',
      orders.overlap > 0 && 'arms overlap in time',
      finished.length < pairs.length && 'failed actions',
      unpaired > 0 && 'actions without a counterpart',
    ]),
  };
}

/**
 * Pairs the same action of A and B inside one block, then takes one median difference per window. Windows, not
 * actions, are the sample: `coverage` is the exact chance that the range of n independent windows holds the median
 * window effect, 1 - 2^(1 - n). It assumes nothing else about the distribution.
 */
export function matched(inputs: readonly RunInput[]) {
  assert(inputs.length > 0, 'No runs');
  const runs = inputs.map(checked);
  const blocks = blocksOf(runs);
  assertSeparateWindows(runs);
  const conditions = conditionsOf(runs, blocks);
  const target = targetWarning(runs, blocks);
  const evidence = evidenceOf(runs);
  const design = {
    ...conditions,
    ...evidence,
    warnings: [...conditions.warnings, ...said([target]), ...evidence.warnings],
  };
  const cells = new Map<string, CellActions>();
  for (const entry of blocks)
    for (const action of actionsOf(entry)) {
      const key = JSON.stringify([entry.client, action.cell]);
      const cell = cells.get(key) ?? { client: entry.client, cell: action.cell, actions: [] };
      cell.actions.push(action);
      cells.set(key, cell);
    }
  return {
    design,
    cells: [...cells.values()].map(compareCell).map((cell) => ({
      claim: design.warnings.length + cell.problems.length === 0 ? 'controlled comparison' : 'descriptive pilot',
      ...cell,
    })),
  };
}
