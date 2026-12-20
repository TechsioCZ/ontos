import { Effect } from 'effect';
import { parse } from 'libpg-query';
import type { Node } from 'libpg-query';

export const queryPlan = Effect.fn('PartyTest.queryPlan')(function* plan(sql: string) {
  const { stmts } = yield* Effect.promise(() => parse(sql));
  const statement = stmts?.[0]?.stmt;
  if (stmts?.length !== 1 || statement === undefined) {
    return yield* Effect.die('Expected one Party statement');
  }
  const select = 'SelectStmt' in statement ? statement.SelectStmt : undefined;
  let write;
  if ('InsertStmt' in statement) {
    write = statement.InsertStmt;
  } else if ('UpdateStmt' in statement) {
    write = statement.UpdateStmt;
  } else if ('DeleteStmt' in statement) {
    write = statement.DeleteStmt;
  }
  return { select, targets: select?.targetList ?? write?.returningClause?.exprs ?? [] };
});

export const column = (node: Node | undefined) =>
  node !== undefined && 'ColumnRef' in node
    ? node.ColumnRef.fields?.flatMap((field) => ('String' in field ? [field.String.sval] : [])).at(-1)
    : undefined;

export const predicates = (node: Node | undefined): readonly Node[] => {
  if (node === undefined) {
    return [];
  }
  if ('BoolExpr' in node) {
    return node.BoolExpr.args?.flatMap(predicates) ?? [];
  }
  return [node];
};

export const selectedColumn = (node: Node) => ('ResTarget' in node ? column(node.ResTarget.val) : undefined);
