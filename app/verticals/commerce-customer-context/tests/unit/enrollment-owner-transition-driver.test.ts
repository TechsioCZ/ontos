import { DateTime, Deferred, Effect, Fiber, Option, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import type { AttemptClaimResult, AttemptRecordResult } from '../../src/enrollment/attempts/attempt-persistence.ts';
import type { CommerceEnrollmentAttemptService } from '../../src/enrollment/attempts/attempt-service.ts';
import {
  CommerceEnrollmentAttemptIndeterminate,
  CommerceEnrollmentAttemptRejected,
  CommerceEnrollmentAttemptUnavailable,
} from '../../src/enrollment/attempts/errors.ts';
import { OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE } from '../../src/enrollment/journeys/retail-self-enrollment-contracts.ts';
import {
  CommerceEnrollmentOwnerEffectIndeterminate,
  CommerceEnrollmentOwnerEffectRejected,
  CommerceEnrollmentOwnerEffectUnavailable,
} from '../../src/enrollment/orchestration/owner-transition-errors.ts';
import {
  CommerceEnrollmentOwnerEffectOutcomeSchema,
  CommerceEnrollmentOwnerTransitionSchema,
  commerceEnrollmentOwnerAttemptStoreForFreshService,
  commerceEnrollmentCoreIdentityOwnerEffectFor,
  commerceEnrollmentOwnerTransitionDriverFor,
} from '../../src/enrollment/orchestration/owner-transition-driver.ts';
import type {
  CommerceEnrollmentCoreIdentityOwnerEffectOptions,
  CommerceEnrollmentOwnerAttemptFreshServiceFactory,
  CommerceEnrollmentOwnerAttemptStore,
  CommerceEnrollmentOwnerEffect,
  CommerceEnrollmentOwnerTransition,
} from '../../src/enrollment/orchestration/owner-transition-driver.ts';
import type {
  ClaimEnrollmentTransitionInput,
  EnrollmentAttemptSnapshot,
  EnrollmentOwnerOperationSnapshot,
  ReadEnrollmentAttemptInput,
  ReadEnrollmentOwnerOperationInput,
  ReconcileEnrollmentRequest,
  ReconcileEnrollmentResolution,
  RecordEnrollmentOutcomeInput,
} from '../../shared/enrollment-contracts.ts';
import {
  EnrollmentActionInvocationIdSchema,
  EnrollmentAttemptIdSchema,
  EnrollmentEvidenceReferenceSchema,
  EnrollmentKeySchema,
  EnrollmentLeaseTokenSchema,
  EnrollmentModuleKeySchema,
  EnrollmentOwnerOperationIdSchema,
  EnrollmentPrincipalIdSchema,
  EnrollmentTenantIdSchema,
  EnrollmentTransitionKeySchema,
} from '../../shared/enrollment-contracts.ts';
import type {
  ActivatePrincipalBindingRequest,
  ExternalIdentityClientPort,
  ExternalIdentityMutationClientOptions,
  ReadPrincipalBindingRequest,
  ReservePrincipalBindingRequest,
} from '@app/shared-contracts/server/external-identity-client';
import {
  ActivatePrincipalBindingResultSchema,
  AuthBindingIdSchema,
  AuthenticationNamespaceIdSchema,
  ProviderSubjectIdSchema,
  ReadPrincipalBindingResultSchema,
  ReservePrincipalBindingResultSchema,
} from '@app/core-runtime/auth/external-identity-contracts';

const tenantId = Schema.decodeSync(EnrollmentTenantIdSchema)('10000000-0000-4000-8000-000000000001');
const attemptId = Schema.decodeSync(EnrollmentAttemptIdSchema)('20000000-0000-4000-8000-000000000001');
const ownerInvocationId = Schema.decodeSync(EnrollmentActionInvocationIdSchema)('30000000-0000-4000-8000-000000000001');
const actorPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)('40000000-0000-4000-8000-000000000001');
const operationId = Schema.decodeSync(EnrollmentOwnerOperationIdSchema)('50000000-0000-4000-8000-000000000001');
const leaseToken = Schema.decodeSync(EnrollmentLeaseTokenSchema)('60000000-0000-4000-8000-000000000001');
const reconciliationRef = Schema.decodeSync(EnrollmentEvidenceReferenceSchema)('70000000-0000-4000-8000-000000000001');
const ownerModuleKey = Schema.decodeSync(EnrollmentModuleKeySchema)('commerce.portal-auth');
const transitionKey = Schema.decodeSync(EnrollmentTransitionKeySchema)('provider.account.create');
const workerId = Schema.decodeSync(EnrollmentKeySchema)('worker-1');
const requestDigest = 'a'.repeat(64);
const compositionRevision = 'c'.repeat(64);
const laterCompositionRevision = 'd'.repeat(64);
const at = DateTime.makeUnsafe('2026-09-17T10:00:00.000Z');
/** What the database that issued the leases says now; the clock of the test stands elsewhere on purpose. */
const databaseNow = DateTime.makeUnsafe('2026-09-17T10:00:10.000Z');
const activeUntil = DateTime.makeUnsafe('2026-09-17T10:00:30.000Z');
const expiredAt = DateTime.makeUnsafe('2026-09-17T10:00:09.000Z');

const transition: CommerceEnrollmentOwnerTransition = Schema.decodeSync(CommerceEnrollmentOwnerTransitionSchema)({
  actorPrincipalId,
  compositionRevision,
  correlationId: 'owner-driver-unit',
  expectedRevision: 1,
  ownerInvocationId,
  ownerModuleKey,
  portalEnrollmentAttemptId: attemptId,
  requestDigest,
  tenantId,
  transitionKey,
});

const attempt = (overrides: Partial<EnrollmentAttemptSnapshot> = {}): EnrollmentAttemptSnapshot => ({
  compositionRevision,
  createdAt: at,
  createdByPrincipalId: actorPrincipalId,
  intentDigest: 'b'.repeat(64),
  intentKey: Schema.decodeSync(EnrollmentKeySchema)('portal-intent-1'),
  journey: 'RETAIL_SELF_ENROLLMENT',
  lease: {
    leaseExpiresAt: activeUntil,
    leaseToken,
    workerId,
  },
  portalEnrollmentAttemptId: attemptId,
  revision: 2,
  state: 'IN_PROGRESS',
  tenantId,
  updatedAt: at,
  ...overrides,
});

const operation = (overrides: Partial<EnrollmentOwnerOperationSnapshot> = {}): EnrollmentOwnerOperationSnapshot => ({
  actorPrincipalId,
  createdAt: at,
  lease: {
    leaseExpiresAt: activeUntil,
    leaseToken,
    workerId,
  },
  ownerInvocationId,
  ownerModuleKey,
  portalEnrollmentAttemptId: attemptId,
  portalEnrollmentOwnerOperationId: operationId,
  requestDigest,
  required: true,
  revision: 1,
  status: 'IN_PROGRESS',
  tenantId,
  transitionKey,
  updatedAt: at,
  ...overrides,
});

const claimResult = (overrides: Partial<AttemptClaimResult> = {}): AttemptClaimResult => ({
  attempt: attempt(),
  operation: operation(),
  outcome: 'CLAIMED',
  ...overrides,
});

const recordResult: AttemptRecordResult = {
  attempt: attempt({ revision: 3, state: 'COMPLETE' }),
  operation: operation({ revision: 2, status: 'SUCCEEDED' }),
  outcome: 'RECORDED',
};

const outcome = Schema.decodeSync(CommerceEnrollmentOwnerEffectOutcomeSchema)({
  outcomeCode: 'provider_account_created',
  resultReference: 'provider-result-1',
  status: 'SUCCEEDED',
});

const read = (_input: Parameters<CommerceEnrollmentAttemptService['read']>[0]) => Effect.succeed(attempt());

const readOwnerOperation = (_input: Parameters<CommerceEnrollmentAttemptService['readOwnerOperation']>[0]) =>
  Effect.succeed(operation());

const reconcileOutcome = (_input: ReconcileEnrollmentRequest, _resolution: ReconcileEnrollmentResolution) =>
  Effect.succeed(recordResult);

const recordOutcome = (_input: RecordEnrollmentOutcomeInput) => Effect.sync(() => recordResult);

const makeAttemptStore = (
  claim: AttemptClaimResult = claimResult(),
  overrides: Partial<CommerceEnrollmentOwnerAttemptStore> = {},
): CommerceEnrollmentOwnerAttemptStore => {
  const claimTransition = (_input: ClaimEnrollmentTransitionInput) => Effect.succeed(claim);
  return {
    claimTransition,
    databaseNow: () => Effect.succeed(databaseNow),
    read,
    readOwnerOperation,
    reconcileOutcome,
    recordOutcome,
    ...overrides,
  };
};

const successfulOwner = (
  onDispatch?: (input: CommerceEnrollmentOwnerTransition) => void,
): CommerceEnrollmentOwnerEffect => ({
  dispatch: (input) =>
    Effect.sync(() => {
      onDispatch?.(input);
      return outcome;
    }),
  reconcile: () => Effect.succeed({ actorPrincipalId, reconciliationRef, status: 'SUCCEEDED' as const }),
});

it.effect('rejects missing or malformed composition revisions before accessing the Attempt store', () =>
  Effect.gen(function* rejectsUnpinnedOwnerInput() {
    let storeCalls = 0;
    const missingRevision = { ...transition };
    expect(Reflect.deleteProperty(missingRevision, 'compositionRevision')).toBe(true);
    const driver = commerceEnrollmentOwnerTransitionDriverFor({
      attempt: makeAttemptStore(claimResult(), {
        claimTransition: () =>
          Effect.sync(() => {
            storeCalls += 1;
            return claimResult();
          }),
        read: () =>
          Effect.sync(() => {
            storeCalls += 1;
            return attempt();
          }),
      }),
      owner: successfulOwner(),
      workerId: () => workerId,
    });
    const inputs = [missingRevision, { ...transition, compositionRevision: 'invalid' }];
    for (const input of inputs) {
      expect(yield* Effect.flip(driver.execute(input))).toBeInstanceOf(CommerceEnrollmentAttemptRejected);
      expect(yield* Effect.flip(driver.reconcile(input))).toBeInstanceOf(CommerceEnrollmentAttemptRejected);
    }
    expect(storeCalls).toBe(0);
  }),
);

it.effect('rejects a mismatched original composition before dispatch, successful replay, or held-lease return', () =>
  Effect.gen(function* rejectsClaimFromAnotherRelease() {
    let dispatches = 0;
    const mismatchedAttempt = attempt({ compositionRevision: laterCompositionRevision });
    const claims = [
      claimResult({ attempt: mismatchedAttempt }),
      claimResult({ attempt: mismatchedAttempt, operation: operation({ status: 'SUCCEEDED' }) }),
      claimResult({ attempt: mismatchedAttempt, outcome: 'ALREADY_CLAIMED' }),
    ];
    const owner = successfulOwner(() => {
      dispatches += 1;
    });
    for (const claim of claims) {
      const driver = commerceEnrollmentOwnerTransitionDriverFor({
        attempt: makeAttemptStore(claim),
        owner,
        workerId: () => workerId,
      });
      expect(yield* Effect.flip(driver.execute(transition))).toBeInstanceOf(CommerceEnrollmentAttemptRejected);
    }
    expect(dispatches).toBe(0);
  }),
);

it.effect('rejects initial reconciliation revision mismatch before reading the owner operation', () =>
  Effect.gen(function* rejectsReconciliationFromAnotherRelease() {
    let operationReads = 0;
    let ownerReads = 0;
    const driver = commerceEnrollmentOwnerTransitionDriverFor({
      attempt: makeAttemptStore(claimResult(), {
        read: () =>
          Effect.succeed(
            attempt({ compositionRevision: laterCompositionRevision, revision: transition.expectedRevision }),
          ),
        readOwnerOperation: () =>
          Effect.sync(() => {
            operationReads += 1;
            return operation({ status: 'SUCCEEDED' });
          }),
      }),
      owner: {
        ...successfulOwner(),
        reconcile: () =>
          Effect.sync(() => {
            ownerReads += 1;
            return { actorPrincipalId, reconciliationRef, status: 'SUCCEEDED' as const };
          }),
      },
      workerId: () => workerId,
    });
    expect(yield* Effect.flip(driver.reconcile(transition))).toBeInstanceOf(CommerceEnrollmentAttemptRejected);
    expect(operationReads).toBe(0);
    expect(ownerReads).toBe(0);
  }),
);

it.effect('rechecks the original revision after an expired lease is fenced before owner reads or replay', () =>
  Effect.gen(function* rejectsChangedRevisionAfterFence() {
    const refreshedStatuses: readonly EnrollmentOwnerOperationSnapshot['status'][] = ['INDETERMINATE', 'SUCCEEDED'];
    for (const status of refreshedStatuses) {
      let attemptReads = 0;
      let operationReads = 0;
      let fences = 0;
      let ownerReads = 0;
      const store = makeAttemptStore(claimResult(), {
        claimTransition: () =>
          Effect.sync(() => {
            fences += 1;
            return claimResult();
          }),
        read: () =>
          Effect.sync(() => {
            attemptReads += 1;
            return attempt(
              attemptReads === 1
                ? { revision: transition.expectedRevision }
                : { compositionRevision: laterCompositionRevision, revision: transition.expectedRevision + 1 },
            );
          }),
        readOwnerOperation: () =>
          Effect.sync(() => {
            operationReads += 1;
            return operation(
              operationReads === 1 ? { lease: { leaseExpiresAt: expiredAt, leaseToken, workerId } } : { status },
            );
          }),
      });
      const driver = commerceEnrollmentOwnerTransitionDriverFor({
        attempt: store,
        owner: {
          ...successfulOwner(),
          reconcile: () =>
            Effect.sync(() => {
              ownerReads += 1;
              return { actorPrincipalId, reconciliationRef, status: 'SUCCEEDED' as const };
            }),
        },
        workerId: () => workerId,
      });
      expect(yield* Effect.flip(driver.reconcile(transition))).toBeInstanceOf(CommerceEnrollmentAttemptRejected);
      expect(fences).toBe(1);
      expect(attemptReads).toBe(2);
      expect(ownerReads).toBe(0);
    }
  }),
);

it.effect('dispatches only from a claimed immutable active lease and records the owner result', () =>
  Effect.gen(function* dispatchesAfterClaim() {
    let dispatches = 0;
    let recorded: RecordEnrollmentOutcomeInput | undefined;
    const store = makeAttemptStore(claimResult(), {
      recordOutcome: (input) =>
        Effect.sync(() => {
          recorded = input;
          return recordResult;
        }),
    });
    const driver = commerceEnrollmentOwnerTransitionDriverFor({
      attempt: store,
      owner: successfulOwner((input) => {
        dispatches += 1;
        expect(input.compositionRevision).toBe(compositionRevision);
      }),
      workerId: () => workerId,
    });
    const result = yield* driver.execute(transition);
    expect(result.outcome).toBe('RECORDED');
    expect(dispatches).toBe(1);
    expect(recorded?.status).toBe('SUCCEEDED');
    expect(recorded?.leaseToken).toBe(leaseToken);
  }),
);

it.effect('rejects every terminal Attempt before reading its owner operation', () =>
  Effect.gen(function* rejectsTerminalReconciliation() {
    for (const state of ['COMPLETE', 'TERMINATED', 'FAILED'] as const) {
      let operationReads = 0;
      const driver = commerceEnrollmentOwnerTransitionDriverFor({
        attempt: makeAttemptStore(claimResult(), {
          read: () => Effect.succeed(attempt({ revision: transition.expectedRevision, state })),
          readOwnerOperation: () =>
            Effect.sync(() => {
              operationReads += 1;
              return operation({ status: 'INDETERMINATE' });
            }),
        }),
        owner: {
          dispatch: () => Effect.die('A terminal Attempt cannot dispatch'),
          reconcile: () => Effect.die('A terminal Attempt cannot read the owner'),
        },
      });
      const error = yield* Effect.flip(driver.reconcile(transition));
      expect(error).toBeInstanceOf(CommerceEnrollmentAttemptRejected);
      expect(error.code).toBe('attempt_terminal');
      expect(operationReads).toBe(0);
    }
  }),
);

it.effect('recovers a committed claim and lost owner answer without dispatching twice', () =>
  Effect.gen(function* recoversLostOwnerAnswer() {
    const { lease: _attemptLease, ...unleasedAttempt } = attempt();
    const { lease: _operationLease, ...unleasedOperation } = operation();
    let snapshot = attempt({ revision: transition.expectedRevision });
    let journal = operation();
    let dispatches = 0;
    let fences = 0;
    let ownerReads = 0;
    let reconciliations = 0;
    const store = makeAttemptStore(claimResult(), {
      claimTransition: () =>
        Effect.sync(() => {
          if (journal.status === 'IN_PROGRESS' && dispatches > 0) {
            fences += 1;
            snapshot = { ...unleasedAttempt, revision: snapshot.revision + 1, state: 'RECONCILIATION_REQUIRED' };
            journal = { ...unleasedOperation, revision: 2, status: 'INDETERMINATE' };
            return { attempt: snapshot, operation: journal, outcome: 'INDETERMINATE' as const };
          }
          snapshot = attempt();
          return { attempt: snapshot, operation: journal, outcome: 'CLAIMED' as const };
        }),
      read: () => Effect.sync(() => snapshot),
      readOwnerOperation: () => Effect.sync(() => journal),
      reconcileOutcome: (input, resolution) =>
        Effect.sync(() => {
          reconciliations += 1;
          expect(input.expectedRevision).toBe(snapshot.revision);
          expect(input.ownerInvocationId).toBe(ownerInvocationId);
          expect(resolution.status).toBe('SUCCEEDED');
          snapshot = { ...unleasedAttempt, revision: snapshot.revision + 1 };
          journal = { ...unleasedOperation, revision: journal.revision + 1, status: 'SUCCEEDED' };
          return { attempt: snapshot, operation: journal, outcome: 'RECORDED' as const };
        }),
      recordOutcome: () =>
        Effect.fail(
          new CommerceEnrollmentAttemptIndeterminate({
            attemptId,
            code: 'attempt_indeterminate',
            reason: 'The owner committed but its response recording was lost',
            retryable: true,
          }),
        ),
    });
    const driver = commerceEnrollmentOwnerTransitionDriverFor({
      attempt: store,
      owner: {
        dispatch: () =>
          Effect.sync(() => {
            dispatches += 1;
            return outcome;
          }),
        reconcile: (input) =>
          Effect.sync(() => {
            ownerReads += 1;
            expect(input.ownerInvocationId).toBe(ownerInvocationId);
            expect(input.observedRevision).toBe(snapshot.revision);
            return { actorPrincipalId, reconciliationRef, status: 'SUCCEEDED' as const };
          }),
      },
      workerId: () => workerId,
    });
    expect(yield* Effect.flip(driver.execute(transition))).toBeInstanceOf(CommerceEnrollmentAttemptIndeterminate);
    const recovery = { ...transition, expectedRevision: snapshot.revision };
    expect(yield* Effect.flip(driver.reconcile(recovery))).toBeInstanceOf(CommerceEnrollmentAttemptUnavailable);
    expect(fences).toBe(0);
    expect(ownerReads).toBe(0);
    journal = operation({ lease: { leaseExpiresAt: expiredAt, leaseToken, workerId } });
    expect((yield* driver.reconcile(recovery)).outcome).toBe('RECORDED');
    expect((yield* driver.reconcile({ ...transition, expectedRevision: snapshot.revision })).outcome).toBe('REPLAYED');
    expect(dispatches).toBe(1);
    expect(fences).toBe(1);
    expect(ownerReads).toBe(1);
    expect(reconciliations).toBe(1);
  }),
);

it.effect('request interruption preserves an uncertain claim until exact owner reconciliation without redispatch', () =>
  Effect.gen(function* interruptedOwnerAnswer() {
    const { lease: _attemptLease, ...unleasedAttempt } = attempt();
    const { lease: _operationLease, ...unleasedOperation } = operation();
    const dispatched = yield* Deferred.make<null>();
    let snapshot = attempt({ revision: transition.expectedRevision });
    let journal = operation();
    let dispatches = 0;
    let records = 0;
    let ownerReads = 0;
    let serviceLive = false;
    const store = makeAttemptStore(claimResult(), {
      claimTransition: () =>
        Effect.sync(() => {
          if (dispatches > 0) {
            snapshot = { ...unleasedAttempt, revision: snapshot.revision + 1, state: 'RECONCILIATION_REQUIRED' };
            journal = { ...unleasedOperation, revision: 2, status: 'INDETERMINATE' };
            return { attempt: snapshot, operation: journal, outcome: 'INDETERMINATE' as const };
          }
          snapshot = attempt();
          return { attempt: snapshot, operation: journal, outcome: 'CLAIMED' as const };
        }),
      read: () => Effect.sync(() => snapshot),
      readOwnerOperation: () => Effect.sync(() => journal),
      reconcileOutcome: (input, resolution) =>
        Effect.sync(() => {
          expect(input.ownerInvocationId).toBe(ownerInvocationId);
          expect(resolution.status).toBe('SUCCEEDED');
          journal = { ...unleasedOperation, revision: journal.revision + 1, status: 'SUCCEEDED' };
          snapshot = { ...unleasedAttempt, revision: snapshot.revision + 1 };
          return { attempt: snapshot, operation: journal, outcome: 'RECORDED' as const };
        }),
      recordOutcome: () =>
        Effect.sync(() => {
          records += 1;
          return recordResult;
        }),
    });
    const driver = commerceEnrollmentOwnerTransitionDriverFor({
      attempt: store,
      owner: {
        dispatch: () =>
          Effect.sync(() => {
            expect(serviceLive).toBe(true);
            dispatches += 1;
          }).pipe(Effect.andThen(Deferred.succeed(dispatched, null)), Effect.andThen(Effect.never)),
        reconcile: (input) =>
          Effect.sync(() => {
            ownerReads += 1;
            expect(input.ownerInvocationId).toBe(ownerInvocationId);
            return { actorPrincipalId, reconciliationRef, status: 'SUCCEEDED' as const };
          }),
      },
      workerId: () => workerId,
    });
    const request = Effect.scoped(
      Effect.acquireRelease(
        Effect.sync(() => {
          serviceLive = true;
        }),
        () =>
          Effect.sync(() => {
            serviceLive = false;
          }),
      ).pipe(Effect.andThen(driver.execute(transition))),
    );
    const fiber = yield* Effect.forkScoped(request);
    yield* Deferred.await(dispatched);
    yield* Fiber.interrupt(fiber);
    expect(serviceLive).toBe(false);
    expect(journal.status).toBe('IN_PROGRESS');
    expect(records).toBe(0);
    expect(dispatches).toBe(1);
    const recovery = { ...transition, expectedRevision: snapshot.revision };
    expect(yield* Effect.flip(driver.reconcile(recovery))).toBeInstanceOf(CommerceEnrollmentAttemptUnavailable);
    expect(ownerReads).toBe(0);
    journal = operation({ lease: { leaseExpiresAt: expiredAt, leaseToken, workerId } });
    expect((yield* driver.reconcile(recovery)).outcome).toBe('RECORDED');
    expect(dispatches).toBe(1);
    expect(ownerReads).toBe(1);
  }),
);

it.effect('does not dispatch when the durable claim commits but its acknowledgement is lost', () =>
  Effect.gen(function* preservesUnacknowledgedClaim() {
    let claims = 0;
    const driver = commerceEnrollmentOwnerTransitionDriverFor({
      attempt: makeAttemptStore(claimResult(), {
        claimTransition: () =>
          Effect.sync(() => {
            claims += 1;
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new CommerceEnrollmentAttemptIndeterminate({
                  attemptId,
                  code: 'attempt_indeterminate',
                  reason: 'The durable claim response was lost',
                  retryable: true,
                }),
              ),
            ),
          ),
      }),
      owner: {
        dispatch: () => Effect.die('An unacknowledged claim must not dispatch'),
        reconcile: () => Effect.die('An unacknowledged claim requires a fresh recovery pass'),
      },
    });
    expect(yield* Effect.flip(driver.execute(transition))).toBeInstanceOf(CommerceEnrollmentAttemptIndeterminate);
    expect(claims).toBe(1);
  }),
);

it.effect('builds a fresh Attempt service for every persisted owner phase', () =>
  Effect.gen(function* usesFreshServicePerPhase() {
    const reconciliationResolution: ReconcileEnrollmentResolution = {
      actorPrincipalId,
      reconciliationRef,
      status: 'SUCCEEDED',
    };
    const claimInput: ClaimEnrollmentTransitionInput = {
      actorPrincipalId,
      expectedRevision: transition.expectedRevision,
      leaseDurationMs: 30_000,
      ownerInvocationId,
      ownerModuleKey,
      portalEnrollmentAttemptId: attemptId,
      requestDigest,
      required: true,
      tenantId,
      transitionKey,
      workerId,
    };
    const readInput: ReadEnrollmentAttemptInput = {
      portalEnrollmentAttemptId: attemptId,
      tenantId,
    };
    const readOperationInput: ReadEnrollmentOwnerOperationInput = {
      ownerModuleKey,
      portalEnrollmentAttemptId: attemptId,
      tenantId,
      transitionKey,
    };
    const recordInput: RecordEnrollmentOutcomeInput = {
      actorPrincipalId,
      expectedRevision: 2,
      leaseToken,
      ownerInvocationId,
      ownerModuleKey,
      portalEnrollmentAttemptId: attemptId,
      status: 'SUCCEEDED',
      tenantId,
      transitionKey,
      workerId,
    };
    const reconcileInput: ReconcileEnrollmentRequest = {
      expectedRevision: 1,
      ownerInvocationId,
      ownerModuleKey,
      portalEnrollmentAttemptId: attemptId,
      tenantId,
      transitionKey,
    };
    let builds = 0;
    const service: CommerceEnrollmentAttemptService = {
      claimTransition: () => Effect.succeed(claimResult()),
      databaseNow: () => Effect.succeed(databaseNow),
      read: () => Effect.succeed(attempt()),
      readOwnerOperation: () => Effect.succeed(operation()),
      reconcileOutcome: () => Effect.succeed(recordResult),
      recordOutcome: () => Effect.succeed(recordResult),
      start: () => Effect.die('unused start'),
      terminate: () => Effect.die('unused terminate'),
    };
    const factory: CommerceEnrollmentOwnerAttemptFreshServiceFactory = {
      make: (resolution) =>
        Effect.sync(() => {
          builds += 1;
          if (resolution !== undefined) {
            expect(resolution).toBe(reconciliationResolution);
          }
          return service;
        }),
    };
    const store = commerceEnrollmentOwnerAttemptStoreForFreshService(factory);
    yield* store.claimTransition(claimInput);
    yield* store.read(readInput);
    yield* store.readOwnerOperation(readOperationInput);
    yield* store.recordOutcome(recordInput);
    yield* store.reconcileOutcome(reconcileInput, reconciliationResolution);
    expect(yield* store.databaseNow()).toBe(databaseNow);
    expect(builds).toBe(6);
  }),
);

it.effect('refuses dispatch when claim identity or lease is missing, expired, or worker-mismatched', () =>
  Effect.gen(function* gatesExternalEffect() {
    let dispatches = 0;
    const { lease: _operationLease, ...operationWithoutLease } = operation();
    const { lease: _attemptLease, ...attemptWithoutLease } = attempt();
    const cases: readonly AttemptClaimResult[] = [
      claimResult({ operation: operationWithoutLease }),
      claimResult({
        attempt: { ...attemptWithoutLease, lease: { leaseExpiresAt: expiredAt, leaseToken, workerId } },
        operation: operation({ lease: { leaseExpiresAt: expiredAt, leaseToken, workerId } }),
      }),
      claimResult({
        operation: operation({
          lease: {
            leaseExpiresAt: activeUntil,
            leaseToken,
            workerId: yield* Schema.decodeEffect(EnrollmentKeySchema)('other-worker'),
          },
        }),
      }),
    ];
    const owner: CommerceEnrollmentOwnerEffect = {
      dispatch: () =>
        Effect.sync(() => {
          dispatches += 1;
          return outcome;
        }),
      reconcile: () => Effect.succeed({ actorPrincipalId, reconciliationRef, status: 'SUCCEEDED' as const }),
    };
    for (const claim of cases) {
      const driver = commerceEnrollmentOwnerTransitionDriverFor({
        attempt: makeAttemptStore(claim),
        owner,
        workerId: () => workerId,
      });
      const error = yield* Effect.flip(driver.execute(transition));
      expect(error).toBeInstanceOf(CommerceEnrollmentAttemptIndeterminate);
    }
    expect(dispatches).toBe(0);
  }),
);

it.effect('does not record an unavailable or indeterminate owner effect', () =>
  Effect.gen(function* preservesUnknownProviderOutcome() {
    let records = 0;
    const owner: CommerceEnrollmentOwnerEffect = {
      dispatch: () =>
        Effect.fail(
          new CommerceEnrollmentOwnerEffectUnavailable({
            code: 'provider_unavailable',
            reason: 'provider timed out',
          }),
        ),
      reconcile: () =>
        Effect.fail(
          new CommerceEnrollmentOwnerEffectIndeterminate({
            code: 'provider_unknown',
            reason: 'provider outcome is unknown',
          }),
        ),
    };
    const driver = commerceEnrollmentOwnerTransitionDriverFor({
      attempt: makeAttemptStore(claimResult(), {
        recordOutcome: () =>
          Effect.sync(() => {
            records += 1;
            return recordResult;
          }),
      }),
      owner,
      workerId: () => workerId,
    });
    const error = yield* Effect.flip(driver.execute(transition));
    expect(error).toBeInstanceOf(CommerceEnrollmentAttemptIndeterminate);
    expect(records).toBe(0);
  }),
);

it.effect('turns a typed owner rejection into one durable FAILED outcome', () =>
  Effect.gen(function* recordsOwnerRejection() {
    let recordStatus: RecordEnrollmentOutcomeInput['status'] | undefined;
    const owner: CommerceEnrollmentOwnerEffect = {
      dispatch: () =>
        Effect.fail(
          new CommerceEnrollmentOwnerEffectRejected({
            code: 'provider_account_rejected',
            reason: 'duplicate provider account',
          }),
        ),
      reconcile: () => Effect.succeed({ actorPrincipalId, reconciliationRef, status: 'SUCCEEDED' as const }),
    };
    const driver = commerceEnrollmentOwnerTransitionDriverFor({
      attempt: makeAttemptStore(claimResult(), {
        recordOutcome: (input) =>
          Effect.sync(() => {
            recordStatus = input.status;
            return recordResult;
          }),
      }),
      owner,
      workerId: () => workerId,
    });
    const result = yield* driver.execute(transition);
    expect(result.outcome).toBe('RECORDED');
    expect(recordStatus).toBe('FAILED');
  }),
);

it.effect('reconciles a FAILED operation the owner left pending, not a terminal rejection', () =>
  Effect.gen(function* reconcilesPendingOwnerDecision() {
    let reconciliations = 0;
    let recordedResolution: ReconcileEnrollmentResolution | undefined;
    const pendingOperation = operation({
      failureCode: yield* Schema.decodeEffect(EnrollmentKeySchema)(OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE),
      status: 'FAILED',
    });
    const store = makeAttemptStore(claimResult(), {
      read: () => Effect.succeed(attempt({ revision: transition.expectedRevision })),
      readOwnerOperation: () => Effect.succeed(pendingOperation),
      reconcileOutcome: (_input, resolution) =>
        Effect.sync(() => {
          recordedResolution = resolution;
          return recordResult;
        }),
    });
    const driver = commerceEnrollmentOwnerTransitionDriverFor({
      attempt: store,
      owner: {
        dispatch: () => Effect.die('unused dispatch'),
        reconcile: (input) =>
          Effect.sync(() => {
            reconciliations += 1;
            expect(input.compositionRevision).toBe(compositionRevision);
            return { actorPrincipalId, reconciliationRef, status: 'SUCCEEDED' as const };
          }),
      },
      workerId: () => workerId,
    });
    const result = yield* driver.reconcile(transition);
    expect(result.outcome).toBe('RECORDED');
    expect(reconciliations).toBe(1);
    expect(recordedResolution?.status).toBe('SUCCEEDED');
  }),
);

it.effect('leaves a FAILED operation the owner left pending untouched when it is still pending', () =>
  Effect.gen(function* reconcileNoEffectOnRepeatPending() {
    let reconcileOutcomeCalls = 0;
    const pendingFailureCode = yield* Schema.decodeEffect(EnrollmentKeySchema)(
      OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE,
    );
    const pendingOperation = operation({
      failureCode: pendingFailureCode,
      status: 'FAILED',
    });
    const store = makeAttemptStore(claimResult(), {
      read: () => Effect.succeed(attempt({ revision: transition.expectedRevision })),
      readOwnerOperation: () => Effect.succeed(pendingOperation),
      reconcileOutcome: () =>
        Effect.sync(() => {
          reconcileOutcomeCalls += 1;
          return recordResult;
        }),
    });
    const driver = commerceEnrollmentOwnerTransitionDriverFor({
      attempt: store,
      owner: {
        dispatch: () => Effect.die('unused dispatch'),
        reconcile: () =>
          Effect.succeed({
            actorPrincipalId,
            failureCode: pendingFailureCode,
            reconciliationRef,
            status: 'FAILED' as const,
          }),
      },
      workerId: () => workerId,
    });
    const result = yield* driver.reconcile(transition);
    expect(result.outcome).toBe('NO_EFFECT');
    expect(reconcileOutcomeCalls).toBe(0);
  }),
);

it.effect('does not classify a current Core binding without exact owner evidence', () =>
  Effect.gen(function* rejectsUnprovenCoreRead() {
    const authBindingId = yield* Schema.decodeEffect(AuthBindingIdSchema)('80000000-0000-4000-8000-000000000001');
    const found = yield* Schema.decodeEffect(ReadPrincipalBindingResultSchema)({
      authBindingId,
      authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
      bindingRevision: 2,
      bindingStatus: 'active',
      originalInvocationId: null,
      outcome: 'FOUND',
      principalId: '90000000-0000-4000-8000-000000000001',
      principalStatus: 'active',
      tenantStatus: 'active',
    });
    const client = {
      activatePrincipalBinding: () => Effect.die('unused'),
      changePrincipalBindingStatus: () => Effect.die('unused'),
      issueExternalGatewayContext: () => Effect.die('unused'),
      readPrincipalBinding: (_payload: ReadPrincipalBindingRequest) => Effect.succeed(found),
      reservePrincipalBinding: () => Effect.die('unused'),
      resolveExternalSubject: () => Effect.die('unused'),
    };
    const options: CommerceEnrollmentCoreIdentityOwnerEffectOptions = {
      client,
      clientOptions: () =>
        Effect.succeed({
          apiKey: Redacted.make('test'),
          baseUrl: 'https://core.invalid',
          requestCorrelation: 'core-driver-unit',
        }),
      makeDispatchRequest: () => {
        throw new Error('The reconcile-only test must not dispatch');
      },
      makeReconciliationRequest: () => ({ authBindingId, lookup: 'binding' }),
    };
    const effect = commerceEnrollmentCoreIdentityOwnerEffectFor(options).reconcile({
      ...transition,
      observedRevision: 2,
      ownerOperationRevision: 1,
    });
    const error = yield* effect.pipe(Effect.flip);
    expect(error).toBeInstanceOf(CommerceEnrollmentOwnerEffectUnavailable);
  }),
);

it.effect('requires original invocation provenance before invoking Core read interpretation', () =>
  Effect.gen(function* acceptsExactCoreRead() {
    let interpretations = 0;
    const authBindingId = yield* Schema.decodeEffect(AuthBindingIdSchema)('80000000-0000-4000-8000-000000000001');
    const found = yield* Schema.decodeEffect(ReadPrincipalBindingResultSchema)({
      authBindingId,
      authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
      bindingRevision: 2,
      bindingStatus: 'active',
      originalInvocationId: ownerInvocationId,
      outcome: 'FOUND',
      principalId: '90000000-0000-4000-8000-000000000001',
      principalStatus: 'active',
      tenantStatus: 'active',
    });
    const client = {
      activatePrincipalBinding: () => Effect.die('unused'),
      changePrincipalBindingStatus: () => Effect.die('unused'),
      issueExternalGatewayContext: () => Effect.die('unused'),
      readPrincipalBinding: () => Effect.succeed(found),
      reservePrincipalBinding: () => Effect.die('unused'),
      resolveExternalSubject: () => Effect.die('unused'),
    };
    const options: CommerceEnrollmentCoreIdentityOwnerEffectOptions = {
      client,
      clientOptions: () =>
        Effect.succeed({
          apiKey: Redacted.make('test'),
          baseUrl: 'https://core.invalid',
          requestCorrelation: 'core-driver-unit',
        }),
      interpretReadResult: (input, result) =>
        Effect.sync(() => {
          interpretations += 1;
          expect(input.requestDigest).toBe(requestDigest);
          expect(result.originalInvocationId).toStrictEqual(Option.some(ownerInvocationId));
          return { actorPrincipalId, reconciliationRef, status: 'SUCCEEDED' as const };
        }),
      makeDispatchRequest: () => {
        throw new Error('The reconcile-only test must not dispatch');
      },
      makeReconciliationRequest: () => ({ authBindingId, lookup: 'binding' }),
    };
    const resolution = yield* commerceEnrollmentCoreIdentityOwnerEffectFor(options).reconcile({
      ...transition,
      observedRevision: 2,
      ownerOperationRevision: 1,
    });
    expect(resolution.status).toBe('SUCCEEDED');
    expect(interpretations).toBe(1);
  }),
);

it.effect('rejects a Core reservation that returns a non-current existing binding', () =>
  Effect.gen(function* rejectsNonCurrentCoreBinding() {
    const authBindingId = yield* Schema.decodeEffect(AuthBindingIdSchema)('80000000-0000-4000-8000-000000000002');
    const existing = yield* Schema.decodeEffect(ReservePrincipalBindingResultSchema)({
      authBindingId,
      bindingRevision: 4,
      bindingStatus: 'revoked',
      outcome: 'EXISTING',
      principalId: '90000000-0000-4000-8000-000000000002',
    });
    const client = {
      activatePrincipalBinding: () => Effect.die('unused'),
      changePrincipalBindingStatus: () => Effect.die('unused'),
      issueExternalGatewayContext: () => Effect.die('unused'),
      readPrincipalBinding: () => Effect.die('unused'),
      reservePrincipalBinding: () => Effect.succeed(existing),
      resolveExternalSubject: () => Effect.die('unused'),
    };
    const options: CommerceEnrollmentCoreIdentityOwnerEffectOptions = {
      client,
      clientOptions: () =>
        Effect.succeed({
          apiKey: Redacted.make('test'),
          baseUrl: 'https://core.invalid',
          requestCorrelation: 'core-driver-unit',
        }),
      makeDispatchRequest: () => ({
        operation: 'reserve',
        payload: {
          authenticationRef: 'commerce-enrollment-not-current',
          compositionRevision,
          reservation: {
            authenticationNamespaceId: Schema.decodeSync(AuthenticationNamespaceIdSchema)(
              'ontos.commerce.portal.better-auth.v1',
            ),
            providerSubjectId: Schema.decodeSync(ProviderSubjectIdSchema)('provider-subject-not-current'),
            subjectType: 'user',
          },
        },
      }),
      makeReconciliationRequest: () => {
        throw new Error('The dispatch-only test must not reconcile');
      },
    };
    const error = yield* commerceEnrollmentCoreIdentityOwnerEffectFor(options).dispatch(transition).pipe(Effect.flip);
    expect(error).toBeInstanceOf(CommerceEnrollmentOwnerEffectRejected);
    expect(Schema.is(CommerceEnrollmentOwnerEffectRejected)(error) ? error.code : undefined).toBe(
      'core_binding_not_current',
    );
  }),
);

it.effect('binds Core reserve and activate payloads to the original revision and invocation', () =>
  Effect.gen(function* forwardsOriginalCoreMutationIdentity() {
    const authBindingId = yield* Schema.decodeEffect(AuthBindingIdSchema)('80000000-0000-4000-8000-000000000003');
    const reserved = yield* Schema.decodeEffect(ReservePrincipalBindingResultSchema)({
      authBindingId,
      bindingRevision: 1,
      bindingStatus: 'pending',
      outcome: 'RESERVED',
      principalId: '90000000-0000-4000-8000-000000000003',
    });
    const activated = yield* Schema.decodeEffect(ActivatePrincipalBindingResultSchema)({
      authBindingId,
      bindingRevision: 2,
      bindingStatus: 'active',
      outcome: 'ACTIVATED',
      principalId: '90000000-0000-4000-8000-000000000003',
    });
    const payloads: (ActivatePrincipalBindingRequest | ReservePrincipalBindingRequest)[] = [];
    const mutationOptions: ExternalIdentityMutationClientOptions[] = [];
    const client: ExternalIdentityClientPort = {
      activatePrincipalBinding: (payload, options) =>
        Effect.sync(() => {
          payloads.push(payload);
          mutationOptions.push(options);
          return activated;
        }),
      changePrincipalBindingStatus: () => Effect.die('unused'),
      issueExternalGatewayContext: () => Effect.die('unused'),
      readPrincipalBinding: () => Effect.die('unused'),
      reservePrincipalBinding: (payload, options) =>
        Effect.sync(() => {
          payloads.push(payload);
          mutationOptions.push(options);
          return reserved;
        }),
      resolveExternalSubject: () => Effect.die('unused'),
    };
    const operations: readonly ('reserve' | 'activate')[] = ['reserve', 'activate'];
    for (const operationKind of operations) {
      const options: CommerceEnrollmentCoreIdentityOwnerEffectOptions = {
        client,
        clientOptions: () =>
          Effect.succeed({
            apiKey: Redacted.make('test'),
            baseUrl: 'https://core.invalid',
            requestCorrelation: 'core-driver-unit',
          }),
        makeDispatchRequest: () =>
          operationKind === 'reserve'
            ? {
                operation: 'reserve',
                payload: {
                  authenticationRef: 'original-reservation',
                  compositionRevision: laterCompositionRevision,
                  reservation: {
                    authenticationNamespaceId: Schema.decodeSync(AuthenticationNamespaceIdSchema)(
                      'ontos.commerce.portal.better-auth.v1',
                    ),
                    providerSubjectId: Schema.decodeSync(ProviderSubjectIdSchema)('original-provider-subject'),
                    subjectType: 'user',
                  },
                },
              }
            : {
                operation: 'activate',
                payload: {
                  activation: { authBindingId, expectedRevision: 1 },
                  authenticationRef: 'original-activation',
                  compositionRevision: laterCompositionRevision,
                },
              },
        makeReconciliationRequest: () => {
          throw new Error('The dispatch-only test must not reconcile');
        },
      };
      const result = yield* commerceEnrollmentCoreIdentityOwnerEffectFor(options).dispatch(transition);
      expect(result.status).toBe('SUCCEEDED');
    }
    expect(payloads).toHaveLength(2);
    expect(payloads.map((payload) => payload.compositionRevision)).toStrictEqual([
      compositionRevision,
      compositionRevision,
    ]);
    expect(mutationOptions.map((options) => options.idempotencyKey)).toStrictEqual([
      ownerInvocationId,
      ownerInvocationId,
    ]);
  }),
);

it.effect.each([-300_000, 300_000])(
  'dispatches a fresh claim and leaves a live lease alone with the application clock %i ms off the database',
  (offset) =>
    Effect.gen(function* databaseDecidesLeases() {
      yield* TestClock.setTime(DateTime.toEpochMillis(databaseNow) + offset);
      let dispatches = 0;
      const owner = successfulOwner(() => {
        dispatches += 1;
      });
      const driverOver = (store: CommerceEnrollmentOwnerAttemptStore) =>
        commerceEnrollmentOwnerTransitionDriverFor({ attempt: store, owner, workerId: () => workerId });
      expect((yield* driverOver(makeAttemptStore()).execute(transition)).outcome).toBe('RECORDED');
      expect(dispatches).toBe(1);

      const lapsed = { leaseExpiresAt: expiredAt, leaseToken, workerId };
      const lapsedClaim = claimResult({ attempt: attempt({ lease: lapsed }), operation: operation({ lease: lapsed }) });
      yield* Effect.flip(driverOver(makeAttemptStore(lapsedClaim)).execute(transition));
      expect(dispatches).toBe(1);

      const live = driverOver(
        makeAttemptStore(claimResult(), {
          claimTransition: () => Effect.die('A live lease must not be fenced'),
          read: () => Effect.succeed(attempt({ revision: transition.expectedRevision })),
        }),
      );
      expect(yield* Effect.flip(live.reconcile(transition))).toBeInstanceOf(CommerceEnrollmentAttemptUnavailable);
    }),
);
