import { and, eq } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import { WorkloadKeySchema } from '../../authorization/access-declaration.ts';
import { accessWorkloadBindings, principals, tenants } from '../../db/schema.ts';
import type { ScopedTransactionExecutor } from '../../db/scoped-transaction.ts';
import { accessDecisionUnavailable } from '../decision/errors.ts';

const ScopedSystemWorkloadEnrollmentQuerySchema = Schema.Struct({
  /** The system workload the principal was enrolled for. */
  jobKey: WorkloadKeySchema,
  /** The workload key read: the job's own, or an owner workload of its identity. */
  workloadKey: WorkloadKeySchema,
});
export type ScopedSystemWorkloadEnrollmentQuery = typeof ScopedSystemWorkloadEnrollmentQuerySchema.Encoded;

/**
 * Factual enrollment only. No authentication context or permission is constructed here. Several jobs may hold one
 * owner workload, so the principal is the one enrolled for the named job, never any holder of the key.
 */
export const readScopedSystemWorkloadEnrollment = Effect.fn('SystemWorkload.readScopedEnrollment')(
  function* readScopedEnrollment(transaction: ScopedTransactionExecutor, query: ScopedSystemWorkloadEnrollmentQuery) {
    const exact = yield* Schema.decodeUnknownEffect(ScopedSystemWorkloadEnrollmentQuerySchema)(query).pipe(
      Effect.mapError((cause) => accessDecisionUnavailable('The exact system workload key is invalid', cause)),
    );
    const rows = yield* transaction
      .select({ bindingIncarnation: accessWorkloadBindings.incarnation, principalId: principals.principalId })
      .from(accessWorkloadBindings)
      .innerJoin(
        principals,
        and(
          eq(principals.tenantId, accessWorkloadBindings.tenantId),
          eq(principals.principalId, accessWorkloadBindings.principalId),
        ),
      )
      .innerJoin(tenants, eq(tenants.tenantId, principals.tenantId))
      .where(
        and(
          eq(accessWorkloadBindings.tenantId, transaction.scope.tenantId),
          eq(accessWorkloadBindings.workloadKey, exact.workloadKey),
          eq(accessWorkloadBindings.status, 'active'),
          eq(principals.kind, 'system'),
          eq(principals.systemWorkloadKey, exact.jobKey),
          eq(principals.status, 'active'),
          eq(tenants.status, 'active'),
        ),
      )
      .limit(2)
      .pipe(
        Effect.mapError((cause) => accessDecisionUnavailable('The current system enrollment could not be read', cause)),
      );
    if (rows.length > 1) {
      return yield* accessDecisionUnavailable('The exact system workload has an ambiguous enrollment');
    }
    return Option.fromUndefinedOr(rows[0]);
  },
);
