import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { OperationalScope } from '@app/core-runtime';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { getActionHandler } from '@app/core-runtime/testing/actions';
import type {
  ActionAccessEvidencePolicy,
  DomainEventContractMap,
} from '../../../../packages/core-runtime/src/actions/events.ts';
import {
  claimAttemptCompanyRefusal,
  claimPortalEnrollmentTransitionAction,
  prepareClaimPortalEnrollmentTransition,
} from '../../src/actions/claim-portal-enrollment-transition.action.ts';
import { recordPortalEnrollmentOutcomeAction } from '../../src/actions/record-portal-enrollment-outcome.action.ts';
import {
  prepareStartPortalEnrollment,
  startPortalEnrollmentAction,
} from '../../src/actions/start-portal-enrollment.action.ts';
import { getActionServicePreflight } from '../../../../packages/core-runtime/src/actions/definition.ts';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import type { AccessDecisionService } from '@app/core-runtime/access/enforcement';
import { accessDecisionUnavailable } from '../../../../packages/core-runtime/src/access/decision/errors.ts';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { terminatePortalEnrollmentAction } from '../../src/actions/terminate-portal-enrollment.action.ts';
import type {
  AttemptClaimResult,
  AttemptCreateResult,
  AttemptRecordResult,
  AttemptTerminateResult,
} from '../../src/enrollment/attempts/attempt-persistence.ts';
import type { CommerceEnrollmentAttemptService } from '../../src/enrollment/attempts/attempt-service.ts';
import type {
  CommerceEnrollmentPreparedOwnerBinding,
  CommerceEnrollmentPreparedOwnerCapability,
  CommerceEnrollmentPreparedOwnerEvidence,
} from '../../src/enrollment/orchestration/prepared-owner-authority.ts';
import {
  CLAIM_PORTAL_ENROLLMENT_TRANSITION_ACTION_KEY,
  RECORD_PORTAL_ENROLLMENT_OUTCOME_ACTION_KEY,
} from '../../src/enrollment/orchestration/prepared-owner-authority.ts';
import type {
  CommerceEnrollmentAttemptActionServices,
  CommerceEnrollmentPreparedAttemptActionServices,
} from '../../src/enrollment/orchestration/action-services.ts';
import type {
  CommercePortalAccountSubject,
  ClaimEnrollmentTransitionInput,
  EnrollmentAttemptSnapshot,
  EnrollmentOwnerOperationSnapshot,
  ReconcileEnrollmentRequest,
  StartEnrollmentAttemptInput,
  TerminateEnrollmentAttemptInput,
} from '../../shared/enrollment-contracts.ts';
import {
  CommercePortalAccountSubjectSchema,
  EnrollmentActionInvocationIdSchema,
  EnrollmentAttemptIdSchema,
  EnrollmentEvidenceReferenceSchema,
  EnrollmentKeySchema,
  EnrollmentLegalEntityIdSchema,
  EnrollmentModuleKeySchema,
  EnrollmentOwnerOperationIdSchema,
  EnrollmentPrincipalIdSchema,
  EnrollmentTenantIdSchema,
  EnrollmentTransitionKeySchema,
} from '../../shared/enrollment-contracts.ts';
import type { ClaimPortalEnrollmentTransitionPayload } from '../../shared/actions/claim-portal-enrollment-transition.ts';
import { ClaimPortalEnrollmentTransitionPayloadSchema } from '../../shared/actions/claim-portal-enrollment-transition.ts';
import type { RecordPortalEnrollmentOutcomePayload } from '../../shared/actions/record-portal-enrollment-outcome.ts';
import { RecordPortalEnrollmentOutcomePayloadSchema } from '../../shared/actions/record-portal-enrollment-outcome.ts';
import type { StartPortalEnrollmentPayload } from '../../shared/actions/start-portal-enrollment.ts';
import { StartPortalEnrollmentPayloadSchema } from '../../shared/actions/start-portal-enrollment.ts';
import type { TerminatePortalEnrollmentPayload } from '../../shared/actions/terminate-portal-enrollment.ts';
import { TerminatePortalEnrollmentPayloadSchema } from '../../shared/actions/terminate-portal-enrollment.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = Schema.decodeSync(EnrollmentTenantIdSchema)('10000000-0000-4000-8000-000000000001');
const actorPrincipalId = Schema.decodeSync(EnrollmentPrincipalIdSchema)('20000000-0000-4000-8000-000000000001');
const actionInvocationId = Schema.decodeSync(EnrollmentActionInvocationIdSchema)(
  '30000000-0000-4000-8000-000000000001',
);
const ownerInvocationId = Schema.decodeSync(EnrollmentActionInvocationIdSchema)('40000000-0000-4000-8000-000000000001');
const attemptId = Schema.decodeSync(EnrollmentAttemptIdSchema)('50000000-0000-4000-8000-000000000001');
const evidenceRef = Schema.decodeSync(EnrollmentEvidenceReferenceSchema)('60000000-0000-4000-8000-000000000001');
const operationId = Schema.decodeSync(EnrollmentOwnerOperationIdSchema)('80000000-0000-4000-8000-000000000001');
const ownerModuleKey = Schema.decodeSync(EnrollmentModuleKeySchema)('commerce.portal-auth');
const transitionKey = Schema.decodeSync(EnrollmentTransitionKeySchema)('provider.account.create');
const intentKey = Schema.decodeSync(EnrollmentKeySchema)('portal.enrollment.start');
const outcomeCode = Schema.decodeSync(EnrollmentKeySchema)('provider_account_created');
const workerId = Schema.decodeSync(EnrollmentKeySchema)(`commerce.customer-context.action:${actionInvocationId}`);
const at = DateTime.makeUnsafe('2026-09-16T10:00:00.000Z');
const subject: CommercePortalAccountSubject = Schema.decodeSync(CommercePortalAccountSubjectSchema)({
  authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
  providerSubjectId: 'provider-user-1',
  subjectType: 'user',
});

const legalEntityId = Schema.decodeSync(EnrollmentLegalEntityIdSchema)('71000000-0000-4000-8000-000000000024');
const otherLegalEntityId = Schema.decodeSync(EnrollmentLegalEntityIdSchema)('71000000-0000-4000-8000-000000000025');

const scope: OperationalScope = {
  authMethod: 'system',
  correlationId: 'enrollment-actions-unit',
  principalId: actorPrincipalId,
  tenantId,
};

const startPayload: StartPortalEnrollmentPayload = Schema.decodeSync(StartPortalEnrollmentPayloadSchema)({
  intentDigest: 'a'.repeat(64),
  intentKey,
  journey: 'RETAIL_SELF_ENROLLMENT',
});

const claimPayload: ClaimPortalEnrollmentTransitionPayload = Schema.decodeSync(
  ClaimPortalEnrollmentTransitionPayloadSchema,
)({
  expectedRevision: 1,
  ownerInvocationId,
  ownerModuleKey,
  portalEnrollmentAttemptId: attemptId,
  requestDigest: 'b'.repeat(64),
  transitionKey,
});

const recordPayload: RecordPortalEnrollmentOutcomePayload = Schema.decodeSync(
  RecordPortalEnrollmentOutcomePayloadSchema,
)({
  expectedRevision: 2,
  ownerInvocationId,
  ownerModuleKey,
  portalEnrollmentAttemptId: attemptId,
  transitionKey,
});

const terminatePayload: TerminatePortalEnrollmentPayload = Schema.decodeSync(TerminatePortalEnrollmentPayloadSchema)({
  expectedRevision: 1,
  portalEnrollmentAttemptId: attemptId,
  reason: 'The provider transition is no longer required',
});

const makeAttempt = (overrides: Partial<EnrollmentAttemptSnapshot> = {}): EnrollmentAttemptSnapshot => ({
  compositionRevision: 'c'.repeat(64),
  createdAt: at,
  createdByPrincipalId: actorPrincipalId,
  intentDigest: 'a'.repeat(64),
  intentKey,
  journey: 'RETAIL_SELF_ENROLLMENT',
  portalEnrollmentAttemptId: attemptId,
  revision: 1,
  state: 'IN_PROGRESS',
  tenantId,
  updatedAt: at,
  ...overrides,
});

const makeOperation = (
  overrides: Partial<EnrollmentOwnerOperationSnapshot> = {},
): EnrollmentOwnerOperationSnapshot => ({
  actorPrincipalId,
  createdAt: at,
  ownerInvocationId,
  ownerModuleKey,
  portalEnrollmentAttemptId: attemptId,
  portalEnrollmentOwnerOperationId: operationId,
  requestDigest: 'b'.repeat(64),
  required: true,
  revision: 1,
  status: 'IN_PROGRESS',
  tenantId,
  transitionKey,
  updatedAt: at,
  ...overrides,
});

const unusedAttemptService = (): CommerceEnrollmentAttemptService => ({
  claimTransition: () => Effect.die('unused claimTransition'),
  databaseNow: () => Effect.die('unused databaseNow'),
  read: () => Effect.die('unused read'),
  readOwnerOperation: () => Effect.die('unused readOwnerOperation'),
  reconcileOutcome: () => Effect.die('unused reconcileOutcome'),
  recordOutcome: () => Effect.die('unused recordOutcome'),
  start: () => Effect.die('unused start'),
  terminate: () => Effect.die('unused terminate'),
});

const collectorFor = <DomainEvents extends DomainEventContractMap>(action: {
  readonly descriptor: {
    readonly accessEvidencePolicy: ActionAccessEvidencePolicy;
    readonly domainEvents: DomainEvents;
    readonly owningModuleKey: string;
  };
}) =>
  createActionCollector(
    action.descriptor.domainEvents,
    'commerce.customer-context',
    action.descriptor.accessEvidencePolicy,
  );

const handlerContext = <Services>(collector: ReturnType<typeof collectorFor>, services: Services) => ({
  actionInvocationId: String(actionInvocationId),
  addDomainEvent: collector.addDomainEvent,
  addOutboxMessage: collector.addOutboxMessage,
  compositionRevision: 'c'.repeat(64),
  recordAuditEvidence: collector.recordAuditEvidence,
  recordDataAccess: collector.recordDataAccess,
  scope,
  services,
});

const preparedEvidence = (
  binding: CommerceEnrollmentPreparedOwnerBinding,
): CommerceEnrollmentPreparedOwnerEvidence => ({ ...binding, evidenceRef });

const preparedOwner = (
  onTake: (binding: CommerceEnrollmentPreparedOwnerBinding) => void,
): CommerceEnrollmentPreparedOwnerCapability['Service'] => ({
  take: (binding) =>
    Effect.sync(() => {
      onTake(binding);
      return preparedEvidence(binding);
    }),
});

/** A gate whose company selection answers exactly `companies`, or cannot answer at all. */
const selectionGate = (companies: readonly string[] | 'unavailable'): AccessDecisionService => ({
  decide: () => Effect.die('The enrollment preflight asks no decision'),
  decideMany: () => Effect.die('The enrollment preflight asks no decision'),
  list: () => Effect.die('The enrollment preflight asks no list'),
  listMany: () => Effect.die('The enrollment preflight asks no list'),
  listResolutions: () => Effect.die('The enrollment preflight asks no list'),
  selectableLegalEntities: () =>
    companies === 'unavailable'
      ? Effect.fail(accessDecisionUnavailable('the workload registry is unavailable'))
      : Effect.succeed(companies.map((company) => LegalEntityIdSchema.make(company))),
});

const preparationContext = (preparationScope: OperationalScope) => ({
  actionInvocationId,
  compositionRevision: 'c'.repeat(64),
  scope: preparationScope,
  transaction: () => Effect.die('The enrollment preflight opens no owner transaction'),
});

it('a claim admits only an Attempt of a company the caller may act for, and refuses every other (D6)', () => {
  // The preflight is registered, so no claim reaches the owner transaction without this decision.
  expect(getActionServicePreflight(claimPortalEnrollmentTransitionAction)).toBe(prepareClaimPortalEnrollmentTransition);
  // Its own company: admitted.
  expect(claimAttemptCompanyRefusal({ selectable: [legalEntityId], target: legalEntityId })).toBeUndefined();
  // Another company of the same tenant, claimed with no company named: refused as a workload outside its company.
  expect(claimAttemptCompanyRefusal({ selectable: [legalEntityId], target: otherLegalEntityId })).toMatchObject({
    code: 'action_permission_denied',
    reasons: ['deny.workload_unbound'],
  });
  // A caller registered for no company reaches no Attempt at all.
  expect(claimAttemptCompanyRefusal({ selectable: [], target: legalEntityId })).toMatchObject({
    code: 'action_permission_denied',
    reasons: ['deny.workload_unbound'],
  });
});

it.effect('start in the tenant context admits only a target company the caller is registered for (D6)', () =>
  Effect.gen(function* startTargetCompany() {
    expect(getActionServicePreflight(startPortalEnrollmentAction)).toBe(prepareStartPortalEnrollment);
    const targeted = yield* Schema.decodeEffect(StartPortalEnrollmentPayloadSchema)({
      ...startPayload,
      retailRegistration: { displayName: 'Real Customer', email: 'customer@example.test' },
      targetLegalEntityId: legalEntityId,
    });
    // The Storefront client registered for this company starts the enrollment.
    yield* prepareStartPortalEnrollment(targeted, preparationContext(scope)).pipe(
      Effect.provideService(AccessDecisionGate, selectionGate([legalEntityId])),
    );
    // Registered only for another company, or for none: refused with the gate's own reason, before any Attempt.
    for (const registered of [[otherLegalEntityId], []]) {
      const refused = yield* prepareStartPortalEnrollment(targeted, preparationContext(scope)).pipe(
        Effect.provideService(AccessDecisionGate, selectionGate(registered)),
        Effect.flip,
      );
      expect(refused).toMatchObject({ code: 'action_permission_denied', reasons: ['deny.workload_unbound'] });
    }
    // An unreadable registry is an outage, never an admission.
    const unavailable = yield* prepareStartPortalEnrollment(targeted, preparationContext(scope)).pipe(
      Effect.provideService(AccessDecisionGate, selectionGate('unavailable')),
      Effect.flip,
    );
    expect(unavailable).toMatchObject({ code: 'action_permission_check_failed' });
    // A company context was already decided by the gate; a start naming no company asks nothing.
    yield* prepareStartPortalEnrollment(targeted, preparationContext({ ...scope, legalEntityId })).pipe(
      Effect.provideService(AccessDecisionGate, selectionGate('unavailable')),
    );
    yield* prepareStartPortalEnrollment(startPayload, preparationContext(scope)).pipe(
      Effect.provideService(AccessDecisionGate, selectionGate('unavailable')),
    );
  }).pipe(withStandInDatabaseClock),
);

it.effect('start derives Actor, Tenant and Action invocation from trusted Core context', () =>
  Effect.gen(function* startsEnrollment() {
    let request: StartEnrollmentAttemptInput | undefined;
    const attemptResult: AttemptCreateResult = { attempt: makeAttempt(), outcome: 'CREATED' };
    const services: CommerceEnrollmentAttemptActionServices = {
      attempt: {
        ...unusedAttemptService(),
        start: (input) =>
          Effect.sync(() => {
            request = input;
            return attemptResult;
          }),
      },
    };
    const collector = collectorFor(startPortalEnrollmentAction);
    const result = yield* getActionHandler(startPortalEnrollmentAction)(
      startPayload,
      handlerContext(collector, services),
    );
    if (!('attempt' in result)) {
      throw new Error('start action did not return a committed Attempt result');
    }
    expect(result.outcome).toBe('CREATED');
    expect(request?.compositionRevision).toBe('c'.repeat(64));
    expect(request?.actionInvocationId).toBe(actionInvocationId);
    expect(request?.actorPrincipalId).toBe(actorPrincipalId);
    expect(request?.tenantId).toBe(tenantId);
    expect(collector.snapshot().domainEvents).toHaveLength(0);
  }).pipe(Effect.provideService(AccessDecisionGate, selectionGate('unavailable'))),
);

it.effect('start preserves the verified legal entity for real retail registration', () =>
  Effect.gen(function* startsScopedEnrollment() {
    const requests: StartEnrollmentAttemptInput[] = [];
    const payload = yield* Schema.decodeEffect(StartPortalEnrollmentPayloadSchema)({
      ...startPayload,
      retailRegistration: { displayName: 'Real Customer', email: 'customer@example.test', phone: '+420777123456' },
      targetLegalEntityId: legalEntityId,
    });
    const services: CommerceEnrollmentAttemptActionServices = {
      attempt: {
        ...unusedAttemptService(),
        start: (input) =>
          Effect.sync(() => {
            requests.push(input);
            return { attempt: makeAttempt({ targetLegalEntityId: legalEntityId }), outcome: 'CREATED' };
          }),
      },
    };
    const collector = collectorFor(startPortalEnrollmentAction);
    yield* getActionHandler(startPortalEnrollmentAction)(payload, {
      ...handlerContext(collector, services),
      scope: { ...scope, legalEntityId },
    });
    yield* getActionHandler(startPortalEnrollmentAction)(
      payload,
      handlerContext(collector, { ...services, verifiedTargetLegalEntityId: legalEntityId }),
    );
    expect(startPortalEnrollmentAction.descriptor.legalEntityScope).toBe('optional');
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.targetLegalEntityId).toBe(legalEntityId);
      expect(request.retailRegistration).toEqual(payload.retailRegistration);
    }
  }).pipe(Effect.provideService(AccessDecisionGate, selectionGate('unavailable'))),
);

for (const targetLegalEntityId of [otherLegalEntityId, undefined]) {
  it.effect(`start refuses a scoped target mismatch (${targetLegalEntityId ?? 'missing'}) before persistence`, () =>
    Effect.gen(function* refusesScopedStart() {
      const payload =
        targetLegalEntityId === undefined
          ? startPayload
          : yield* Schema.decodeEffect(StartPortalEnrollmentPayloadSchema)({ ...startPayload, targetLegalEntityId });
      const collector = collectorFor(startPortalEnrollmentAction);
      const failure = yield* Effect.flip(
        getActionHandler(startPortalEnrollmentAction)(payload, {
          ...handlerContext(collector, { attempt: unusedAttemptService() }),
          scope: { ...scope, legalEntityId },
        }),
      );
      expect(failure.code).toBe('attempt_invalid');
    }).pipe(Effect.provideService(AccessDecisionGate, selectionGate('unavailable')), withStandInDatabaseClock),
  );
}

it.effect('retail registration cannot use a tenant-only invocation without a verified target', () =>
  Effect.gen(function* refusesUnscopedRegistration() {
    const payload = yield* Schema.decodeEffect(StartPortalEnrollmentPayloadSchema)({
      ...startPayload,
      retailRegistration: { displayName: 'Real Customer', email: 'customer@example.test' },
      targetLegalEntityId: legalEntityId,
    });
    const collector = collectorFor(startPortalEnrollmentAction);
    const failure = yield* Effect.flip(
      getActionHandler(startPortalEnrollmentAction)(
        payload,
        handlerContext(collector, { attempt: unusedAttemptService() }),
      ),
    );
    expect(failure.code).toBe('attempt_invalid');
  }).pipe(Effect.provideService(AccessDecisionGate, selectionGate('unavailable'))),
);

it.effect('claim preserves a matching verified legal entity', () =>
  // @ts-expect-error -- This direct-handler test supplies a request-scoped owner capability double.
  Effect.gen(function* claimsScopedTransition() {
    let taken = false;
    let claimed = false;
    const services: CommerceEnrollmentPreparedAttemptActionServices = {
      attempt: {
        ...unusedAttemptService(),
        claimTransition: () =>
          Effect.sync(() => {
            claimed = true;
            return {
              attempt: makeAttempt({ revision: 2, targetLegalEntityId: legalEntityId }),
              operation: makeOperation(),
              outcome: 'CLAIMED',
            };
          }),
        read: () => Effect.succeed(makeAttempt({ targetLegalEntityId: legalEntityId })),
      },
      preparedOwner: preparedOwner(() => {
        taken = true;
      }),
      reconcilePrepared: () => Effect.die('unused reconcilePrepared'),
    };
    const collector = collectorFor(claimPortalEnrollmentTransitionAction);
    yield* getActionHandler(claimPortalEnrollmentTransitionAction)(claimPayload, {
      ...handlerContext(collector, services),
      scope: { ...scope, legalEntityId },
    });
    expect(claimPortalEnrollmentTransitionAction.descriptor.legalEntityScope).toBe('optional');
    expect(taken).toBe(true);
    expect(claimed).toBe(true);
  }),
);

for (const targetLegalEntityId of [otherLegalEntityId, undefined]) {
  it.effect(
    `claim refuses a scoped target mismatch (${targetLegalEntityId ?? 'missing'}) before consuming authority`,
    () =>
      // @ts-expect-error -- This direct-handler test supplies a request-scoped owner capability double.
      Effect.gen(function* refusesScopedClaim() {
        let taken = false;
        const services: CommerceEnrollmentPreparedAttemptActionServices = {
          attempt: {
            ...unusedAttemptService(),
            read: () => Effect.succeed(makeAttempt(targetLegalEntityId === undefined ? {} : { targetLegalEntityId })),
          },
          preparedOwner: preparedOwner(() => {
            taken = true;
          }),
          reconcilePrepared: () => Effect.die('unused reconcilePrepared'),
        };
        const collector = collectorFor(claimPortalEnrollmentTransitionAction);
        const failure = yield* Effect.flip(
          getActionHandler(claimPortalEnrollmentTransitionAction)(claimPayload, {
            ...handlerContext(collector, services),
            scope: { ...scope, legalEntityId },
          }),
        );
        expect(failure.code).toBe('attempt_invalid');
        expect(taken).toBe(false);
      }).pipe(withStandInDatabaseClock),
  );
}

it.effect('claim authorizes the exact prepared binding before durable transition claim', () =>
  // @ts-expect-error -- This direct-handler test supplies a request-scoped owner capability double.
  Effect.gen(function* claimsTransition() {
    let binding: CommerceEnrollmentPreparedOwnerBinding | undefined;
    let request: ClaimEnrollmentTransitionInput | undefined;
    const claimResult: AttemptClaimResult = {
      attempt: makeAttempt({ revision: 2 }),
      operation: makeOperation(),
      outcome: 'CLAIMED',
    };
    const services: CommerceEnrollmentPreparedAttemptActionServices = {
      attempt: {
        ...unusedAttemptService(),
        claimTransition: (input) =>
          Effect.sync(() => {
            request = input;
            return claimResult;
          }),
        read: () => Effect.succeed(makeAttempt()),
      },
      preparedOwner: preparedOwner((value) => {
        binding = value;
      }),
      reconcilePrepared: () => Effect.die('unused reconcilePrepared'),
    };
    const collector = collectorFor(claimPortalEnrollmentTransitionAction);
    const result = yield* getActionHandler(claimPortalEnrollmentTransitionAction)(
      claimPayload,
      handlerContext(collector, services),
    );
    if (!('operation' in result)) {
      throw new Error('claim action did not return a committed owner operation');
    }
    expect(result.outcome).toBe('CLAIMED');
    expect(binding?.actionInvocationId).toBe(actionInvocationId);
    expect(binding?.actorPrincipalId).toBe(actorPrincipalId);
    expect(binding?.tenantId).toBe(tenantId);
    expect(binding?.actionKey).toBe(CLAIM_PORTAL_ENROLLMENT_TRANSITION_ACTION_KEY);
    expect(request?.workerId).toBe(workerId);
    expect(request?.actorPrincipalId).toBe(actorPrincipalId);
    expect(request?.tenantId).toBe(tenantId);
    expect(request?.expectedRevision).toBe(claimPayload.expectedRevision);
    // `required` is read from the Attempt's journey declaration, never asserted by the caller.
    expect(request?.required).toBe(true);
  }),
);

it.effect('claim refuses a transition the Attempt journey does not declare', () =>
  // @ts-expect-error -- This direct-handler test supplies a request-scoped owner capability double.
  Effect.gen(function* refusesUndeclaredTransition() {
    const services: CommerceEnrollmentPreparedAttemptActionServices = {
      attempt: { ...unusedAttemptService(), read: () => Effect.succeed(makeAttempt()) },
      preparedOwner: preparedOwner(() => {}),
      reconcilePrepared: () => Effect.die('unused reconcilePrepared'),
    };
    const undeclared = yield* Schema.decodeEffect(ClaimPortalEnrollmentTransitionPayloadSchema)({
      ...claimPayload,
      transitionKey: 'provider.account.delete',
    });
    const collector = collectorFor(claimPortalEnrollmentTransitionAction);
    const failure = yield* Effect.flip(
      getActionHandler(claimPortalEnrollmentTransitionAction)(undeclared, handlerContext(collector, services)),
    );
    expect(failure.code).toBe('attempt_invalid');
  }),
);

it.effect('record consumes prepared owner evidence and carries only trusted reconciliation metadata', () =>
  // @ts-expect-error -- This direct-handler test supplies a request-scoped owner capability double.
  Effect.gen(function* recordsOutcome() {
    let binding: CommerceEnrollmentPreparedOwnerBinding | undefined;
    let request: ReconcileEnrollmentRequest | undefined;
    let consumedEvidence: CommerceEnrollmentPreparedOwnerEvidence | undefined;
    const recordResult: AttemptRecordResult = {
      attempt: makeAttempt({ accountSubject: subject, revision: 3, state: 'COMPLETE' }),
      operation: makeOperation({ outcomeCode, revision: 2, status: 'SUCCEEDED' }),
      outcome: 'RECORDED',
    };
    const services: CommerceEnrollmentPreparedAttemptActionServices = {
      attempt: unusedAttemptService(),
      preparedOwner: preparedOwner((value) => {
        binding = value;
      }),
      reconcilePrepared: (input, evidence) =>
        Effect.sync(() => {
          request = input;
          consumedEvidence = evidence;
          return recordResult;
        }),
    };
    const collector = collectorFor(recordPortalEnrollmentOutcomeAction);
    const result = yield* getActionHandler(recordPortalEnrollmentOutcomeAction)(
      recordPayload,
      handlerContext(collector, services),
    );
    if (!('operation' in result)) {
      throw new Error('record action did not return a committed owner outcome');
    }
    expect(result.outcome).toBe('RECORDED');
    expect(binding?.actionInvocationId).toBe(actionInvocationId);
    expect(binding?.actionKey).toBe(RECORD_PORTAL_ENROLLMENT_OUTCOME_ACTION_KEY);
    expect(request?.expectedRevision).toBe(recordPayload.expectedRevision);
    expect(request?.tenantId).toBe(tenantId);
    expect(Object.hasOwn(request ?? {}, 'status')).toBe(false);
    expect(consumedEvidence?.evidenceRef).toBe(evidenceRef);
    expect(collector.snapshot().outboxMessages).toHaveLength(0);
  }),
);

it.effect('terminate derives the trusted Actor, Tenant and invocation for the terminal Attempt fence', () =>
  Effect.gen(function* terminatesEnrollment() {
    let request: TerminateEnrollmentAttemptInput | undefined;
    const terminateResult: AttemptTerminateResult = {
      attempt: makeAttempt({ revision: 2, state: 'TERMINATED', terminatedAt: at }),
      outcome: 'TERMINATED',
    };
    const services: CommerceEnrollmentAttemptActionServices = {
      attempt: {
        ...unusedAttemptService(),
        terminate: (input) =>
          Effect.sync(() => {
            request = input;
            return terminateResult;
          }),
      },
    };
    const collector = collectorFor(terminatePortalEnrollmentAction);
    const result = yield* getActionHandler(terminatePortalEnrollmentAction)(
      terminatePayload,
      handlerContext(collector, services),
    );
    if (!('attempt' in result)) {
      throw new Error('terminate action did not return a committed terminal Attempt result');
    }
    expect(result.outcome).toBe('TERMINATED');
    expect(request?.actionInvocationId).toBe(actionInvocationId);
    expect(request?.actorPrincipalId).toBe(actorPrincipalId);
    expect(request?.tenantId).toBe(tenantId);
    expect(request?.portalEnrollmentAttemptId).toBe(attemptId);
    expect(request?.reason).toBe(terminatePayload.reason);
    // A parked Attempt of an earlier release is re-admitted to the release this Action runs under.
    expect(request?.compositionRevision).toBe('c'.repeat(64));
  }),
);
