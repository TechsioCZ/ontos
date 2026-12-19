import { Schema } from 'effect';

/*
 * The plan gates of Core Search (P-8, F-7 T1): what one statement's EXPLAIN (ANALYZE, BUFFERS,
 * TIMING OFF, FORMAT JSON) shows about its work, judged against bounds that never involve time.
 * ANALYZE is used for actual row counts, loops, heap fetches and spill evidence only; no timing
 * figure is read.
 *
 * - Sequential scans: a `Seq Scan` of a relation the caller names large is a violation.
 * - Spill: a sort on disk, temporary blocks written, a hash split into batches or a hash
 *   aggregate spilled to disk is a violation.
 * - Heap fetches: the `Heap Fetches` of every index-only scan, summed, stay within the bound.
 * - Row work: the rows a statement visits in each relation (rows returned plus rows removed by a
 *   filter or an index recheck, times loops) stay within that relation's bound.
 */

/** The part of one EXPLAIN plan node the gates read; anything else in the plan is ignored. */
export interface SearchPlanNode {
  readonly 'Actual Loops'?: number;
  readonly 'Actual Rows'?: number;
  readonly 'Disk Usage'?: number;
  readonly Filter?: string;
  readonly 'HashAgg Batches'?: number;
  readonly 'Hash Batches'?: number;
  readonly 'Heap Fetches'?: number;
  readonly 'Index Cond'?: string;
  readonly 'Index Name'?: string;
  readonly 'Node Type': string;
  readonly 'Original Hash Batches'?: number;
  /** `SubPlan` for a correlated subquery the executor runs per outer row, `InitPlan` for a one-time one. */
  readonly 'Parent Relationship'?: string;
  readonly Plans?: readonly SearchPlanNode[];
  readonly 'Relation Name'?: string;
  readonly 'Rows Removed by Filter'?: number;
  readonly 'Rows Removed by Index Recheck'?: number;
  readonly 'Sort Space Type'?: string;
  readonly 'Temp Written Blocks'?: number;
}

const count = Schema.optionalKey(Schema.Number);

const SearchPlanNodeSchema: Schema.Codec<SearchPlanNode> = Schema.Struct({
  'Actual Loops': count,
  'Actual Rows': count,
  'Disk Usage': count,
  Filter: Schema.optionalKey(Schema.String),
  'HashAgg Batches': count,
  'Hash Batches': count,
  'Heap Fetches': count,
  'Index Cond': Schema.optionalKey(Schema.String),
  'Index Name': Schema.optionalKey(Schema.String),
  'Node Type': Schema.String,
  'Original Hash Batches': count,
  'Parent Relationship': Schema.optionalKey(Schema.String),
  Plans: Schema.suspend(() => SearchPlanNodeSchema).pipe(Schema.Array, Schema.optionalKey),
  'Relation Name': Schema.optionalKey(Schema.String),
  'Rows Removed by Filter': count,
  'Rows Removed by Index Recheck': count,
  'Sort Space Type': Schema.optionalKey(Schema.String),
  'Temp Written Blocks': count,
});

/** The one row of `EXPLAIN (FORMAT JSON)`: an array holding one object with its root `Plan`. */
const SearchExplainSchema = Schema.Tuple([Schema.Struct({ Plan: SearchPlanNodeSchema })]);

/** The rows of `EXPLAIN (FORMAT JSON)` as the driver returns them: one row with its `QUERY PLAN` column. */
export const SearchExplainRowsSchema = Schema.Array(Schema.Struct({ 'QUERY PLAN': SearchExplainSchema }));

/** Decodes the `QUERY PLAN` value of an `EXPLAIN (FORMAT JSON)` row into its root plan node. */
export const decodeSearchExplain = (value: Schema.Json): SearchPlanNode =>
  Schema.decodeUnknownSync(SearchExplainSchema)(value)[0].Plan;

/** What one statement did, as its plan shows it. */
export interface SearchPlanWork {
  /** `Heap Fetches` of every index-only scan, summed. */
  readonly heapFetches: number;
  /** Every relation read by a sequential scan, once per scan node. */
  readonly seqScans: readonly string[];
  /** One description per node that spilled. */
  readonly spills: readonly string[];
  /** Rows visited per relation: returned plus removed by a filter or a recheck, times loops. */
  readonly visited: ReadonlyMap<string, number>;
}

const SEQ_SCAN = 'Seq Scan';
const PARALLEL_SEQ_SCAN = 'Parallel Seq Scan';

/** Rows one scan node visits over all its loops; `Actual Rows` is a per-loop average. */
const visitedBy = (node: SearchPlanNode): number => {
  const perLoop =
    (node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0);
  return Math.round(perLoop * (node['Actual Loops'] ?? 1));
};

/** Why `node` spilled to disk, if it did. */
const spillOf = (node: SearchPlanNode): string | undefined => {
  const type = node['Node Type'];
  if (node['Sort Space Type'] === 'Disk') {
    return `${type}: sort on disk`;
  }
  if ((node['Temp Written Blocks'] ?? 0) > 0) {
    return `${type}: ${String(node['Temp Written Blocks'])} temporary blocks written`;
  }
  if ((node['Hash Batches'] ?? 1) > 1 || (node['Original Hash Batches'] ?? 1) > 1) {
    return `${type}: hash split into batches`;
  }
  if ((node['HashAgg Batches'] ?? 1) > 1 || (node['Disk Usage'] ?? 0) > 0) {
    return `${type}: hash aggregate spilled to disk`;
  }
  return undefined;
};

const nodesOf = (node: SearchPlanNode): readonly SearchPlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

/**
 * The correlated subqueries (`SubPlan`s) of a plan: each is planned on every call and evaluated per
 * outer row. One-time `InitPlan`s (CTEs among them) are not counted.
 */
export const searchPlanSubPlans = (root: SearchPlanNode): number =>
  nodesOf(root).filter((node) => node['Parent Relationship'] === 'SubPlan').length;

/** Largest scans of a relation that broke its work budget, for the failing plan report. */
const expensiveScans = (root: SearchPlanNode, relation: string): string =>
  nodesOf(root)
    .filter((node) => node['Relation Name'] === relation && visitedBy(node) > 0)
    .toSorted((left, right) => visitedBy(right) - visitedBy(left))
    .slice(0, 3)
    .map(
      (node) =>
        `${node['Node Type']} ${node['Index Name'] ?? ''}: ${String(visitedBy(node))} rows in ${String(node['Actual Loops'] ?? 1)} loops (index: ${node['Index Cond'] ?? '-'}; filter: ${node.Filter ?? '-'})`,
    )
    .join('; ');

/** The work of the plan rooted at `root`. */
export const searchPlanWork = (root: SearchPlanNode): SearchPlanWork => {
  const visited = new Map<string, number>();
  const seqScans: string[] = [];
  const spills: string[] = [];
  let heapFetches = 0;
  for (const node of nodesOf(root)) {
    const relation = node['Relation Name'];
    if (relation !== undefined) {
      visited.set(relation, (visited.get(relation) ?? 0) + visitedBy(node));
      if (node['Node Type'] === SEQ_SCAN || node['Node Type'] === PARALLEL_SEQ_SCAN) {
        seqScans.push(relation);
      }
    }
    heapFetches += node['Heap Fetches'] ?? 0;
    const spill = spillOf(node);
    if (spill !== undefined) {
      spills.push(spill);
    }
  }
  return { heapFetches, seqScans, spills, visited };
};

/** The bounds one statement is judged against. */
export interface SearchPlanBudget {
  readonly heapFetches: number;
  /** Relations a sequential scan must never read. */
  readonly largeRelations: ReadonlySet<string>;
  /** Rows a statement may visit per relation; a relation not named here is not row-bounded. */
  readonly rows: ReadonlyMap<string, number>;
}

/** Every bound `work` breaks, as stable descriptions; empty when the statement is within its budget. */
export const searchPlanViolations = (
  work: SearchPlanWork,
  budget: SearchPlanBudget,
  plan?: SearchPlanNode,
): readonly string[] => [
  ...work.seqScans.flatMap((relation) =>
    budget.largeRelations.has(relation) ? [`sequential scan of the large relation ${relation}`] : [],
  ),
  ...work.spills.map((spill) => `spill: ${spill}`),
  ...(work.heapFetches > budget.heapFetches
    ? [`${String(work.heapFetches)} heap fetches over the bound ${String(budget.heapFetches)}`]
    : []),
  ...[...work.visited].flatMap(([relation, rows]) => {
    const bound = budget.rows.get(relation);
    if (bound === undefined || rows <= bound) {
      return [];
    }
    const scans = plan === undefined ? [] : [expensiveScans(plan, relation)];
    return [[`${String(rows)} rows visited in ${relation} over the bound ${String(bound)}`, ...scans].join('; ')];
  }),
];
