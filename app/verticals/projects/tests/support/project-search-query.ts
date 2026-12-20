import { Effect } from 'effect';
import { expect } from 'effect-rstest';
import { parse } from 'libpg-query';

export const checkProjectSearchQuery = Effect.fn('ProjectSearch.checkQuery')(function* checkQuery(
  sql: string,
  snapshot: boolean,
) {
  const parsed = yield* Effect.promise(() => parse(sql));
  expect(parsed.stmts).toHaveLength(1);
  const statement = parsed.stmts?.[0]?.stmt;
  const select = statement && 'SelectStmt' in statement ? statement.SelectStmt : undefined;
  expect(select?.fromClause).toMatchObject([{ RangeVar: { relname: 'projects', schemaname: 'projects' } }]);
  expect(select?.targetList).toMatchObject(
    ['lifecycle_state', 'name', 'prefix', 'project_id', 'tenant_id'].map((sval) => ({
      ResTarget: { val: { ColumnRef: { fields: [{ String: { sval } }] } } },
    })),
  );
  expect(select?.lockingClause).toBeUndefined();
  expect(select?.limitCount).toBeUndefined();
  const where = select?.whereClause;
  const predicates = where && 'BoolExpr' in where ? where.BoolExpr.args : [where];
  expect(predicates).toContainEqual(
    expect.objectContaining({
      A_Expr: expect.objectContaining({
        lexpr: expect.objectContaining({
          ColumnRef: expect.objectContaining({ fields: expect.arrayContaining([{ String: { sval: 'tenant_id' } }]) }),
        }),
        name: [{ String: { sval: '=' } }],
      }),
    }),
  );
  if (snapshot) {
    expect(select?.sortClause).toMatchObject([
      {
        SortBy: {
          node: { ColumnRef: { fields: expect.arrayContaining([{ String: { sval: 'project_id' } }]) } },
          sortby_dir: 'SORTBY_ASC',
        },
      },
    ]);
  }
});
