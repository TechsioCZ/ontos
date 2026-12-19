import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

/*
 * The executed plan of a SQL function's own body statement. PostgreSQL does not inline a function that pins its
 * `search_path`, so EXPLAIN of the call shows a single function scan and nothing of what the body reads. The gate
 * takes the body as the database stores it (`pg_proc.prosrc`), binds the function's parameters as the prepared
 * statement's own, and explains one execution with literal arguments: the plan the function itself would run.
 */

interface ExplainedPlanNode {
  readonly 'Actual Loops': number;
  readonly 'Actual Rows': number;
  readonly 'Node Type': string;
  readonly Plans?: readonly ExplainedPlanNode[];
  readonly 'Relation Name'?: string;
}

const ExplainedPlanNodeSchema: Schema.Codec<ExplainedPlanNode> = Schema.Struct({
  'Actual Loops': Schema.Number,
  'Actual Rows': Schema.Number,
  'Node Type': Schema.String,
  Plans: Schema.suspend(() => ExplainedPlanNodeSchema).pipe(Schema.Array, Schema.optionalKey),
  'Relation Name': Schema.optionalKey(Schema.String),
});
const ExplainSchema = Schema.Tuple([Schema.Struct({ Plan: ExplainedPlanNodeSchema })]);
/** The one row of `EXPLAIN (FORMAT JSON)`: its plan as JSON, parsed by the driver or still text. */
const decodeExplainRow = Schema.decodeUnknownEffect(
  Schema.Struct({ 'QUERY PLAN': Schema.Union([ExplainSchema, Schema.fromJsonString(ExplainSchema)]) }),
);
const decodeBodyRow = Schema.decodeUnknownEffect(Schema.Struct({ body: Schema.String }));

/** One node of an executed plan: its type, the relation it scans and the rows it returned over all its loops. */
export interface FunctionBodyPlanNode {
  readonly relation: string | undefined;
  readonly rows: number;
  readonly type: string;
}

const flatten = (node: ExplainedPlanNode): readonly FunctionBodyPlanNode[] => [
  {
    relation: node['Relation Name'],
    rows: node['Actual Rows'] * node['Actual Loops'],
    type: node['Node Type'],
  },
  ...(node.Plans ?? []).flatMap(flatten),
];

/** The body with each named parameter replaced, as a whole word, by its positional placeholder. */
const bindParameters = (body: string, names: readonly string[]): string => {
  let bound = body;
  for (const [index, name] of names.entries()) {
    bound = bound.replaceAll(new RegExp(String.raw`\b${name.replaceAll(/\W/gu, '')}\b`, 'gu'), `$${String(index + 1)}`);
  }
  return bound;
};

/**
 * Every node of one executed plan of the function body, inside the caller's transaction (its scope and planner
 * settings apply). `parameters` are the function's parameter names and types in order; `literals` the argument values
 * as SQL literals of those types, in the same order.
 */
export const explainFunctionBody = Effect.fn('SearchGates.explainFunctionBody')(function* explainFunctionBody<Failure>(
  execute: (statement: SQL) => Effect.Effect<readonly object[], Failure>,
  input: {
    readonly literals: readonly string[];
    readonly parameters: readonly (readonly [name: string, type: string])[];
    readonly signature: string;
  },
) {
  const [definition] = yield* execute(
    sql`select prosrc as body from pg_proc where oid = to_regprocedure(${input.signature})`,
  );
  const { body } = yield* decodeBodyRow(definition);
  const bound = bindParameters(
    body,
    input.parameters.map(([name]) => name),
  );
  const types = input.parameters.map(([, type]) => type).join(', ');
  yield* execute(sql.raw(`prepare function_body_plan(${types}) as ${bound}`));
  const [explained] = yield* execute(
    sql.raw(`explain (analyze, format json) execute function_body_plan(${input.literals.join(', ')})`),
  );
  yield* execute(sql.raw('deallocate function_body_plan'));
  const {
    'QUERY PLAN': [{ Plan }],
  } = yield* decodeExplainRow(explained);
  return flatten(Plan);
});
