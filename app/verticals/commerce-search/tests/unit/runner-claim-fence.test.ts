import { scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { runRoutines } from '../../src/projection/run/routines.sql.ts';
import { retiredClaimDefinition, retiredClaimGranted, retiredClaimRoutine } from '../support/retired-runner-claim.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const runnerId = '0000000000000000042:33333333-3333-4333-8333-333333333333';

/** The retiring runner's own call through a scoped invoker whose database answers `rows`. */
const retiredClaim = (rows: readonly object[]) => {
  const dialect = new PgDialect();
  const statements: ReturnType<PgDialect['sqlToQuery']>[] = [];
  const invoker = scopedRoutineInvokerFromTransaction(
    (statement) => {
      statements.push(dialect.sqlToQuery(statement));
      return Effect.succeed(rows);
    },
    { legalEntityId, tenantId },
  );
  return invoker
    .invoke(retiredClaimDefinition, [runnerId, 300_000])
    .pipe(Effect.map((decoded) => ({ decoded, granted: retiredClaimGranted(decoded), statements })));
};

describe('the retired runner claim', () => {
  it('keeps the signature and row type the retiring runner calls', () => {
    const { name, parameters, result, routineKey } = runRoutines.retiredRunnerLeaseClaim;
    expect({ name, parameters, result, routineKey }).toEqual(retiredClaimRoutine);
    // This release's claim is another routine, so no retiring runner can reach it.
    expect(runRoutines.claimRunnerLease.name).not.toBe(retiredClaimRoutine.name);
    expect(runRoutines.claimRunnerLease.parameters).toEqual(retiredClaimRoutine.parameters);
  });

  it('answers no row and writes nothing once the caller passed the scope check', () => {
    const { source } = runRoutines.retiredRunnerLeaseClaim;
    expect(source).toMatch(/END IF;\s+RETURN QUERY\s+SELECT true WHERE false;\s+END;\s*$/u);
    expect(source).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|PERFORM|LOCK)\b/u);
  });

  it.effect('is read by the retiring runner as a lease it does not hold, so its delivery completes', () =>
    Effect.gen(function* retiringRunnerReadsNoRow() {
      const refused = yield* retiredClaim([]);
      expect(refused.decoded).toEqual([]);
      expect(refused.granted).toBe(false);
      expect(refused.statements).toHaveLength(1);
      expect(refused.statements[0]?.sql).toContain('"commerce_search"."commerce_search_claim_runner_lease"(');
      expect(refused.statements[0]?.params).toEqual([tenantId, legalEntityId, runnerId, 300_000]);
      // The same decoder takes one applied row as a granted lease: no row is the refusal, nothing else.
      const granted = yield* retiredClaim([{ applied: true }]);
      expect(granted.granted).toBe(true);
    }),
  );
});
