import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CommercePortalAuthEnrollmentStartInputSchema } from '../../api/portal-auth/enrollment/contracts.ts';
import {
  commercePortalAuthEnrollmentAccountCreationOutcome,
  commercePortalAuthEnrollmentOwesTransitionOutcome,
  commercePortalAuthEnrollmentReadableBy,
  commercePortalAuthEnrollmentResumeOnRead,
  enrollmentStartScopeMatches,
  enrollmentSubjectOwnsAttempt,
  readRetailEnrollmentReplay,
} from '../../api/portal-auth/enrollment/http.ts';
import { commercePortalAuthEnrollmentAccountCreationClaim } from '../../api/portal-auth/enrollment/intent.ts';
import type { CommercePortalAuthEnrollmentTransitionClaim } from '../../api/portal-auth/enrollment/intent.ts';
import type { CommercePortalAccountCreateResult } from '../../api/portal-auth/provider/account-create.ts';
import {
  CommercePortalAccountSubjectSchema,
  EnrollmentActionInvocationIdSchema,
  EnrollmentAttemptIdSchema,
  EnrollmentEvidenceReferenceSchema,
  EnrollmentKeySchema,
  EnrollmentLeaseTokenSchema,
  EnrollmentLegalEntityIdSchema,
  EnrollmentOwnerOperationIdSchema,
  EnrollmentPrincipalIdSchema,
  EnrollmentTenantIdSchema,
} from '../../shared/enrollment-contracts.ts';
import type {
  EnrollmentAttemptSnapshot,
  EnrollmentOwnerOperationSnapshot,
  ReadEnrollmentAttemptInput,
} from '../../shared/enrollment-contracts.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { retailEnrollmentRestartIntent } from '../../src/enrollment/journeys/retail-enrollment-restart.ts';
import type { CommerceEnrollmentContinuationOptions } from '../../src/enrollment/continuation/enrollment-continuation.ts';

/**
 * What the enrollment start route owes the Attempt journal once its one provider effect has run,
 * and who may read an Attempt back.
 *
 * The provider call is the only step of an enrollment that cannot be replayed, so the outcome that
 * records it must be bound to the exact claim PostgreSQL committed — its lease, its worker and its
 * Actor — and must carry the created subject, which is the only handle a later reconciliation has
 * on the account. These scenarios pin that binding, the guard that keeps a replayed start from
 * dispatching a second account, and the Principal scoping of the read.
 */

const tenantId = Schema.decodeSync(EnrollmentTenantIdSchema)('11000000-0000-4000-8000-000000000001');
const attemptId = Schema.decodeSync(EnrollmentAttemptIdSchema)('22000000-0000-4000-8000-000000000001');
const operationId = Schema.decodeSync(EnrollmentOwnerOperationIdSchema)('33000000-0000-4000-8000-000000000001');
const actorPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)('44000000-0000-4000-8000-000000000001');
const otherPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)('44000000-0000-4000-8000-000000000002');
const leaseToken = Schema.decodeSync(EnrollmentLeaseTokenSchema)('55000000-0000-4000-8000-000000000001');
const evidenceRef = Schema.decodeSync(EnrollmentEvidenceReferenceSchema)('66000000-0000-4000-8000-000000000001');
const otherInvocationId = Schema.decodeSync(EnrollmentActionInvocationIdSchema)('77000000-0000-4000-8000-000000000001');
const workerId = Schema.decodeSync(EnrollmentKeySchema)('commerce.portal-auth.enrollment-start');
const at = DateTime.makeUnsafe('2026-09-17T10:00:00.000Z');
const leaseExpiresAt = DateTime.makeUnsafe('2099-09-17T10:00:00.000Z');
const PROVIDER_SUBJECT_ID = 'portal-user-start-route';

const startInput = Schema.decodeUnknownSync(CommercePortalAuthEnrollmentStartInputSchema)({
  displayName: 'Enrollment start account transition',
  email: 'first.person@example.test',
  journey: 'RETAIL_SELF_ENROLLMENT',
  // The credential is `Redacted` from the transport boundary inward; nothing below ever sees it.
  password: Redacted.make('P'.repeat(24)),
  sellingLegalEntityId: '88000000-0000-4000-8000-000000000001',
});

/** The very claim the route mints for the one owner transition a start dispatches. */
const claimFor = () => commercePortalAuthEnrollmentAccountCreationClaim(startInput, attemptId);

const attempt = (overrides: Partial<EnrollmentAttemptSnapshot> = {}): EnrollmentAttemptSnapshot => ({
  compositionRevision: 'c'.repeat(64),
  createdAt: at,
  createdByPrincipalId: actorPrincipalId,
  intentDigest: 'b'.repeat(64),
  intentKey: Schema.decodeSync(EnrollmentKeySchema)('portal-enrollment-start-intent'),
  journey: 'RETAIL_SELF_ENROLLMENT',
  lease: { leaseExpiresAt, leaseToken, workerId },
  portalEnrollmentAttemptId: attemptId,
  revision: 2,
  state: 'IN_PROGRESS',
  tenantId,
  updatedAt: at,
  ...overrides,
});

/** The durable owner operation the claim routine commits, without its lease. */
const unleasedOperation = (
  claim: CommercePortalAuthEnrollmentTransitionClaim,
  overrides: Partial<EnrollmentOwnerOperationSnapshot> = {},
): EnrollmentOwnerOperationSnapshot => ({
  actorPrincipalId,
  createdAt: at,
  ownerInvocationId: claim.ownerInvocationId,
  ownerModuleKey: claim.ownerModuleKey,
  portalEnrollmentAttemptId: attemptId,
  portalEnrollmentOwnerOperationId: operationId,
  requestDigest: claim.requestDigest,
  required: true,
  revision: 1,
  status: 'IN_PROGRESS',
  tenantId,
  transitionKey: claim.transitionKey,
  updatedAt: at,
  ...overrides,
});

const operation = (
  claim: CommercePortalAuthEnrollmentTransitionClaim,
  overrides: Partial<EnrollmentOwnerOperationSnapshot> = {},
): EnrollmentOwnerOperationSnapshot => ({
  ...unleasedOperation(claim),
  lease: { leaseExpiresAt, leaseToken, workerId },
  ...overrides,
});

/** What the private two-party capability answers the route with after one Better Auth sign-up. */
const created = (overrides: Partial<CommercePortalAccountCreateResult> = {}): CommercePortalAccountCreateResult => ({
  enrollmentAttemptId: attemptId,
  evidenceRef,
  outcome: 'CREATED',
  providerSubjectId: PROVIDER_SUBJECT_ID,
  revision: 2,
  ...overrides,
});

it.effect('successful signup parks awaiting email verification when the provider lease is released', () =>
  Effect.gen(function* signupAwaitsVerification() {
    const claim = yield* claimFor();
    const outcome = yield* commercePortalAuthEnrollmentAccountCreationOutcome(
      claim,
      attempt(),
      operation(claim),
      created(),
    );
    expect(outcome.status).toBe('SUCCEEDED');
    expect(outcome.nextState).toBe('VERIFICATION_REQUIRED');
  }),
);

it.effect('the recorded outcome binds the created account to the claim PostgreSQL committed', () =>
  Effect.gen(function* recordedOutcomeBindsTheClaim() {
    const claim = yield* claimFor();

    const outcome = yield* commercePortalAuthEnrollmentAccountCreationOutcome(
      claim,
      attempt(),
      operation(claim),
      created(),
    );

    // The subject is what makes the account nameable: without it completion cannot derive and a
    // reconciliation has nothing to correlate the provider effect by. Everything else is the
    // durable claim's own identity, so no request-derived value can record an outcome.
    expect(outcome.accountSubject).toStrictEqual({
      authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
      providerSubjectId: PROVIDER_SUBJECT_ID,
      subjectType: 'user',
    });
    expect(outcome.status).toBe('SUCCEEDED');
    expect(outcome.actorPrincipalId).toBe(actorPrincipalId);
    expect(outcome.leaseToken).toBe(leaseToken);
    expect(outcome.workerId).toBe(workerId);
    expect(outcome.expectedRevision).toBe(2);
    expect(outcome.ownerInvocationId).toBe(claim.ownerInvocationId);
    expect(outcome.ownerModuleKey).toBe(claim.ownerModuleKey);
    expect(outcome.transitionKey).toBe(claim.transitionKey);
    expect(outcome.outcomeCode).toBe('provider_account_created');
    expect(outcome.resultReference).toBe(evidenceRef);
  }),
);

it.effect('a provider answer about another Attempt or another revision is never recorded', () =>
  Effect.gen(function* foreignProviderAnswerIsRefused() {
    const claim = yield* claimFor();
    const otherAttemptId = yield* Schema.decodeEffect(EnrollmentAttemptIdSchema)(
      '22000000-0000-4000-8000-000000000002',
    );

    const named = yield* Effect.flip(
      commercePortalAuthEnrollmentAccountCreationOutcome(
        claim,
        attempt(),
        operation(claim),
        created({ enrollmentAttemptId: otherAttemptId }),
      ),
    );
    // The capability answers about the exact revision its own durable authorization read, so a
    // result observed at a different one cannot be attributed to the claim held here.
    const stale = yield* Effect.flip(
      commercePortalAuthEnrollmentAccountCreationOutcome(claim, attempt(), operation(claim), created({ revision: 3 })),
    );
    // A claim without its lease token cannot be recorded under the fence that authorized the call.
    const unleased = yield* Effect.flip(
      commercePortalAuthEnrollmentAccountCreationOutcome(claim, attempt(), unleasedOperation(claim), created()),
    );

    // All three are the retryable 503: the Attempt keeps its claim and is resolved by the owner's
    // own reconciliation rather than by a second provider call.
    expect([named.code, stale.code, unleased.code]).toStrictEqual([
      'enrollment_unavailable',
      'enrollment_unavailable',
      'enrollment_unavailable',
    ]);
    expect([named.status, stale.status, unleased.status]).toStrictEqual([503, 503, 503]);
  }),
);

it.effect('a start whose transition is already recorded dispatches no second account', () =>
  Effect.gen(function* replayedStartDispatchesNothing() {
    const claim = yield* claimFor();

    // A governed Action replays a recorded result verbatim, so a retry presenting the same
    // Idempotency-Key is handed the same `CLAIMED` answer as the request that already created the
    // account. Only the durable journal separates them.
    expect(commercePortalAuthEnrollmentOwesTransitionOutcome(operation(claim), claim)).toBe(true);
    expect(commercePortalAuthEnrollmentOwesTransitionOutcome(operation(claim, { status: 'SUCCEEDED' }), claim)).toBe(
      false,
    );
    expect(commercePortalAuthEnrollmentOwesTransitionOutcome(operation(claim, { status: 'FAILED' }), claim)).toBe(
      false,
    );
    // A transition another invocation holds is that invocation's to complete, never this one's.
    expect(
      commercePortalAuthEnrollmentOwesTransitionOutcome(
        operation(claim, { ownerInvocationId: otherInvocationId }),
        claim,
      ),
    ).toBe(false);
  }),
);

it.effect('replays only the exact creator, seller and provider claim from the live journal', () =>
  Effect.gen(function* replayUsesJournal() {
    const claim = yield* claimFor();
    const saved = attempt({
      originatorActionInvocationId: otherInvocationId,
      targetLegalEntityId: startInput.sellingLegalEntityId,
    });
    const current = {
      ...saved,
      accountSubject: yield* Schema.decodeEffect(CommercePortalAccountSubjectSchema)({
        authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
        providerSubjectId: PROVIDER_SUBJECT_ID,
        subjectType: 'user',
      }),
      revision: 3,
    };
    const replay = (
      attemptChanges: Partial<EnrollmentAttemptSnapshot>,
      operationChanges: Partial<EnrollmentOwnerOperationSnapshot>,
      invocationId: string = otherInvocationId,
    ) =>
      readRetailEnrollmentReplay(
        {
          read: () => Effect.succeed({ ...current, ...attemptChanges }),
          readOwnerOperation: () =>
            Effect.succeed(unleasedOperation(claim, { status: 'SUCCEEDED', ...operationChanges })),
        },
        saved,
        claim,
        invocationId,
      );
    expect(yield* replay({}, {})).toStrictEqual(current);
    const otherSeller = yield* Schema.decodeEffect(EnrollmentLegalEntityIdSchema)(
      '88000000-0000-4000-8000-000000000002',
    );
    for (const mismatch of [
      replay({ createdByPrincipalId: otherPrincipalId }, {}),
      replay({ targetLegalEntityId: otherSeller }, {}),
      replay(
        { tenantId: yield* Schema.decodeEffect(EnrollmentTenantIdSchema)('11000000-0000-4000-8000-000000000002') },
        {},
      ),
      replay({ originatorActionInvocationId: claim.ownerInvocationId }, {}),
      replay({ intentDigest: 'a'.repeat(64) }, {}),
      replay({}, { actorPrincipalId: otherPrincipalId }),
      replay({}, { ownerInvocationId: otherInvocationId }),
      replay({}, { requestDigest: 'a'.repeat(64) }),
      replay({}, { status: 'IN_PROGRESS' }),
    ]) {
      expect((yield* Effect.flip(mismatch)).code).toBe('attempt_not_found');
    }
    const rejected = {
      failureCode: yield* Schema.decodeEffect(EnrollmentKeySchema)('provider_account_rejected'),
      status: 'FAILED' as const,
    };
    expect((yield* Effect.flip(replay({}, rejected))).code).toBe('enrollment_rejected');
    expect((yield* Effect.flip(replay({}, rejected, claim.ownerInvocationId))).code).toBe('attempt_not_found');
    expect((yield* Effect.flip(replay({}, { ...rejected, actorPrincipalId: otherPrincipalId }))).code).toBe(
      'attempt_not_found',
    );
  }),
);

it('only the Principal that started an Attempt may read it back', () => {
  const started = attempt();

  // Both Principals are in the Tenant the durable read is already scoped to, so the Tenant scope
  // cannot separate them: the Attempt belongs to the person who started it, and a caller holding
  // its id learns nothing else. Dropping this check publishes one customer's journey, invitation
  // and target Legal Entity to every other customer of the same Tenant.
  expect(commercePortalAuthEnrollmentReadableBy(started, { principalId: actorPrincipalId })).toBe(true);
  expect(commercePortalAuthEnrollmentReadableBy(started, { principalId: otherPrincipalId })).toBe(false);
});

it('the shared storefront creator does not prove which customer owns an Attempt', () => {
  const subject = Schema.decodeSync(CommercePortalAccountSubjectSchema)({
    authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    providerSubjectId: PROVIDER_SUBJECT_ID,
    subjectType: 'user',
  });
  const current = attempt({ accountSubject: subject });
  expect(enrollmentSubjectOwnsAttempt(current, subject)).toBe(true);
  expect(
    enrollmentSubjectOwnsAttempt(
      current,
      Schema.decodeSync(CommercePortalAccountSubjectSchema)({ ...subject, providerSubjectId: 'another-customer' }),
    ),
  ).toBe(false);
  expect(
    Schema.is(CommercePortalAccountSubjectSchema)({ ...subject, authenticationNamespaceId: 'another.namespace' }),
  ).toBe(false);
  expect(enrollmentSubjectOwnsAttempt(attempt(), subject)).toBe(false);
});

/** The database that issued the leases; the clock of the process never decides one. */
const databaseClock = { databaseNow: () => Effect.succeed(DateTime.makeUnsafe('2026-09-17T10:00:00.000Z')) };

it.effect('manual recovery keeps the original native Attempt identity and leaves every terminal state alone', () =>
  Effect.gen(function* manualRecovery() {
    const calls: string[] = [];
    const continuation = {
      advance: (input: { readonly portalEnrollmentAttemptId: string }) => {
        calls.push(input.portalEnrollmentAttemptId);
        return Effect.succeed({ outcome: 'COMPLETE' as const });
      },
      openSweepPass: Effect.die('No discovery in manual recovery'),
    };
    const resumed = yield* commercePortalAuthEnrollmentResumeOnRead(
      continuation,
      databaseClock,
      attempt({
        lease: { leaseExpiresAt: DateTime.makeUnsafe(0), leaseToken, workerId },
        state: 'RECONCILIATION_REQUIRED',
      }),
    );
    expect(Option.isSome(resumed)).toBe(true);
    expect(calls).toEqual([attemptId]);
    for (const state of ['FAILED', 'TERMINATED', 'COMPLETE'] as const) {
      expect(
        Option.isNone(
          yield* commercePortalAuthEnrollmentResumeOnRead(
            continuation,
            databaseClock,
            attempt({ lease: { leaseExpiresAt: DateTime.makeUnsafe(0), leaseToken, workerId }, state }),
          ),
        ),
      ).toBe(true);
    }
    expect(Option.isNone(yield* commercePortalAuthEnrollmentResumeOnRead(continuation, databaseClock, attempt()))).toBe(
      true,
    );
    expect(calls).toEqual([attemptId]);
  }),
);

it.effect('HTTP resume selects verification yielding on the native continuation, not from a browser identifier', () =>
  Effect.gen(function* requestSelectsTheNativeYieldPolicy() {
    const calls: {
      readonly input: ReadEnrollmentAttemptInput;
      readonly options: CommerceEnrollmentContinuationOptions | undefined;
    }[] = [];
    const continuation = {
      advance: (input: ReadEnrollmentAttemptInput, options?: CommerceEnrollmentContinuationOptions) =>
        Effect.sync(() => {
          calls.push({ input, options });
          return { outcome: 'COMPLETE' as const };
        }),
      openSweepPass: Effect.die('Explicit resume must not depend on background discovery'),
    };
    yield* commercePortalAuthEnrollmentResumeOnRead(
      continuation,
      databaseClock,
      attempt({
        lease: { leaseExpiresAt: DateTime.makeUnsafe(0), leaseToken, workerId },
        state: 'VERIFICATION_REQUIRED',
      }),
    );
    expect(calls).toStrictEqual([
      { input: { portalEnrollmentAttemptId: attemptId, tenantId }, options: { yieldAfterVerification: true } },
    ]);
  }),
);

it.effect(
  'keeps the verified FAILED enrollment seller on restart, but requires a tenant assertion for fresh starts',
  () =>
    Effect.gen(function* restartSellerAuthority() {
      const seller = startInput.sellingLegalEntityId;
      const source = attempt({
        accountSubject: yield* Schema.decodeEffect(CommercePortalAccountSubjectSchema)({
          authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          providerSubjectId: PROVIDER_SUBJECT_ID,
          subjectType: 'user',
        }),
        state: 'FAILED',
        targetLegalEntityId: seller,
      });
      const intent = yield* retailEnrollmentRestartIntent(source, {
        directoryOwnerInvocationIds: [],
        providerOwnerInvocationId: otherInvocationId,
        registration: { displayName: 'Verified customer', email: startInput.email },
        retainedMask: 0,
        sourceAttemptId: source.portalEnrollmentAttemptId,
      });
      const otherSeller = '88000000-0000-4000-8000-000000000002';
      expect(enrollmentStartScopeMatches(seller, seller, intent)).toBe(true);
      expect(enrollmentStartScopeMatches(otherSeller, seller, intent)).toBe(false);
      expect(enrollmentStartScopeMatches(otherSeller, otherSeller, intent)).toBe(false);
      expect(enrollmentStartScopeMatches(undefined, seller, intent)).toBe(false);
      expect(enrollmentStartScopeMatches(seller, seller)).toBe(false);
      expect(enrollmentStartScopeMatches(undefined, seller)).toBe(true);
    }),
);
