import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { accessWorkloadBindings, auditEvents, principalAuthBindings, principals, tenants } from '../../db/schema.ts';
import type { CoreTransaction } from '../../db/types.ts';
import type { OperatorEnrollmentBinding } from './operator-enrollment.ts';

/*
 * The reads and writes of the operator enrollments of machine Principals, inside the caller's one
 * transaction over the administrative database connection. Row security does not scope that connection, so every
 * statement names the Tenant. Failures are the database's own; each enrollment store names them for its command.
 */

export interface OperatorEnrollmentTarget {
  readonly principalId: string;
  readonly tenantId: string;
}

/** Lock before reading bindings. FOR UPDATE also excludes inserts taking a foreign-key lock on this Principal. */
export const readOperatorEnrollmentFacts = Effect.fn('OperatorEnrollment.readFacts')(function* readFacts(
  transaction: CoreTransaction,
  { principalId, tenantId }: OperatorEnrollmentTarget,
) {
  const [principal] = yield* transaction
    .select({ kind: principals.kind, sessionUser: sql<string>`session_user`, status: principals.status })
    .from(principals)
    .where(and(eq(principals.tenantId, tenantId), eq(principals.principalId, principalId)))
    .for('update');
  // One connection and one transaction, so these run one after another, after the Principal row lock.
  const [[tenant], bindings, apiKeys] = yield* Effect.all(
    [
      transaction.select({ status: tenants.status }).from(tenants).where(eq(tenants.tenantId, tenantId)),
      transaction
        .select({
          bindingId: accessWorkloadBindings.bindingId,
          status: accessWorkloadBindings.status,
          workloadKey: accessWorkloadBindings.workloadKey,
        })
        .from(accessWorkloadBindings)
        .where(and(eq(accessWorkloadBindings.tenantId, tenantId), eq(accessWorkloadBindings.principalId, principalId)))
        .orderBy(asc(accessWorkloadBindings.workloadKey)),
      transaction
        .select({ bindingId: principalAuthBindings.principalAuthBindingId })
        .from(principalAuthBindings)
        .where(
          and(
            eq(principalAuthBindings.tenantId, tenantId),
            eq(principalAuthBindings.principalId, principalId),
            eq(principalAuthBindings.subjectType, 'api_key'),
            ne(principalAuthBindings.status, 'revoked'),
          ),
        )
        .limit(1),
    ],
    { concurrency: 1 },
  );
  return {
    bindings,
    hasApiKey: apiKeys.length > 0,
    principal: principal ?? null,
    sessionUser: principal?.sessionUser,
    tenantStatus: tenant?.status ?? null,
  };
});

export const bindOperatorWorkloads = Effect.fn('OperatorEnrollment.bind')(function* bind(
  transaction: CoreTransaction,
  { principalId, tenantId }: OperatorEnrollmentTarget,
  workloadKeys: readonly string[],
) {
  if (workloadKeys.length === 0) {
    return [];
  }
  const random = yield* SecureRandom.SecureRandom;
  const createdAt = DateTime.toDateUtc(yield* DateTime.now);
  const values = yield* Effect.forEach(
    workloadKeys,
    (workloadKey) =>
      Effect.all({ bindingId: random.uuidV4(), incarnation: random.uuidV4() }, { concurrency: 1 }).pipe(
        Effect.map((identity) => ({
          ...identity,
          createdAt,
          principalId,
          revokedAt: null,
          status: 'active' as const,
          tenantId,
          workloadKey,
        })),
      ),
    { concurrency: 1 },
  );
  yield* transaction.insert(accessWorkloadBindings).values(values);
  return values.map(({ bindingId, workloadKey }) => ({ bindingId, workloadKey }));
});

class EnrollmentBindingsChanged extends Schema.TaggedError<EnrollmentBindingsChanged>()(
  'EnrollmentBindingsChanged',
  {},
) {}

export const revokeOperatorWorkloads = Effect.fn('OperatorEnrollment.revoke')(function* revoke(
  transaction: CoreTransaction,
  { principalId, tenantId }: OperatorEnrollmentTarget,
  bindings: readonly Pick<OperatorEnrollmentBinding, 'bindingId' | 'workloadKey'>[],
) {
  if (bindings.length === 0) {
    return bindings;
  }
  const revoked = yield* transaction
    .update(accessWorkloadBindings)
    .set({ revokedAt: DateTime.toDateUtc(yield* DateTime.now), status: 'revoked' })
    .where(
      and(
        eq(accessWorkloadBindings.tenantId, tenantId),
        eq(accessWorkloadBindings.principalId, principalId),
        eq(accessWorkloadBindings.status, 'active'),
        inArray(
          accessWorkloadBindings.bindingId,
          bindings.map(({ bindingId }) => bindingId),
        ),
      ),
    )
    .returning({ bindingId: accessWorkloadBindings.bindingId });
  if (revoked.length !== bindings.length) {
    return yield* new EnrollmentBindingsChanged();
  }
  return bindings;
});

export interface OperatorEnrollmentAudit extends OperatorEnrollmentTarget {
  readonly operator: string;
  readonly reason: string;
  readonly sessionUser: string | undefined;
  /** Which Principal was enrolled, as the audit names it. */
  readonly subject:
    | 'channel-publication-integration'
    | 'communications-handoff-relay'
    | 'core-media-integration'
    | 'invitation-communication-relay'
    | 'portal-auth-communication-relay'
    | 'storefront-client';
  readonly verb: 'registered' | 'revoked';
  readonly written: readonly Pick<OperatorEnrollmentBinding, 'bindingId' | 'workloadKey'>[];
}

/** One audit event of a change, with the operator, the reason and the database login. */
export const recordOperatorEnrollment = Effect.fn('OperatorEnrollment.record')(function* record(
  transaction: CoreTransaction,
  change: OperatorEnrollmentAudit,
) {
  yield* transaction.insert(auditEvents).values({
    auditProfile: 'standard',
    authMethod: 'system',
    eventType: `core.identity.${change.subject}-workloads.${change.verb}`,
    evidenceJson: {
      bindings: change.written.map(({ bindingId, workloadKey }) => ({ bindingId, workloadKey })),
      databaseSessionUser: change.sessionUser,
      operator: change.operator,
      reason: change.reason,
    },
    outcome: 'succeeded',
    outcomeCode: `${change.subject.replaceAll('-', '_')}_workloads_${change.verb}`,
    outcomeStage: 'system',
    targetModuleKey: 'core.identity',
    targetResourceId: change.principalId,
    targetResourceType: 'core.identity.principal',
    tenantId: change.tenantId,
  });
});
