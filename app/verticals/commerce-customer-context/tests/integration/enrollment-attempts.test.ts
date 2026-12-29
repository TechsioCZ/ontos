import { readMigrationStatements } from '../../../../scripts/migration-reader.mts';

import {
  closeApplicationCompositionDurableAdmission,
  drainApplicationCompositionAuthority,
  findPostgresFailure,
  isApplicationCompositionDurableWorkDrained,
  loadDatabaseConnectionPair,
  scopedRoutineInvokerFromTransaction,
  resumeApplicationCompositionDurableAdmission,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { eq, sql } from 'drizzle-orm';
import { Effect, Exit, Fiber, Option, Schema } from 'effect';
import { readEnrollmentStorefrontOrigin } from '../../src/enrollment/attempts/registration-persistence.ts';
import { assert, expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
  makeTestPgSession,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  backdateEnrollmentAcceptanceAttempt,
  makeEnrollmentAcceptanceFixture,
  startEnrollmentAcceptanceAttempt,
} from '../support/enrollment-acceptance-fixture.ts';
import type { CommerceCustomerContextTransaction } from '../../src/database/types.ts';
import type {
  ClaimEnrollmentTransitionInput,
  CommercePortalAccountSubject,
  EnrollmentAttemptSnapshot,
  StartEnrollmentAttemptInput,
} from '../../shared/enrollment-contracts.ts';
import {
  CommercePortalAccountSubjectSchema,
  EnrollmentActionInvocationIdSchema,
  EnrollmentDigestSchema,
  EnrollmentEvidenceReferenceSchema,
  EnrollmentKeySchema,
  EnrollmentLeaseTokenSchema,
  EnrollmentModuleKeySchema,
  EnrollmentPrincipalIdSchema,
  EnrollmentProviderSubjectIdSchema,
  EnrollmentResourceIdSchema,
  EnrollmentStorefrontOriginSchema,
  EnrollmentTenantIdSchema,
  EnrollmentTransitionKeySchema,
} from '../../shared/enrollment-contracts.ts';
import {
  ENROLLMENT_TEST_COMPOSITION_REVISION,
  installEnrollmentTestAuthority,
} from '../support/enrollment-composition-authority.ts';
import { commerceEnrollmentProofServiceForTransaction } from '../../src/enrollment/attempts/enrollment-proof-service.ts';
import { commerceEnrollmentAttemptPersistenceForTransaction } from '../../src/enrollment/attempts/attempt-persistence.ts';
import { commerceEnrollmentDueAttemptStoreForRun } from '../../src/enrollment/orchestration/owner-transition-production.ts';
import { commerceEnrollmentAttemptServiceForPersistence } from '../../src/enrollment/attempts/attempt-service.ts';
import type {
  CommerceEnrollmentAttemptReconciliationAuthority,
  CommerceEnrollmentAttemptService,
} from '../../src/enrollment/attempts/attempt-service.ts';
import { CommerceEnrollmentAttemptRejected } from '../../src/enrollment/attempts/errors.ts';
import { commerceEnrollmentCompletionAuthorityForPersistence } from '../../src/enrollment/orchestration/completion.ts';
import {
  OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE,
  retailSelfEnrollmentJourneyDefinition,
} from '../../src/enrollment/journeys/retail-self-enrollment-contracts.ts';
import type { JourneyTransitionSpec } from '../../src/enrollment/journeys/journey-contracts.ts';
import type {
  AttemptClaimResult,
  AttemptClaimedResult,
  CommerceEnrollmentAttemptPersistence,
} from '../../src/enrollment/attempts/attempt-persistence.ts';
import type { CommerceEnrollmentAttemptError } from '../../src/enrollment/attempts/errors.ts';
import {
  commerceCustomerContextRelations,
  portalEnrollmentAttempts,
  portalEnrollmentOwnerOperations,
} from '../../src/database/schema.ts';

const tenantId = Schema.decodeSync(EnrollmentTenantIdSchema)('d6000000-0000-4000-8000-000000000001');
const principalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)('d6000000-0000-4000-8000-000000000002');
const ownerModuleKey = Schema.decodeSync(EnrollmentModuleKeySchema)('commerce.portal-auth');
const requestDigest = Schema.decodeSync(EnrollmentDigestSchema)('a'.repeat(64));
const resultDigest = Schema.decodeSync(EnrollmentDigestSchema)('b'.repeat(64));
const subject: CommercePortalAccountSubject = Schema.decodeSync(CommercePortalAccountSubjectSchema)({
  authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
  providerSubjectId: Schema.decodeSync(EnrollmentProviderSubjectIdSchema)('provider-enrollment-live-1'),
  subjectType: 'user',
});
const scope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:commerce-enrollment-attempts:run:integration',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'commerce-enrollment-attempts.integration',
};

interface OwnerState extends Record<string, unknown> {
  readonly reconciliation_ref: string | null;
  readonly status: string;
}

interface AttemptState extends Record<string, unknown> {
  readonly revision: number;
  readonly state: string;
}

const one = <Row>(rows: readonly Row[]): Row => {
  const [row] = rows;
  if (row === undefined) {
    throw new Error('Expected one PostgreSQL result row');
  }
  return row;
};

const actionInvocationId = (value: string) => Schema.decodeSync(EnrollmentActionInvocationIdSchema)(value);
const enrollmentKey = (value: string) => Schema.decodeSync(EnrollmentKeySchema)(value);
const enrollmentResourceId = (value: string) => Schema.decodeSync(EnrollmentResourceIdSchema)(value);
const leaseToken = (value: string) => Schema.decodeSync(EnrollmentLeaseTokenSchema)(value);
const transitionKey = (value: string) => Schema.decodeSync(EnrollmentTransitionKeySchema)(value);

const startInput = (intentKey: string, invocationId: string): StartEnrollmentAttemptInput => ({
  actionInvocationId: actionInvocationId(invocationId),
  actorPrincipalId: principalId,
  compositionRevision: ENROLLMENT_TEST_COMPOSITION_REVISION,
  intentDigest: requestDigest,
  intentKey: enrollmentKey(intentKey),
  journey: 'RETAIL_SELF_ENROLLMENT',
  tenantId,
});

const claimInput = (
  portalEnrollmentAttemptId: EnrollmentAttemptSnapshot['portalEnrollmentAttemptId'],
  expectedRevision: number,
  ownerInvocationId: string,
  transition: string,
  worker: string,
  owner: string = ownerModuleKey,
): ClaimEnrollmentTransitionInput => ({
  accountSubject: subject,
  actorPrincipalId: principalId,
  expectedRevision,
  leaseDurationMs: 1000,
  ownerInvocationId: actionInvocationId(ownerInvocationId),
  ownerModuleKey: Schema.decodeSync(EnrollmentModuleKeySchema)(owner),
  portalEnrollmentAttemptId,
  requestDigest,
  required: true,
  tenantId,
  transitionKey: transitionKey(transition),
  workerId: enrollmentKey(worker),
});

/** One claim for a declared journey transition, against the Attempt's own current revision. */
const journeyClaim = (
  current: EnrollmentAttemptSnapshot,
  transition: JourneyTransitionSpec,
  ownerInvocationId: string,
): ClaimEnrollmentTransitionInput => ({
  ...claimInput(
    current.portalEnrollmentAttemptId,
    current.revision,
    ownerInvocationId,
    transition.transitionKey,
    `worker-${transition.transitionKey}`,
    transition.ownerModuleKey,
  ),
  leaseDurationMs: 30_000,
});

/** Recovery is exercised directly against the routine façade here, never through the service. */
const unusedReconciliationAuthority: CommerceEnrollmentAttemptReconciliationAuthority = {
  resolve: () =>
    Effect.fail(
      new CommerceEnrollmentAttemptRejected({
        code: 'attempt_unavailable',
        reason: 'This acceptance drives reconciliation through the durable routine façade',
        retryable: true,
      }),
    ),
};

const attemptCode = <Value>(effect: Effect.Effect<Value, CommerceEnrollmentAttemptError>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => 'unexpected' }));

/** Every scenario below claims a live transition; a fenced claim would be a different scenario. */
const requireClaimed = (result: AttemptClaimResult): Effect.Effect<AttemptClaimedResult, Error> =>
  result.outcome === 'INDETERMINATE'
    ? Effect.fail(new Error('The durable claim fenced an expired owner transition instead of claiming one'))
    : Effect.succeed(result);

type ClaimRaceResult = { readonly code: string; readonly kind: 'failure' } | { readonly kind: 'success' };

const claimRaceResult = (
  effect: Effect.Effect<AttemptClaimResult, CommerceEnrollmentAttemptError>,
): Effect.Effect<ClaimRaceResult> =>
  effect.pipe(
    Effect.match({
      onFailure: (error) => ({ code: error.code, kind: 'failure' as const }),
      onSuccess: () => ({ kind: 'success' as const }),
    }),
  );

const makeTransactionExecutor =
  (transaction: CommerceCustomerContextTransaction) => (statement: Parameters<typeof transaction.execute>[0]) =>
    transaction.execute(statement, 'objects');

/** Every scenario's fixtures are this Tenant's Attempts and owner operations, torn down the same way. */
const cleanupTenantFixtures = (
  admin: Effect.Success<ReturnType<typeof makeTestDatabaseFromClient<typeof commerceCustomerContextRelations>>>,
) =>
  admin.transaction((transaction: CommerceCustomerContextTransaction) =>
    Effect.gen(function* cleanFixtures() {
      yield* transaction.execute(
        sql`
        delete from core.application_composition_durable_work
        where owner_module_key = 'commerce.customer-context'
          and (work_id like ${`enrollment-attempt:${tenantId}:%`}
            or work_id like ${`enrollment-operation:${tenantId}:%`})
      `,
        'objects',
      );
      yield* transaction.execute(sql`set local session_replication_role = 'replica'`, 'objects');
      yield* transaction
        .delete(portalEnrollmentOwnerOperations)
        .where(eq(portalEnrollmentOwnerOperations.tenantId, tenantId));
      yield* transaction.delete(portalEnrollmentAttempts).where(eq(portalEnrollmentAttempts.tenantId, tenantId));
    }),
  );

it.live('keeps secrets out of durable enrollment attempts and owner operations', () =>
  Effect.scoped(
    Effect.gen(function* secretFreeEnrollmentStorage() {
      const connections = yield* loadDatabaseConnectionPair();
      const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
      const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
      const columns = yield* admin.execute<{ readonly column_name: string; readonly table_name: string }>(
        sql`select table_name, column_name from information_schema.columns
            where table_schema = 'commerce_customer_context'
              and table_name in ('portal_enrollment_attempts', 'portal_enrollment_owner_operations')`,
        'objects',
      );
      expect(new Set(columns.map((column) => column.table_name))).toEqual(
        new Set(['portal_enrollment_attempts', 'portal_enrollment_owner_operations']),
      );
      expect(
        columns.filter((column) => ['password', 'session_token', 'credential'].includes(column.column_name)),
      ).toEqual([]);
    }),
  ),
);

it.live('proves durable Attempt CAS, expiry fencing, governed recovery, and RLS in PostgreSQL', () =>
  Effect.scoped(
    Effect.gen(function* postgresAcceptance() {
      yield* installEnrollmentTestAuthority(ENROLLMENT_TEST_COMPOSITION_REVISION);
      const connections = yield* loadDatabaseConnectionPair();
      const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
      const runtimeClient = yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 4 });
      const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, commerceCustomerContextRelations);

      const cleanup = () => cleanupTenantFixtures(admin);

      const inScope = <Value>(
        operation: (
          persistence: CommerceEnrollmentAttemptPersistence,
          proof: ReturnType<typeof commerceEnrollmentProofServiceForTransaction>,
          service: CommerceEnrollmentAttemptService,
        ) => Effect.Effect<Value, Error>,
      ) =>
        runtime.transaction((transaction) =>
          Effect.gen(function* scopedAttemptTransaction() {
            yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
            const invoker = scopedRoutineInvokerFromTransaction(makeTransactionExecutor(transaction), scope);
            const persistence = commerceEnrollmentAttemptPersistenceForTransaction(invoker, scope);
            const proof = commerceEnrollmentProofServiceForTransaction(invoker, scope);
            // The deployed Attempt service, including the derived-completion authority: every
            // recorded outcome concludes the Attempt's state from this journey's declaration.
            const service = commerceEnrollmentAttemptServiceForPersistence(
              persistence,
              unusedReconciliationAuthority,
              commerceEnrollmentCompletionAuthorityForPersistence(persistence),
            );
            return yield* operation(persistence, proof, service);
          }),
        );

      yield* cleanup();
      yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));

      const created = yield* inScope((persistence) =>
        persistence.create({
          ...startInput('durable-enrollment-live', 'd6100000-0000-4000-8000-000000000001'),
          storefrontOrigin: Schema.decodeSync(EnrollmentStorefrontOriginSchema)(
            'https://ontos-stage-shop.web-revolution.cz',
          ),
        }),
      );
      const replayedCreate = yield* inScope((persistence) =>
        persistence.create({
          ...startInput('durable-enrollment-live', 'd6100000-0000-4000-8000-000000000002'),
          storefrontOrigin: Schema.decodeSync(EnrollmentStorefrontOriginSchema)(
            'https://ontos-stage-akros.web-revolution.cz',
          ),
        }),
      );
      // The storefront the Attempt started on is recorded once; a replay from another storefront never moves it.
      const storedOrigin = yield* runtime.transaction((transaction) =>
        Effect.gen(function* readStoredStorefront() {
          yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
          const invoker = scopedRoutineInvokerFromTransaction(makeTransactionExecutor(transaction), scope);
          return yield* readEnrollmentStorefrontOrigin(invoker, created.attempt.portalEnrollmentAttemptId);
        }),
      );
      expect(storedOrigin).toStrictEqual(Option.some('https://ontos-stage-shop.web-revolution.cz'));
      expect(created.outcome).toBe('CREATED');
      expect(created.attempt.compositionRevision).toBe(ENROLLMENT_TEST_COMPOSITION_REVISION);
      expect(replayedCreate.attempt.compositionRevision).toBe(ENROLLMENT_TEST_COMPOSITION_REVISION);
      expect(replayedCreate.outcome).toBe('EXISTING');
      expect(replayedCreate.attempt.portalEnrollmentAttemptId).toBe(created.attempt.portalEnrollmentAttemptId);

      const firstClaim = yield* inScope((persistence) =>
        persistence
          .claim(
            claimInput(
              created.attempt.portalEnrollmentAttemptId,
              created.attempt.revision,
              'd6100000-0000-4000-8000-000000000003',
              'provider.account.create',
              'worker-a',
            ),
          )
          .pipe(Effect.flatMap(requireClaimed)),
      );
      yield* admin.transaction((transaction) =>
        Effect.gen(function* extendFixtureLease() {
          yield* transaction.execute(
            sql`
            update commerce_customer_context.portal_enrollment_attempts
               set lease_expires_at = statement_timestamp() + interval '30 seconds'
             where tenant_id = ${tenantId}::uuid
               and portal_enrollment_attempt_id = ${created.attempt.portalEnrollmentAttemptId}::uuid
          `,
            'objects',
          );
          yield* transaction.execute(
            sql`
            update commerce_customer_context.portal_enrollment_owner_operations
               set lease_expires_at = statement_timestamp() + interval '30 seconds'
             where tenant_id = ${tenantId}::uuid
               and portal_enrollment_attempt_id = ${created.attempt.portalEnrollmentAttemptId}::uuid
          `,
            'objects',
          );
        }),
      );
      const busyCode = yield* inScope((persistence) =>
        attemptCode(
          persistence.claim(
            claimInput(
              created.attempt.portalEnrollmentAttemptId,
              firstClaim.attempt.revision,
              'd6100000-0000-4000-8000-000000000004',
              'provider.account.verify',
              'worker-b',
            ),
          ),
        ),
      );
      expect(busyCode).toBe('attempt_lease_conflict');

      yield* admin.transaction((transaction) =>
        Effect.gen(function* expireFixtureLease() {
          yield* transaction.execute(
            sql`
            update commerce_customer_context.portal_enrollment_attempts
               set lease_expires_at = statement_timestamp() - interval '1 second'
             where tenant_id = ${tenantId}::uuid
               and portal_enrollment_attempt_id = ${created.attempt.portalEnrollmentAttemptId}::uuid
          `,
            'objects',
          );
          yield* transaction.execute(
            sql`
            update commerce_customer_context.portal_enrollment_owner_operations
               set lease_expires_at = statement_timestamp() - interval '1 second'
             where tenant_id = ${tenantId}::uuid
               and portal_enrollment_attempt_id = ${created.attempt.portalEnrollmentAttemptId}::uuid
          `,
            'objects',
          );
        }),
      );
      // The fence is reported as a claim outcome, never as a failure: a failure would roll the
      // very transaction back that wrote it, and the durable assertions below would be unreachable.
      const expiredClaim = yield* inScope((persistence) =>
        persistence.claim(
          claimInput(
            created.attempt.portalEnrollmentAttemptId,
            firstClaim.attempt.revision,
            'd6100000-0000-4000-8000-000000000004',
            'provider.account.verify',
            'worker-b',
          ),
        ),
      );
      expect(expiredClaim.outcome).toBe('INDETERMINATE');
      const expiredState = yield* admin.transaction((transaction) =>
        transaction
          .execute<AttemptState>(
            sql`
            select state, revision
              from commerce_customer_context.portal_enrollment_attempts
             where tenant_id = ${tenantId}::uuid
               and portal_enrollment_attempt_id = ${created.attempt.portalEnrollmentAttemptId}::uuid
          `,
            'objects',
          )
          .pipe(Effect.map(one)),
      );
      const expiredOwner = yield* admin.transaction((transaction) =>
        transaction
          .execute<OwnerState>(
            sql`
            select status, reconciliation_ref
              from commerce_customer_context.portal_enrollment_owner_operations
             where tenant_id = ${tenantId}::uuid
               and portal_enrollment_attempt_id = ${created.attempt.portalEnrollmentAttemptId}::uuid
               and owner_invocation_id = ${firstClaim.operation.ownerInvocationId}::uuid
          `,
            'objects',
          )
          .pipe(Effect.map(one)),
      );
      expect(expiredState.state).toBe('RECONCILIATION_REQUIRED');
      expect(expiredOwner.status).toBe('INDETERMINATE');
      expect(expiredOwner.reconciliation_ref).toBe(null);
      const unseenOperationCount = yield* admin.transaction((transaction) =>
        transaction
          .execute<{ readonly operation_count: string }>(
            sql`
            select count(*)::text as operation_count
              from commerce_customer_context.portal_enrollment_owner_operations
             where tenant_id = ${tenantId}::uuid
               and portal_enrollment_attempt_id = ${created.attempt.portalEnrollmentAttemptId}::uuid
               and transition_key = 'provider.account.verify'
          `,
            'objects',
          )
          .pipe(Effect.map(one)),
      );
      expect(unseenOperationCount.operation_count).toBe('0');

      const staleRecordCode = yield* inScope((persistence) =>
        persistence.read({ portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId, tenantId }).pipe(
          Effect.flatMap((current) =>
            attemptCode(
              persistence.record(
                {
                  accountSubject: subject,
                  actorPrincipalId: principalId,
                  expectedRevision: current.revision,
                  failureCode: enrollmentKey('provider_unknown'),
                  failureReason: 'A stale worker must not resolve an indeterminate provider effect',
                  leaseToken: leaseToken('d6100000-0000-4000-8000-000000000005'),
                  ownerInvocationId: firstClaim.operation.ownerInvocationId,
                  ownerModuleKey,
                  portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId,
                  status: 'FAILED',
                  tenantId,
                  transitionKey: firstClaim.operation.transitionKey,
                  workerId: enrollmentKey('worker-stale'),
                },
                'IN_PROGRESS',
              ),
            ),
          ),
        ),
      );
      expect(staleRecordCode).toBe('attempt_indeterminate');

      const reconciliationRef = yield* Schema.decodeEffect(EnrollmentEvidenceReferenceSchema)(
        'd6100000-0000-4000-8000-000000000006',
      );
      const reconciled = yield* inScope((persistence) =>
        persistence.read({ portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId, tenantId }).pipe(
          Effect.flatMap((current) =>
            persistence.reconcile(
              {
                accountSubject: subject,
                actorPrincipalId: principalId,
                expectedRevision: current.revision,
                failureCode: enrollmentKey('provider_failed'),
                failureReason: 'The authoritative owner lookup found no provider account',
                nextState: 'IN_PROGRESS',
                outcomeCode: enrollmentKey('provider_reconciled'),
                ownerInvocationId: firstClaim.operation.ownerInvocationId,
                ownerModuleKey,
                portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId,
                reconciliationRef,
                status: 'FAILED',
                tenantId,
                transitionKey: firstClaim.operation.transitionKey,
              },
              'IN_PROGRESS',
            ),
          ),
        ),
      );
      expect(reconciled.outcome).toBe('RECORDED');
      expect(reconciled.operation.status).toBe('FAILED');
      expect(reconciled.operation.reconciliationRef).toBe(reconciliationRef);

      const retriedClaim = yield* inScope((persistence) =>
        persistence
          .claim(
            claimInput(
              created.attempt.portalEnrollmentAttemptId,
              reconciled.attempt.revision,
              firstClaim.operation.ownerInvocationId,
              'provider.account.create',
              'worker-recovery',
            ),
          )
          .pipe(Effect.flatMap(requireClaimed)),
      );
      expect(retriedClaim.outcome).toBe('CLAIMED');
      const retryLease = retriedClaim.operation.lease;
      if (retryLease === undefined) {
        throw new Error('Expected a lease on the recovered owner transition');
      }

      const proof = yield* inScope((_persistence, proofService) =>
        proofService.verify({
          authenticationNamespaceId: subject.authenticationNamespaceId,
          enrollmentAttemptId: created.attempt.portalEnrollmentAttemptId,
          providerSubjectId: subject.providerSubjectId,
          subjectType: subject.subjectType,
          tenantId,
        }),
      );
      expect(proof.policyVersion).toBe('commerce-enrollment-proof.v1');
      expect(proof.enrollmentAttemptId).toBe(created.attempt.portalEnrollmentAttemptId);

      // Provider account creation is only the journey's first required transition.  Recording it
      // through the deployed service proves the Attempt cannot present itself as COMPLETE while
      // the rest of the declared journey has not happened, whatever the owner would like to say.
      const recorded = yield* inScope((_persistence, _proofService, service) =>
        service.recordOutcome({
          accountSubject: subject,
          actorPrincipalId: principalId,
          expectedRevision: retriedClaim.attempt.revision,
          leaseToken: retryLease.leaseToken,
          outcomeCode: enrollmentKey('provider_created'),
          ownerInvocationId: retriedClaim.operation.ownerInvocationId,
          ownerModuleKey,
          portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId,
          resultDigest,
          resultReference: enrollmentResourceId('provider-account-live-1'),
          status: 'SUCCEEDED',
          tenantId,
          transitionKey: retriedClaim.operation.transitionKey,
          workerId: retryLease.workerId,
        }),
      );
      expect(recorded.attempt.state).toBe('IN_PROGRESS');

      const remainingTransitions = retailSelfEnrollmentJourneyDefinition.requiredTransitions.filter(
        (transition) => transition.transitionKey !== retriedClaim.operation.transitionKey,
      );
      expect(remainingTransitions.length).toBeGreaterThan(0);
      let journeyState = recorded.attempt.state;
      for (const [index, transition] of remainingTransitions.entries()) {
        const ownerInvocation = `d6100000-0000-4000-8000-0000000000${(0x21 + index).toString(16)}`;
        const claimed = yield* inScope((_persistence, _proofService, service) =>
          service.read({ portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId, tenantId }).pipe(
            Effect.flatMap((current) => service.claimTransition(journeyClaim(current, transition, ownerInvocation))),
            Effect.flatMap(requireClaimed),
          ),
        );
        const { lease } = claimed.operation;
        if (lease === undefined) {
          throw new Error('Expected a lease on the claimed journey transition');
        }
        const step = yield* inScope((_persistence, _proofService, service) =>
          service.recordOutcome({
            accountSubject: subject,
            actorPrincipalId: principalId,
            expectedRevision: claimed.attempt.revision,
            leaseToken: lease.leaseToken,
            outcomeCode: enrollmentKey('journey_step_recorded'),
            ownerInvocationId: claimed.operation.ownerInvocationId,
            ownerModuleKey: claimed.operation.ownerModuleKey,
            portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId,
            resultDigest,
            status: 'SUCCEEDED',
            tenantId,
            transitionKey: claimed.operation.transitionKey,
            workerId: lease.workerId,
          }),
        );
        journeyState = step.attempt.state;
        expect(journeyState).toBe(index === remainingTransitions.length - 1 ? 'COMPLETE' : 'IN_PROGRESS');
      }
      // Only the outcome that proves the journey's last required transition derives COMPLETE.
      expect(journeyState).toBe('COMPLETE');

      const terminalProof = yield* inScope((_persistence, proofService) =>
        proofService
          .verify({
            authenticationNamespaceId: subject.authenticationNamespaceId,
            enrollmentAttemptId: created.attempt.portalEnrollmentAttemptId,
            providerSubjectId: subject.providerSubjectId,
            subjectType: subject.subjectType,
            tenantId,
          })
          .pipe(Effect.match({ onFailure: () => 'rejected', onSuccess: () => 'unexpected' })),
      );
      expect(terminalProof).toBe('rejected');

      const concurrentAttempt = yield* inScope((persistence) =>
        persistence.create(startInput('durable-enrollment-concurrent', 'd6100000-0000-4000-8000-000000000007')),
      );
      const concurrentResults = yield* Effect.all(
        [
          inScope((persistence) =>
            claimRaceResult(
              persistence.claim(
                claimInput(
                  concurrentAttempt.attempt.portalEnrollmentAttemptId,
                  concurrentAttempt.attempt.revision,
                  'd6100000-0000-4000-8000-000000000008',
                  'provider.account.create',
                  'worker-concurrent-a',
                ),
              ),
            ),
          ),
          inScope((persistence) =>
            claimRaceResult(
              persistence.claim(
                claimInput(
                  concurrentAttempt.attempt.portalEnrollmentAttemptId,
                  concurrentAttempt.attempt.revision,
                  'd6100000-0000-4000-8000-000000000009',
                  'provider.account.verify',
                  'worker-concurrent-b',
                ),
              ),
            ),
          ),
        ],
        { concurrency: 2 },
      );
      const successfulClaims = concurrentResults.filter((result) => result.kind === 'success');
      const failedClaim = concurrentResults.find((result) => result.kind === 'failure');
      expect(successfulClaims.length).toBe(1);
      if (failedClaim === undefined || failedClaim.kind !== 'failure') {
        throw new Error('Expected one concurrent claim to lose the Attempt revision race');
      }
      expect(failedClaim.code).toBe('attempt_revision_conflict');

      const rawTableResult = yield* Effect.exit(
        runtime.transaction((transaction) =>
          Effect.gen(function* deniedRawTableRead() {
            yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
            return yield* transaction.execute(
              sql`select portal_enrollment_attempt_id from commerce_customer_context.portal_enrollment_attempts`,
              'objects',
            );
          }),
        ),
      );
      expect(Exit.isFailure(rawTableResult)).toBe(true);
    }),
  ),
);

it.live('reconciles a FAILED owner_reconciliation_required outcome instead of reporting CONFLICT', () =>
  Effect.scoped(
    Effect.gen(function* reconcileOwnerRequiredFailureAcceptance() {
      yield* installEnrollmentTestAuthority(ENROLLMENT_TEST_COMPOSITION_REVISION);
      const connections = yield* loadDatabaseConnectionPair();
      const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
      const runtimeClient = yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 4 });
      const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, commerceCustomerContextRelations);

      const cleanup = () => cleanupTenantFixtures(admin);

      const inScope = <Value>(
        operation: (persistence: CommerceEnrollmentAttemptPersistence) => Effect.Effect<Value, Error>,
      ) =>
        runtime.transaction((transaction) =>
          Effect.gen(function* scopedAttemptTransaction() {
            yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
            const invoker = scopedRoutineInvokerFromTransaction(makeTransactionExecutor(transaction), scope);
            const persistence = commerceEnrollmentAttemptPersistenceForTransaction(invoker, scope);
            return yield* operation(persistence);
          }),
        );

      yield* cleanup();
      yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));

      const created = yield* inScope((persistence) =>
        persistence.create(
          startInput('durable-enrollment-owner-required-failure', 'd6200000-0000-4000-8000-000000000001'),
        ),
      );

      const [transition] = retailSelfEnrollmentJourneyDefinition.requiredTransitions;
      if (transition === undefined) {
        throw new Error('Expected the retail self-enrollment journey to declare at least one required transition');
      }

      const claimed = yield* inScope((persistence) =>
        persistence
          .claim(journeyClaim(created.attempt, transition, 'd6200000-0000-4000-8000-000000000002'))
          .pipe(Effect.flatMap(requireClaimed)),
      );
      const { lease } = claimed.operation;
      if (lease === undefined) {
        throw new Error('Expected a lease on the claimed owner transition');
      }

      // The owner reports "reconcile later" (a Party match style ambiguity): journaled as FAILED
      // with the owner_reconciliation_required failure code, which is the case the new routine
      // makes reconcilable — the fixture the fail-without-fix run exercises against the old body.
      const recorded = yield* inScope((persistence) =>
        persistence.record(
          {
            accountSubject: subject,
            actorPrincipalId: principalId,
            expectedRevision: claimed.attempt.revision,
            failureCode: enrollmentKey(OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE),
            failureReason: 'The owner candidate is ambiguous and must be reconciled',
            leaseToken: lease.leaseToken,
            nextState: 'RECONCILIATION_REQUIRED',
            ownerInvocationId: claimed.operation.ownerInvocationId,
            ownerModuleKey: claimed.operation.ownerModuleKey,
            portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId,
            status: 'FAILED',
            tenantId,
            transitionKey: claimed.operation.transitionKey,
            workerId: lease.workerId,
          },
          'RECONCILIATION_REQUIRED',
        ),
      );
      expect(recorded.outcome).toBe('RECORDED');
      expect(recorded.attempt.state).toBe('RECONCILIATION_REQUIRED');
      expect(recorded.operation.status).toBe('FAILED');
      expect(recorded.operation.failureCode).toBe(enrollmentKey(OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE));

      // A reconciliation that itself reports the same owner_reconciliation_required failure must
      // not be rejected either, and it must leave the Attempt exactly where it was.
      const repeatedFailureRef = yield* Schema.decodeEffect(EnrollmentEvidenceReferenceSchema)(
        'd6200000-0000-4000-8000-000000000003',
      );
      const stillRequired = yield* inScope((persistence) =>
        persistence.reconcile(
          {
            accountSubject: subject,
            actorPrincipalId: principalId,
            expectedRevision: recorded.attempt.revision,
            failureCode: enrollmentKey(OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE),
            failureReason: 'The owner candidate is still ambiguous',
            ownerInvocationId: claimed.operation.ownerInvocationId,
            ownerModuleKey: claimed.operation.ownerModuleKey,
            portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId,
            reconciliationRef: repeatedFailureRef,
            status: 'FAILED',
            tenantId,
            transitionKey: claimed.operation.transitionKey,
          },
          'RECONCILIATION_REQUIRED',
        ),
      );
      expect(stillRequired.outcome).toBe('RECORDED');
      expect(stillRequired.attempt.state).toBe('RECONCILIATION_REQUIRED');

      const reconciliationRef = yield* Schema.decodeEffect(EnrollmentEvidenceReferenceSchema)(
        'd6200000-0000-4000-8000-000000000004',
      );
      const reconciled = yield* inScope((persistence) =>
        persistence.reconcile(
          {
            accountSubject: subject,
            actorPrincipalId: principalId,
            expectedRevision: stillRequired.attempt.revision,
            outcomeCode: enrollmentKey('owner_candidate_resolved'),
            ownerInvocationId: claimed.operation.ownerInvocationId,
            ownerModuleKey: claimed.operation.ownerModuleKey,
            portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId,
            reconciliationRef,
            resultReference: enrollmentResourceId('owner-candidate-live-1'),
            status: 'SUCCEEDED',
            tenantId,
            transitionKey: claimed.operation.transitionKey,
          },
          'IN_PROGRESS',
        ),
      );
      expect(reconciled.outcome).toBe('RECORDED');
      expect(reconciled.operation.status).toBe('SUCCEEDED');
      expect(reconciled.attempt.state).not.toBe('RECONCILIATION_REQUIRED');
      expect(reconciled.attempt.state).toBe('IN_PROGRESS');
    }),
  ),
);

const tenantB = Schema.decodeSync(EnrollmentTenantIdSchema)('d6000000-0000-4000-8000-000000000097');
const scopeB = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:commerce-enrollment-attempts:run:integration-tenant-b',
    authMethod: 'system',
    principalId,
    tenantId: tenantB,
  }),
  correlationId: 'commerce-enrollment-attempts.integration-tenant-b',
};

const cleanupFixturesForTenant = (
  admin: Effect.Success<ReturnType<typeof makeTestDatabaseFromClient<typeof commerceCustomerContextRelations>>>,
  forTenantId: typeof tenantId,
) =>
  admin.transaction((transaction: CommerceCustomerContextTransaction) =>
    Effect.gen(function* cleanFixturesForTenant() {
      yield* transaction.execute(
        sql`
        delete from core.application_composition_durable_work
        where owner_module_key = 'commerce.customer-context'
          and (work_id like ${`enrollment-attempt:${forTenantId}:%`}
            or work_id like ${`enrollment-operation:${forTenantId}:%`})
      `,
        'objects',
      );
      yield* transaction.execute(sql`set local session_replication_role = 'replica'`, 'objects');
      yield* transaction
        .delete(portalEnrollmentOwnerOperations)
        .where(eq(portalEnrollmentOwnerOperations.tenantId, forTenantId));
      yield* transaction.delete(portalEnrollmentAttempts).where(eq(portalEnrollmentAttempts.tenantId, forTenantId));
    }),
  );

const postgresErrorCode = (exit: Exit.Exit<unknown, unknown>): string | undefined =>
  Exit.isFailure(exit)
    ? findPostgresFailure(exit.cause).pipe(
        Option.map(({ code }) => code),
        Option.getOrUndefined,
      )
    : undefined;

it.live(
  'retains the admitted release, blocks draining pending work, and fences a late transaction after promotion',
  () =>
    Effect.scoped(
      Effect.gen(function* originalEnrollmentRelease() {
        const fixture = yield* makeEnrollmentAcceptanceFixture({ tenantId }, ENROLLMENT_TEST_COMPOSITION_REVISION);
        const authority = yield* installEnrollmentTestAuthority(ENROLLMENT_TEST_COMPOSITION_REVISION);
        const connections = yield* loadDatabaseConnectionPair();
        const coreClient = yield* makeTestPgClient(connections.admin.connectionString);
        const core = yield* makeTestDatabaseFromClient(coreClient, coreRelations);
        const input = startInput('original-release-native', 'd6990000-0000-4000-8000-000000000001');
        const created = yield* startEnrollmentAcceptanceAttempt(fixture, input);
        const replayed = yield* startEnrollmentAcceptanceAttempt(fixture, {
          ...input,
          actionInvocationId: actionInvocationId('d6990000-0000-4000-8000-000000000002'),
        });
        expect(replayed.portalEnrollmentAttemptId).toBe(created.portalEnrollmentAttemptId);
        expect(replayed.compositionRevision).toBe(ENROLLMENT_TEST_COMPOSITION_REVISION);
        const [cutoverStatement] = readMigrationStatements(
          new URL('../../drizzle/', import.meta.url),
          '20261002170900_enrollment-original-composition-revision',
        );
        assert.isDefined(cutoverStatement);
        const cutoverGate = yield* Schema.decodeEffect(Schema.NonEmptyString)(cutoverStatement);
        const gateStart = cutoverGate.indexOf('DO $migration$');
        const populatedJournalCutover = yield* fixture.admin
          .transaction((transaction) =>
            Effect.gen(function* executeNativeCutoverGate() {
              yield* transaction.execute(sql.raw(cutoverGate.slice(0, gateStart)), 'objects');
              yield* transaction.execute(sql.raw(cutoverGate.slice(gateStart)), 'objects');
            }),
          )
          .pipe(Effect.exit);
        expect(postgresErrorCode(populatedJournalCutover)).toBe('23514');
        const rebind = yield* fixture.admin
          .transaction((transaction) =>
            transaction
              .update(portalEnrollmentAttempts)
              .set({ compositionRevision: 'b'.repeat(64) })
              .where(eq(portalEnrollmentAttempts.portalEnrollmentAttemptId, created.portalEnrollmentAttemptId)),
          )
          .pipe(Effect.exit);
        expect(postgresErrorCode(rebind)).toBe('22023');

        const changedIntentRevision = yield* fixture
          .run(fixture.scope, (transaction) =>
            commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).create({
              ...input,
              compositionRevision: 'b'.repeat(64),
            }),
          )
          .pipe(Effect.exit);
        expect(Exit.isFailure(changedIntentRevision)).toBe(true);

        yield* backdateEnrollmentAcceptanceAttempt(fixture, created.portalEnrollmentAttemptId, '2001-01-01T00:00:00Z');
        const store = commerceEnrollmentDueAttemptStoreForRun(fixture.runWorker);
        const due = yield* store.listDue({ after: Option.none(), limit: 500, maxSweeps: 3, staleAfterMillis: 0 });
        const listed = due.find((row) => row.portalEnrollmentAttemptId === created.portalEnrollmentAttemptId);
        expect(listed?.compositionRevision).toBe(ENROLLMENT_TEST_COMPOSITION_REVISION);
        const sweep = {
          claimTtlMillis: 0,
          compositionRevision: ENROLLMENT_TEST_COMPOSITION_REVISION,
          maxSweeps: 3,
          portalEnrollmentAttemptId: created.portalEnrollmentAttemptId,
          revision: created.revision,
          tenantId,
        };
        expect(
          Exit.isFailure(yield* store.claimSweep({ ...sweep, compositionRevision: 'b'.repeat(64) }).pipe(Effect.exit)),
        ).toBe(true);
        expect(yield* store.claimSweep(sweep)).toStrictEqual(Option.some(1));

        const claimed = yield* fixture.run(fixture.scope, (transaction) =>
          commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).claim({
            ...claimInput(
              created.portalEnrollmentAttemptId,
              created.revision,
              'd6990000-0000-4000-8000-000000000003',
              'provider.account.create',
              'release-worker',
            ),
            leaseDurationMs: 30_000,
          }),
        );
        expect(claimed.outcome).toBe('CLAIMED');
        expect(claimed.attempt.compositionRevision).toBe(ENROLLMENT_TEST_COMPOSITION_REVISION);

        const successful = yield* requireClaimed(claimed);
        const terminateInput = {
          actionInvocationId: actionInvocationId('d6990000-0000-4000-8000-000000000004'),
          actorPrincipalId: principalId,
          compositionRevision: ENROLLMENT_TEST_COMPOSITION_REVISION,
          expectedRevision: successful.attempt.revision,
          portalEnrollmentAttemptId: created.portalEnrollmentAttemptId,
          reason: 'owner_finished',
          tenantId,
        };
        const deniedTermination = yield* fixture.run(fixture.scope, (transaction) =>
          commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope)
            .terminate(terminateInput)
            .pipe(attemptCode),
        );
        expect(deniedTermination).toBe('attempt_indeterminate');
        const stillPending = yield* fixture.run(fixture.scope, (transaction) =>
          commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).read({
            portalEnrollmentAttemptId: created.portalEnrollmentAttemptId,
            tenantId,
          }),
        );
        expect(stillPending.state).toBe('IN_PROGRESS');
        const optionalInvocationId = actionInvocationId('d6990000-0000-4000-8000-000000000005');
        const optionalLease = leaseToken('d6990000-0000-4000-8000-000000000006');
        const optionalTransition = transitionKey('optional.owner.effect');
        yield* fixture.admin.transaction((transaction) =>
          transaction.insert(portalEnrollmentOwnerOperations).values({
            actorPrincipalId: principalId,
            leaseExpiresAt: sql`clock_timestamp() + interval '30 seconds'`,
            leaseOwner: 'optional-worker',
            leaseToken: optionalLease,
            ownerInvocationId: optionalInvocationId,
            ownerModuleKey,
            portalEnrollmentAttemptId: created.portalEnrollmentAttemptId,
            requestDigest,
            required: false,
            status: 'IN_PROGRESS',
            tenantId,
            transitionKey: optionalTransition,
          }),
        );
        yield* core.transaction((transaction) =>
          closeApplicationCompositionDurableAdmission(transaction, ENROLLMENT_TEST_COMPOSITION_REVISION),
        );
        const deniedDrain = yield* core
          .transaction((transaction) =>
            drainApplicationCompositionAuthority(transaction, ENROLLMENT_TEST_COMPOSITION_REVISION),
          )
          .pipe(Effect.exit);
        expect(Exit.isFailure(deniedDrain)).toBe(true);
        const requiredOutcome = {
          accountSubject: subject,
          actorPrincipalId: principalId,
          expectedRevision: successful.attempt.revision,
          leaseToken: yield* Schema.decodeUnknownEffect(EnrollmentLeaseTokenSchema)(
            successful.operation.lease?.leaseToken,
          ),
          ownerInvocationId: successful.operation.ownerInvocationId,
          ownerModuleKey: successful.operation.ownerModuleKey,
          portalEnrollmentAttemptId: created.portalEnrollmentAttemptId,
          resultReference: enrollmentResourceId('original-release-account'),
          status: 'SUCCEEDED' as const,
          tenantId,
          transitionKey: successful.operation.transitionKey,
          workerId: enrollmentKey('release-worker'),
        };
        const deniedCompletion = yield* fixture
          .run(fixture.scope, (transaction) =>
            commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).record(
              requiredOutcome,
              'COMPLETE',
            ),
          )
          .pipe(Effect.exit);
        expect(postgresErrorCode(deniedCompletion)).toBe('attempt_unavailable');
        const completionRefused = yield* fixture.run(fixture.scope, (transaction) =>
          commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).read({
            portalEnrollmentAttemptId: created.portalEnrollmentAttemptId,
            tenantId,
          }),
        );
        expect(completionRefused.state).toBe('IN_PROGRESS');
        // The optional owner fixture reports its authoritative answer through the actual journal
        // table and native trigger; the required owner below uses its production record routine.
        yield* fixture.admin.transaction((transaction) =>
          transaction
            .update(portalEnrollmentOwnerOperations)
            .set({
              completedAt: sql`clock_timestamp()`,
              leaseExpiresAt: null,
              leaseOwner: null,
              leaseToken: null,
              resultReference: 'optional-owner-result',
              status: 'SUCCEEDED',
            })
            .where(eq(portalEnrollmentOwnerOperations.ownerInvocationId, optionalInvocationId)),
        );
        const finished = yield* fixture.run(fixture.scope, (transaction) =>
          commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).record(
            {
              ...requiredOutcome,
              expectedRevision: successful.attempt.revision,
            },
            'IN_PROGRESS',
          ),
        );
        const completed = yield* fixture.run(fixture.scope, (transaction) =>
          commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).terminate({
            ...terminateInput,
            expectedRevision: finished.attempt.revision,
          }),
        );
        yield* core.transaction((transaction) =>
          drainApplicationCompositionAuthority(transaction, ENROLLMENT_TEST_COMPOSITION_REVISION),
        );
        const deniedStart = yield* fixture
          .run(fixture.scope, (transaction) =>
            commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).create({
              ...input,
              intentKey: enrollmentKey('denied-during-draining'),
            }),
          )
          .pipe(Effect.exit);
        expect(Exit.isFailure(deniedStart)).toBe(true);
        const late = yield* makeTestPgSession(connections.runtime.connectionString);
        yield* late.unsafe('BEGIN');
        yield* Effect.addFinalizer(() => late.unsafe('ROLLBACK').pipe(Effect.orDie));
        yield* late.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenantId]);
        const [captured] = yield* late.unsafe<{ composition_revision: string }>(
          'select composition_revision from commerce_customer_context.read_portal_enrollment_attempt($1::uuid, $2::uuid)',
          [tenantId, created.portalEnrollmentAttemptId],
        );
        expect(captured?.composition_revision).toBe(ENROLLMENT_TEST_COMPOSITION_REVISION);
        yield* authority.setRelease('b'.repeat(64), 'active');
        yield* late.unsafe("select set_config('ontos.tenant_id', '', true)");
        const staleMutation = yield* late
          .unsafe(
            'select commerce_customer_context.claim_portal_enrollment_sweep($1::uuid, $2::uuid, $3::integer, 3, 0, $4::text)',
            [
              tenantId,
              created.portalEnrollmentAttemptId,
              completed.attempt.revision,
              ENROLLMENT_TEST_COMPOSITION_REVISION,
            ],
          )
          .pipe(Effect.exit);
        expect(postgresErrorCode(staleMutation)).toBe('55000');
      }),
    ),
);

it.live('closes owner admission while already claimed effects retain operation-scoped markers', () =>
  Effect.scoped(
    Effect.gen(function* existingAttemptFinishesAfterAdmissionCloses() {
      const fixture = yield* makeEnrollmentAcceptanceFixture({ tenantId }, ENROLLMENT_TEST_COMPOSITION_REVISION);
      const connections = yield* loadDatabaseConnectionPair();
      const coreClient = yield* makeTestPgClient(connections.admin.connectionString);
      const core = yield* makeTestDatabaseFromClient(coreClient, coreRelations);
      const created = yield* startEnrollmentAcceptanceAttempt(
        fixture,
        startInput('closed-admission-existing-attempt', 'd69b0000-0000-4000-8000-000000000001'),
      );
      const marker = `enrollment-operation:${tenantId}:${created.portalEnrollmentAttemptId}:d69b0000-0000-4000-8000-000000000003`;
      const ownedMarkers = coreClient.unsafe<{ work_id: string }>(
        "select work_id from core.application_composition_durable_work where owner_module_key = 'commerce.customer-context' and original_revision = $1 and (work_id like $2 or work_id like $3) order by work_id",
        [
          ENROLLMENT_TEST_COMPOSITION_REVISION,
          `enrollment-attempt:${tenantId}:%`,
          `enrollment-operation:${tenantId}:%`,
        ],
      );
      expect(yield* ownedMarkers).toStrictEqual([]);
      const claimed = yield* fixture.run(fixture.scope, (transaction) =>
        commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).claim({
          ...claimInput(
            created.portalEnrollmentAttemptId,
            created.revision,
            'd69b0000-0000-4000-8000-000000000003',
            'provider.account.create',
            'closed-admission-worker',
          ),
          leaseDurationMs: 60_000,
        }),
      );
      const successful = yield* requireClaimed(claimed);
      expect((yield* ownedMarkers).map((row) => row.work_id)).toStrictEqual([marker]);
      yield* core.transaction((transaction) =>
        closeApplicationCompositionDurableAdmission(transaction, ENROLLMENT_TEST_COMPOSITION_REVISION),
      );
      expect(
        yield* core.transaction((transaction) =>
          isApplicationCompositionDurableWorkDrained(transaction, ENROLLMENT_TEST_COMPOSITION_REVISION),
        ),
      ).toBe(false);
      const deniedStart = yield* fixture
        .run(fixture.scope, (transaction) =>
          commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).create(
            startInput('closed-admission-new-attempt', 'd69b0000-0000-4000-8000-000000000002'),
          ),
        )
        .pipe(Effect.exit);
      expect(Exit.isFailure(deniedStart)).toBe(true);
      const prematureTerminal = yield* fixture.admin
        .transaction((transaction) =>
          transaction
            .update(portalEnrollmentAttempts)
            .set({ state: 'COMPLETE' })
            .where(eq(portalEnrollmentAttempts.portalEnrollmentAttemptId, created.portalEnrollmentAttemptId)),
        )
        .pipe(Effect.exit);
      expect(postgresErrorCode(prematureTerminal)).toBe('55000');
      expect((yield* ownedMarkers).map((row) => row.work_id)).toStrictEqual([marker]);
      const finished = yield* fixture.run(fixture.scope, (transaction) =>
        commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).record(
          {
            accountSubject: subject,
            actorPrincipalId: principalId,
            expectedRevision: successful.attempt.revision,
            leaseToken: Schema.decodeUnknownSync(EnrollmentLeaseTokenSchema)(successful.operation.lease?.leaseToken),
            ownerInvocationId: successful.operation.ownerInvocationId,
            ownerModuleKey: successful.operation.ownerModuleKey,
            portalEnrollmentAttemptId: created.portalEnrollmentAttemptId,
            resultReference: enrollmentResourceId('closed-admission-account'),
            status: 'SUCCEEDED',
            tenantId,
            transitionKey: successful.operation.transitionKey,
            workerId: enrollmentKey('closed-admission-worker'),
          },
          'IN_PROGRESS',
        ),
      );
      expect(yield* ownedMarkers).toStrictEqual([]);
      yield* core.transaction((transaction) =>
        resumeApplicationCompositionDurableAdmission(transaction, ENROLLMENT_TEST_COMPOSITION_REVISION),
      );

      // The child admission holds the same parent row lock as terminal completion. The terminal
      // routine must observe that child after its lock wait, rather than clear its only marker.
      const child = yield* makeTestPgSession(connections.admin.connectionString);
      yield* child.unsafe('BEGIN');
      yield* Effect.addFinalizer(() => child.unsafe('ROLLBACK').pipe(Effect.orDie));
      const [childBackend] = yield* child.unsafe<{ pid: number }>('select pg_backend_pid() as pid');
      assert.isDefined(childBackend);
      const childPid = yield* Schema.decodeEffect(Schema.Number)(childBackend.pid);
      const racedInvocation = actionInvocationId('d69b0000-0000-4000-8000-000000000004');
      yield* child.unsafe(
        "insert into commerce_customer_context.portal_enrollment_owner_operations (tenant_id, portal_enrollment_attempt_id, transition_key, owner_module_key, owner_invocation_id, actor_principal_id, request_digest, required, status, lease_owner, lease_token, lease_expires_at) values ($1::uuid, $2::uuid, 'raced.owner.effect', $3::text, $4::uuid, $5::uuid, $6::text, false, 'IN_PROGRESS', 'raced-worker', $7::uuid, clock_timestamp() + interval '1 hour')",
        [
          tenantId,
          created.portalEnrollmentAttemptId,
          ownerModuleKey,
          racedInvocation,
          principalId,
          requestDigest,
          'd69b0000-0000-4000-8000-000000000005',
        ],
      );
      const terminateInput = {
        actionInvocationId: actionInvocationId('d69b0000-0000-4000-8000-000000000006'),
        actorPrincipalId: principalId,
        compositionRevision: ENROLLMENT_TEST_COMPOSITION_REVISION,
        expectedRevision: finished.attempt.revision,
        portalEnrollmentAttemptId: created.portalEnrollmentAttemptId,
        reason: 'owner_finished',
        tenantId,
      };
      const terminalSession = yield* makeTestPgSession(connections.runtime.connectionString);
      yield* terminalSession.unsafe('BEGIN');
      yield* Effect.addFinalizer(() => terminalSession.unsafe('ROLLBACK').pipe(Effect.orDie));
      yield* terminalSession.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenantId]);
      const [terminalBackend] = yield* terminalSession.unsafe<{ pid: number }>('select pg_backend_pid() as pid');
      assert.isDefined(terminalBackend);
      const terminalPid = yield* Schema.decodeEffect(Schema.Number)(terminalBackend.pid);
      const terminal = yield* terminalSession
        .unsafe<{ attempt_outcome: string; composition_revision: string }>(
          'select attempt_outcome, composition_revision from commerce_customer_context.terminate_portal_enrollment($1::uuid, $2::uuid, $3::integer, $4::uuid, $5::uuid, $6::text)',
          [
            tenantId,
            created.portalEnrollmentAttemptId,
            terminateInput.expectedRevision,
            terminateInput.actionInvocationId,
            terminateInput.actorPrincipalId,
            terminateInput.reason,
          ],
        )
        .pipe(Effect.forkChild);
      let blocked = false;
      for (let observation = 0; observation < 1000 && !blocked; observation += 1) {
        const [waiting] = yield* coreClient.unsafe<{ blocked: boolean }>(
          'select $2::integer = any(pg_blocking_pids($1::integer)) as blocked',
          [terminalPid, childPid],
        );
        blocked = waiting !== undefined && waiting.blocked;
      }
      expect(blocked).toBe(true);
      yield* child.unsafe('COMMIT');
      const [refusedTerminal] = yield* Fiber.join(terminal);
      expect(refusedTerminal?.attempt_outcome).toBe('INDETERMINATE');
      expect(refusedTerminal?.composition_revision).toBe(ENROLLMENT_TEST_COMPOSITION_REVISION);
      yield* terminalSession.unsafe('COMMIT');
      yield* core.transaction((transaction) =>
        closeApplicationCompositionDurableAdmission(transaction, ENROLLMENT_TEST_COMPOSITION_REVISION),
      );
      expect((yield* ownedMarkers).map((row) => row.work_id)).toStrictEqual([
        `enrollment-operation:${tenantId}:${created.portalEnrollmentAttemptId}:${racedInvocation}`,
      ]);
      yield* fixture.admin.transaction((transaction) =>
        transaction
          .update(portalEnrollmentOwnerOperations)
          .set({
            completedAt: sql`clock_timestamp()`,
            leaseExpiresAt: null,
            leaseOwner: null,
            leaseToken: null,
            resultReference: 'raced-owner-result',
            status: 'SUCCEEDED',
          })
          .where(eq(portalEnrollmentOwnerOperations.ownerInvocationId, racedInvocation)),
      );
      expect(
        yield* core.transaction((transaction) =>
          isApplicationCompositionDurableWorkDrained(transaction, ENROLLMENT_TEST_COMPOSITION_REVISION),
        ),
      ).toBe(true);
      yield* fixture.run(fixture.scope, (transaction) =>
        commerceEnrollmentAttemptPersistenceForTransaction(transaction, fixture.scope).terminate(terminateInput),
      );
      expect(yield* ownedMarkers).toStrictEqual([]);
      expect(
        yield* core.transaction((transaction) =>
          isApplicationCompositionDurableWorkDrained(transaction, ENROLLMENT_TEST_COMPOSITION_REVISION),
        ),
      ).toBe(true);
      const childAfterTerminal = yield* fixture.admin
        .transaction((transaction) =>
          transaction.insert(portalEnrollmentOwnerOperations).values({
            actorPrincipalId: principalId,
            leaseExpiresAt: sql`clock_timestamp() + interval '1 hour'`,
            leaseOwner: 'late-worker',
            leaseToken: leaseToken('d69b0000-0000-4000-8000-000000000008'),
            ownerInvocationId: actionInvocationId('d69b0000-0000-4000-8000-000000000007'),
            ownerModuleKey,
            portalEnrollmentAttemptId: created.portalEnrollmentAttemptId,
            requestDigest,
            required: false,
            status: 'IN_PROGRESS',
            tenantId,
            transitionKey: transitionKey('late.owner.effect'),
          }),
        )
        .pipe(Effect.exit);
      expect(postgresErrorCode(childAfterTerminal)).toBe('55000');
      expect(yield* ownedMarkers).toStrictEqual([]);
    }),
  ),
);

// Codex P1: `read_portal_enrollment_attempt` and `read_portal_enrollment_owner_operation` never
// compared `p_tenant_id` with the verified `ontos.tenant_id` scope, unlike every mutation routine
// on this Attempt. A transaction scoped to one Tenant could pass another Tenant's id as
// `p_tenant_id` and read that Tenant's row through the SECURITY DEFINER projection. This proves
// the migrated guard by calling the routines directly with raw SQL (bypassing the app-level
// `ensureTenant` check and the `defineScopedRoutine` context injection, which never let a
// mismatched tenant id reach the routine in the first place) so the database's own defense is what
// is under test.
it.live("rejects a cross-Tenant read of another Tenant's enrollment Attempt and owner operation", () =>
  Effect.scoped(
    Effect.gen(function* crossTenantReadRejected() {
      yield* installEnrollmentTestAuthority(ENROLLMENT_TEST_COMPOSITION_REVISION);
      const connections = yield* loadDatabaseConnectionPair();
      const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
      const runtimeClient = yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 4 });
      const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, commerceCustomerContextRelations);

      const cleanup = () =>
        Effect.all([cleanupTenantFixtures(admin), cleanupFixturesForTenant(admin, tenantB)], { concurrency: 1 });

      yield* cleanup();
      yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));

      const inScopeB = <Value>(
        operation: (persistence: CommerceEnrollmentAttemptPersistence) => Effect.Effect<Value, Error>,
      ) =>
        runtime.transaction((transaction) =>
          Effect.gen(function* scopedAttemptTransactionB() {
            yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantB}, true)`, 'objects');
            const invoker = scopedRoutineInvokerFromTransaction(makeTransactionExecutor(transaction), scopeB);
            const persistence = commerceEnrollmentAttemptPersistenceForTransaction(invoker, scopeB);
            return yield* operation(persistence);
          }),
        );

      const createdB = yield* inScopeB((persistence) =>
        persistence.create({
          actionInvocationId: actionInvocationId('d6970000-0000-4000-8000-000000000001'),
          actorPrincipalId: principalId,
          compositionRevision: ENROLLMENT_TEST_COMPOSITION_REVISION,
          intentDigest: requestDigest,
          intentKey: enrollmentKey('durable-enrollment-tenant-b'),
          journey: 'RETAIL_SELF_ENROLLMENT',
          tenantId: tenantB,
        }),
      );
      const claimedB = yield* inScopeB((persistence) =>
        persistence
          .claim({
            ...claimInput(
              createdB.attempt.portalEnrollmentAttemptId,
              createdB.attempt.revision,
              'd6970000-0000-4000-8000-000000000002',
              'provider.account.create',
              'worker-tenant-b',
            ),
            tenantId: tenantB,
          })
          .pipe(Effect.flatMap(requireClaimed)),
      );

      const attackerReadAttempt = yield* Effect.exit(
        runtime.transaction((transaction) =>
          Effect.gen(function* crossTenantAttemptRead() {
            yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
            return yield* transaction.execute(
              sql`select * from commerce_customer_context.read_portal_enrollment_attempt(${tenantB}, ${createdB.attempt.portalEnrollmentAttemptId})`,
              'objects',
            );
          }),
        ),
      );
      expect(Exit.isFailure(attackerReadAttempt)).toBe(true);
      expect(postgresErrorCode(attackerReadAttempt)).toBe('42501');

      const attackerReadOwnerOperation = yield* Effect.exit(
        runtime.transaction((transaction) =>
          Effect.gen(function* crossTenantOwnerOperationRead() {
            yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
            return yield* transaction.execute(
              sql`select * from commerce_customer_context.read_portal_enrollment_owner_operation(${tenantB}, ${createdB.attempt.portalEnrollmentAttemptId}, ${claimedB.operation.ownerModuleKey}, ${claimedB.operation.transitionKey})`,
              'objects',
            );
          }),
        ),
      );
      expect(Exit.isFailure(attackerReadOwnerOperation)).toBe(true);
      expect(postgresErrorCode(attackerReadOwnerOperation)).toBe('42501');

      // The same-Tenant read still works: the guard compares, it does not simply forbid.
      const ownReadAttempt = yield* inScopeB((persistence) =>
        persistence.read({ portalEnrollmentAttemptId: createdB.attempt.portalEnrollmentAttemptId, tenantId: tenantB }),
      );
      expect(ownReadAttempt.portalEnrollmentAttemptId).toBe(createdB.attempt.portalEnrollmentAttemptId);

      const ownReadOwnerOperation = yield* inScopeB((persistence) =>
        persistence.readOperation({
          ownerModuleKey: claimedB.operation.ownerModuleKey,
          portalEnrollmentAttemptId: createdB.attempt.portalEnrollmentAttemptId,
          tenantId: tenantB,
          transitionKey: claimedB.operation.transitionKey,
        }),
      );
      expect(ownReadOwnerOperation.portalEnrollmentAttemptId).toBe(createdB.attempt.portalEnrollmentAttemptId);
    }),
  ),
);
