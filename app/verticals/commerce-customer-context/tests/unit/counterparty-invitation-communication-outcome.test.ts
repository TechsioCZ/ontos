import { CommunicationOutcomeFeedSchema } from '@app/communications-contracts/communication-history';
import type { CommunicationOutcomeFeed } from '@app/communications-contracts/communication-history';
import type { CommunicationOutcomeFeedRequest } from '@app/communications-contracts/communication-outcome-feed';
import type {
  OutboxWorkerHandlerContext,
  OutboxWorkerLegalEntityScope,
  OutboxWorkerLegalEntityScopeFanoutService,
} from '@app/core-runtime';
import {
  OutboxWorkerLegalEntityScopeError,
  OutboxWorkerLegalEntityScopeFanout,
  ScopedRoutineInvocationError,
} from '@app/core-runtime';
import { OutboxWorkerDeferred } from '@app/core-runtime/outbox/worker';
import { Effect, Fiber, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import type { OutboxPayload as ProofDeliveryReference } from '../../shared/outbox/commerce-customer-context-counterparty-invitation-delivery-requested-v1.ts';
import {
  invitationCommunicationObservationOf,
  invitationCommunicationOutcomeQuestion,
} from '../../src/invitation-communications/communication-outcome.ts';
import { counterpartyInvitationCommunicationRequest } from '../../src/invitation-communications/communication-request.ts';
import { OUTBOX_WORKER_GENERATED_DEFAULTS } from '../../src/portal-auth/communications/outbox-worker-defaults.ts';
import { InvitationCommunicationOutcomeGateway } from '../../src/workers/invitation-communication-outcome-gateway.ts';
import { InvitationCommunicationOutcomeUnavailable } from '../../src/workers/invitation-communication-outcome-unavailable.ts';
import {
  INVITATION_OUTCOME_ASK_TIMEOUT_MS,
  INVITATION_OUTCOME_GRACE_AFTER_EXPIRY_MS,
  INVITATION_OUTCOME_LATE_JITTER_MS,
  INVITATION_OUTCOME_LATE_STEP_MS,
  INVITATION_OUTCOME_PROMPT_JITTER_MS,
  INVITATION_OUTCOME_PROMPT_PHASE_MS,
  INVITATION_OUTCOME_PROMPT_STEP_MS,
  ObserveCounterpartyInvitationCommunicationOutcomeRejected,
  handleObserveCounterpartyInvitationCommunicationOutcome,
  invitationOutcomeScheduleOf,
  nextInvitationOutcomeAskAt,
  observeCounterpartyInvitationCommunicationOutcomeWorker,
} from '../../src/workers/observe-counterparty-invitation-communication-outcome.worker.ts';

/**
 * #1405 INV-COM-12 (HR-12): the owner's observer of what became of an invitation's Communication Request. The
 * Communications outcome feed and the owner's company scopes are labelled doubles; the recorder routine is exercised against
 * Postgres in the integration suite. Every value is FICTIONAL.
 */

const TENANT = '7e000000-0000-4000-8000-0000000001e1';
const OTHER_TENANT = '7e000000-0000-4000-8000-0000000001e2';
const LEGAL_ENTITY = '7e000000-0000-4000-8000-0000000001e3';
const OTHER_LEGAL_ENTITY = '7e000000-0000-4000-8000-0000000001e8';
const INVITATION = '7e000000-0000-4000-8000-0000000001e4';
const PROOF = '7e000000-0000-4000-8000-0000000001e6';
const COMPOSITION = 'b'.repeat(64);
const ISSUED_AT = '2026-11-22T10:00:00.000Z';
const EXPIRES_AT = '2026-11-29T10:00:00.000Z';
const ISSUED_MS = Date.parse(ISSUED_AT);
const PROMPT_END_MS = ISSUED_MS + INVITATION_OUTCOME_PROMPT_PHASE_MS;
const DAY_MS = 24 * 60 * 60_000;
const STOP_MS = Date.parse(EXPIRES_AT) + INVITATION_OUTCOME_GRACE_AFTER_EXPIRY_MS;
const OUTCOME_WORKER = 'commerce.customer-context.observe-counterparty-invitation-communication-outcome';
const OBSERVATION_TOPIC = 'commerce.customer-context.counterparty-invitation-communication-observation-requested.v1';
const REQUESTED_TOPIC = 'commerce.customer-context.counterparty-invitation-communication-requested.v1';

const reference: ProofDeliveryReference = {
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: '7e000000-0000-4000-8000-0000000001e7',
    resourceType: 'party.registry.counterparty',
    tenantId: TENANT,
  },
  expiresAt: EXPIRES_AT,
  invitationRef: {
    moduleId: 'commerce.customer-context',
    resourceId: INVITATION,
    resourceType: 'commerce.customer-context.counterparty-access-invitation',
    tenantId: TENANT,
  },
  issueActionInvocationId: '7e000000-0000-4000-8000-0000000001e5',
  issuedAt: ISSUED_AT,
  legalEntityId: LEGAL_ENTITY,
  proofReference: PROOF,
};

// this invitation's own steps: the base steps moved by the offset its proof fixes
const { lateStepMs: LATE_STEP_MS, promptStepMs: PROMPT_STEP_MS } = Option.getOrThrow(
  invitationOutcomeScheduleOf(reference),
);

const outcomeDelivery = (overrides: Partial<OutboxWorkerHandlerContext> = {}): OutboxWorkerHandlerContext => ({
  attemptNumber: 1,
  claimId: 'claim:invitation-outcome',
  compositionRevision: COMPOSITION,
  consumerModuleKey: 'commerce.customer-context',
  deliveryId: 'delivery:invitation-outcome',
  domainEventId: 'event:invitation-outcome',
  messageId: 'message:invitation-outcome',
  producerModuleKey: 'commerce.customer-context',
  tenantId: TENANT,
  tenantSequenceNo: 1n,
  topic: OBSERVATION_TOPIC,
  workerKey: OUTCOME_WORKER,
  ...overrides,
});

const feedOf = (
  requiredOutcome: CommunicationOutcomeFeed['requiredOutcome'],
  messages: readonly { readonly reason?: string; readonly status: string }[] = [],
  extra: { readonly noMessageReason?: string; readonly unresolvedSlots?: readonly { reason: string }[] } = {},
): CommunicationOutcomeFeed =>
  Schema.decodeUnknownSync(CommunicationOutcomeFeedSchema)({
    decisionId: '7e000000-0000-4000-8000-0000000002a1',
    messages: messages.map((message, index) => ({
      attention: message.status === 'FAILED' ? 'FAILURE' : 'IN_PROGRESS',
      intentId: `7e000000-0000-4000-8000-00000000030${index}`,
      recipientRef: {
        moduleId: 'party.registry',
        resourceId: '7e000000-0000-4000-8000-0000000002a2',
        resourceType: 'party.registry.person',
      },
      slotKey: 'invitee',
      ...message,
    })),
    noMessageReason: extra.noMessageReason,
    partial: false,
    requestId: '7e000000-0000-4000-8000-0000000002a3',
    requiredOutcome,
    sourceImpact: 'SOURCE_OWNER_DECIDES',
    unresolvedSlots: (extra.unresolvedSlots ?? []).map(({ reason }) => ({ reason, slotKey: 'invitee' })),
  });

interface Recorded {
  readonly legalEntityId: string;
  readonly values: readonly unknown[];
}

/** What the owner's store does on one visit: answer, fail inside the routine, or fail to open a company scope at all. */
const StoreOutageSchema = Schema.Literals(['NONE', 'ROUTINE', 'SCOPE_INVALID', 'SCOPE_UNAVAILABLE']);
type StoreOutage = typeof StoreOutageSchema.Type;

const routineUnavailable = () =>
  new ScopedRoutineInvocationError({
    code: 'scoped_routine_invocation_failed',
    constraint: Option.none(),
    ownerModuleKey: 'commerce.customer-context',
    postgresCode: Option.none(),
    reason: 'FICTIONAL unavailable routine',
    routineKey: 'record_invitation_communication_outcome',
  });

const scopeFailure = (code: 'outbox_worker_scope_context_invalid' | 'outbox_worker_scope_unavailable') =>
  new OutboxWorkerLegalEntityScopeError({
    code,
    reason: 'FICTIONAL scope failure',
    retryable: code === 'outbox_worker_scope_unavailable',
  });

/**
 * One scope per company the worker is entitled to; a routine call is recorded with the company it ran in. `outage` is asked
 * once per visit, so a test can script the store failing on some visits and answering on others.
 */
const fanoutDouble = (
  legalEntityIds: readonly string[] = [LEGAL_ENTITY],
  routineRow: 'NOT_FOUND' | 'RECORDED' = 'RECORDED',
  outage: () => StoreOutage = () => 'NONE',
) => {
  const recorded: Recorded[] = [];
  const invokerFor = (legalEntityId: string, failing: boolean): OutboxWorkerLegalEntityScope['routineInvoker'] => ({
    invoke: (routine, values) => {
      if (failing) {
        return Effect.fail(routineUnavailable());
      }
      recorded.push({ legalEntityId, values });
      return Schema.decodeUnknownEffect(routine.resultSchema)({ operation_outcome: routineRow }).pipe(
        Effect.map((row) => [row]),
        Effect.orDie,
      );
    },
  });
  const service: OutboxWorkerLegalEntityScopeFanoutService = {
    forEachScope: (workerContext, observe) => {
      const visit = outage();
      if (visit === 'SCOPE_INVALID') {
        return Effect.fail(scopeFailure('outbox_worker_scope_context_invalid'));
      }
      if (visit === 'SCOPE_UNAVAILABLE') {
        return Effect.fail(scopeFailure('outbox_worker_scope_unavailable'));
      }
      return Effect.forEach(
        legalEntityIds,
        (legalEntityId) =>
          observe({
            completionPublisher: {
              publish: () => Effect.die(new Error('The outcome observer publishes no completion event')),
            },
            legalEntityId,
            routineInvoker: invokerFor(legalEntityId, visit === 'ROUTINE'),
            tenantId: workerContext.tenantId,
          }),
        { concurrency: 1, discard: true },
      );
    },
  };
  return { recorded, service };
};

const gatewayDouble = (
  answer: () => Effect.Effect<
    Option.Option<CommunicationOutcomeFeed>,
    InvitationCommunicationOutcomeUnavailable
  > = () => Effect.succeed(Option.none()),
) => {
  const asked: { legalEntityId: string; question: CommunicationOutcomeFeedRequest }[] = [];
  return {
    asked,
    service: {
      ask: (question: CommunicationOutcomeFeedRequest, legalEntityId: string) => {
        asked.push({ legalEntityId, question });
        return answer();
      },
    },
  };
};

const observe = (
  gateway: ReturnType<typeof gatewayDouble>,
  fanout: ReturnType<typeof fanoutDouble>,
  context: OutboxWorkerHandlerContext = outcomeDelivery(),
  delivery: ProofDeliveryReference = reference,
) =>
  handleObserveCounterpartyInvitationCommunicationOutcome({ delivery }, context).pipe(
    Effect.provideService(InvitationCommunicationOutcomeGateway, gateway.service),
    Effect.provideService(OutboxWorkerLegalEntityScopeFanout, fanout.service),
  );

const deferredWakeOf = (
  failure: ObserveCounterpartyInvitationCommunicationOutcomeRejected | OutboxWorkerDeferred,
): number | undefined => (Schema.is(OutboxWorkerDeferred)(failure) ? failure.wakeAtMs : undefined);

describe('the owner reading of the Communications outcome feed', () => {
  it('reads each required outcome as the owner outcome it proves, and nothing more', () => {
    const cases: readonly [CommunicationOutcomeFeed, string][] = [
      [feedOf('NO_FAILURE', [{ status: 'PROVIDER_ACCEPTED' }]), 'SENT'],
      [feedOf('NOT_REQUIRED', [], { noMessageReason: 'TYPE_OPTIONAL' }), 'NOT_SENT'],
      [feedOf('REQUIREDNESS_UNKNOWN'), 'NOT_SENT'],
      [feedOf('SOURCE_STALE'), 'NOT_SENT'],
      // a provider refusal Communications halted (the invitation type has no recovery rule)
      [feedOf('FAILED', [{ reason: 'NO_RECOVERY_RULE', status: 'FAILED' }]), 'FAILED'],
      // a permanent bounce after acceptance: Communications records no recovery for it, so it never carries a reason
      [feedOf('FAILED', [{ status: 'FAILED' }]), 'FAILED'],
      [feedOf('FAILED', [{ reason: 'SUPPRESSED_BY_PREFERENCE', status: 'SUPPRESSED' }]), 'NOT_SENT'],
      [feedOf('UNKNOWN', [{ status: 'INDETERMINATE' }]), 'UNCERTAIN'],
      [feedOf('IN_PROGRESS', [{ status: 'PREPARED' }]), 'PENDING'],
      [feedOf('NEEDS_REEVALUATION', [{ status: 'HELD_UNPROVEN' }]), 'PENDING'],
    ];
    for (const [feed, outcome] of cases) {
      expect(invitationCommunicationObservationOf(Option.some(feed)).outcome).toBe(outcome);
    }
  });

  it('reads no request as NOT_SUBMITTED, a fact and never an outage', () => {
    expect(invitationCommunicationObservationOf(Option.none())).toStrictEqual({
      codes: [],
      final: false,
      outcome: 'NOT_SUBMITTED',
    });
  });

  it('keeps only the closed codes of the feed, once each and at most 32', () => {
    const observation = invitationCommunicationObservationOf(
      Option.some(
        feedOf('FAILED', [{ reason: 'NO_RECOVERY_RULE', status: 'FAILED' }, { status: 'PROVIDER_ACCEPTED' }], {
          unresolvedSlots: [{ reason: 'NO_ADDRESS' }, { reason: 'NO_ADDRESS' }],
        }),
      ),
    );
    expect(observation.codes).toStrictEqual(['NO_ADDRESS', 'NO_RECOVERY_RULE', 'PROVIDER_ACCEPTED']);
    const many = feedOf('IN_PROGRESS', [], {
      unresolvedSlots: Array.from({ length: 40 }, (_unused, index) => ({ reason: `SLOT_${index}` })),
    });
    expect(invitationCommunicationObservationOf(Option.some(many)).codes).toHaveLength(32);
  });

  it('is final only on a failure, a not-sent decision or a delivery of every message', () => {
    const cases: readonly [CommunicationOutcomeFeed, boolean][] = [
      [feedOf('FAILED', [{ reason: 'NO_RECOVERY_RULE', status: 'FAILED' }]), true],
      // the invitation type has no recovery rule: no proven failure of its message is ever continued
      [feedOf('FAILED', [{ status: 'FAILED' }]), true],
      [feedOf('NOT_REQUIRED', [], { noMessageReason: 'TYPE_OPTIONAL' }), true],
      [feedOf('NO_FAILURE', [{ status: 'DELIVERED' }]), true],
      // a provider acceptance can still bounce, so it is observed on
      [feedOf('NO_FAILURE', [{ status: 'PROVIDER_ACCEPTED' }]), false],
      [feedOf('NO_FAILURE', [{ status: 'DELIVERED' }, { status: 'PROVIDER_ACCEPTED' }]), false],
      [feedOf('NO_FAILURE'), false],
      [feedOf('UNKNOWN', [{ status: 'INDETERMINATE' }]), false],
      [feedOf('IN_PROGRESS', [{ status: 'PREPARED' }]), false],
    ];
    for (const [feed, final] of cases) {
      expect(invitationCommunicationObservationOf(Option.some(feed)).final).toBe(final);
    }
  });

  it.effect('asks about exactly the request the source worker submitted', () =>
    Effect.gen(function* asks() {
      const question = yield* invitationCommunicationOutcomeQuestion(reference);
      const request = yield* counterpartyInvitationCommunicationRequest(reference);
      expect(question.occurrence).toStrictEqual({
        occurrenceId: request.occurrence.occurrenceId,
        revision: request.occurrence.revision,
      });
      expect(question.occurrence.occurrenceId).toBe(PROOF);
      expect(question.purpose).toBe(request.purpose);
      expect(question.scope?.counterpartyRef).toStrictEqual(request.scope.counterpartyRef);
    }),
  );
});

describe('the invitation outcome observer', () => {
  it.effect('records a settled outcome in the invitation company only and ends the delivery', () =>
    Effect.gen(function* settles() {
      yield* TestClock.setTime(ISSUED_MS + 60_000);
      const gateway = gatewayDouble(() =>
        Effect.succeed(Option.some(feedOf('FAILED', [{ reason: 'NO_RECOVERY_RULE', status: 'FAILED' }]))),
      );
      const fanout = fanoutDouble([OTHER_LEGAL_ENTITY, LEGAL_ENTITY]);
      yield* observe(gateway, fanout);
      expect(gateway.asked.map(({ legalEntityId }) => legalEntityId)).toStrictEqual([LEGAL_ENTITY]);
      expect(fanout.recorded).toStrictEqual([
        { legalEntityId: LEGAL_ENTITY, values: [INVITATION, PROOF, 'FAILED', 'NO_RECOVERY_RULE'] },
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('records a provider-accepted request as SENT and keeps observing it, for it may still bounce', () =>
    Effect.gen(function* sent() {
      yield* TestClock.setTime(ISSUED_MS + 60_000);
      const fanout = fanoutDouble();
      const failure = yield* observe(
        gatewayDouble(() => Effect.succeed(Option.some(feedOf('NO_FAILURE', [{ status: 'PROVIDER_ACCEPTED' }])))),
        fanout,
      ).pipe(Effect.flip);
      expect(deferredWakeOf(failure)).toBe(ISSUED_MS + 60_000 + PROMPT_STEP_MS);
      expect(fanout.recorded).toStrictEqual([
        { legalEntityId: LEGAL_ENTITY, values: [INVITATION, PROOF, 'SENT', 'PROVIDER_ACCEPTED'] },
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('records a delivered request as SENT and ends the delivery', () =>
    Effect.gen(function* delivered() {
      yield* TestClock.setTime(ISSUED_MS + 2 * 60 * 60_000);
      const fanout = fanoutDouble();
      yield* observe(
        gatewayDouble(() => Effect.succeed(Option.some(feedOf('NO_FAILURE', [{ status: 'DELIVERED' }])))),
        fanout,
      );
      expect(fanout.recorded).toStrictEqual([
        { legalEntityId: LEGAL_ENTITY, values: [INVITATION, PROOF, 'SENT', 'DELIVERED'] },
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('asks every prompt step in the first 15 minutes and every late step after them', () =>
    Effect.gen(function* cadence() {
      const fanout = fanoutDouble();
      const gateway = gatewayDouble(() => Effect.succeed(Option.none()));
      yield* TestClock.setTime(ISSUED_MS + 60_000);
      const early = yield* observe(gateway, fanout).pipe(Effect.flip);
      expect(deferredWakeOf(early)).toBe(ISSUED_MS + 60_000 + PROMPT_STEP_MS);
      expect(fanout.recorded).toStrictEqual([
        { legalEntityId: LEGAL_ENTITY, values: [INVITATION, PROOF, 'NOT_SUBMITTED', null] },
      ]);

      yield* TestClock.setTime(PROMPT_END_MS - 1000);
      const lastPrompt = yield* observe(gateway, fanout).pipe(Effect.flip);
      expect(deferredWakeOf(lastPrompt)).toBe(PROMPT_END_MS - 1000 + PROMPT_STEP_MS);

      yield* TestClock.setTime(PROMPT_END_MS);
      const late = yield* observe(gateway, fanout).pipe(Effect.flip);
      expect(deferredWakeOf(late)).toBe(PROMPT_END_MS + LATE_STEP_MS);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('reaches the owner with a bounce that comes days after the provider accepted the request', () =>
    Effect.gen(function* lateFailure() {
      const fanout = fanoutDouble();
      let feed = feedOf('NO_FAILURE', [{ status: 'PROVIDER_ACCEPTED' }]);
      const gateway = gatewayDouble(() => Effect.succeed(Option.some(feed)));

      // accepted within the prompt phase, still accepted an hour later: each reading is recorded and asked again hourly
      yield* TestClock.setTime(ISSUED_MS + 2 * 60_000);
      expect(deferredWakeOf(yield* observe(gateway, fanout).pipe(Effect.flip))).toBe(
        ISSUED_MS + 2 * 60_000 + PROMPT_STEP_MS,
      );
      const twoDaysLater = ISSUED_MS + 2 * 24 * 60 * 60_000;
      yield* TestClock.setTime(twoDaysLater);
      expect(deferredWakeOf(yield* observe(gateway, fanout).pipe(Effect.flip))).toBe(twoDaysLater + LATE_STEP_MS);

      // the provider later proves the bounce: the owner records FAILED and the observation ends
      // as Communications publishes it: FAILED with no reason, for nothing is recovered after an acceptance
      feed = feedOf('FAILED', [{ status: 'FAILED' }]);
      yield* TestClock.setTime(twoDaysLater + LATE_STEP_MS);
      yield* observe(gateway, fanout);
      expect(fanout.recorded.map(({ values }) => values[2])).toStrictEqual(['SENT', 'SENT', 'FAILED']);
      expect(fanout.recorded.at(-1)).toStrictEqual({
        legalEntityId: LEGAL_ENTITY,
        values: [INVITATION, PROOF, 'FAILED', 'FAILED'],
      });
      expect(gateway.asked).toHaveLength(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('never asks past one grace after the invitation expired', () =>
    Effect.gen(function* lastStep() {
      yield* TestClock.setTime(STOP_MS - 10 * 60_000);
      const failure = yield* observe(
        gatewayDouble(() => Effect.succeed(Option.some(feedOf('NO_FAILURE', [{ status: 'PROVIDER_ACCEPTED' }])))),
        fanoutDouble(),
      ).pipe(Effect.flip);
      expect(deferredWakeOf(failure)).toBe(STOP_MS);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('stops at the hard stop, keeping the last reading, even while the request is only accepted', () =>
    Effect.gen(function* stops() {
      for (const now of [STOP_MS, STOP_MS + 1]) {
        yield* TestClock.setTime(now);
        const fanout = fanoutDouble();
        yield* observe(
          gatewayDouble(() => Effect.succeed(Option.some(feedOf('NO_FAILURE', [{ status: 'PROVIDER_ACCEPTED' }])))),
          fanout,
        );
        expect(fanout.recorded).toStrictEqual([
          { legalEntityId: LEGAL_ENTITY, values: [INVITATION, PROOF, 'SENT', 'PROVIDER_ACCEPTED'] },
        ]);
      }
      // an unavailable Communications at the hard stop also ends the delivery, recording nothing
      const fanout = fanoutDouble();
      yield* observe(
        gatewayDouble(() =>
          Effect.fail(new InvitationCommunicationOutcomeUnavailable({ reason: 'OUTCOME_UNAVAILABLE' })),
        ),
        fanout,
      );
      expect(fanout.recorded).toStrictEqual([]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    'records why nothing was sent when no request reached Communications before the hard stop (an outage outlasting it)',
    () =>
      Effect.gen(function* notSubmittedByExpiry() {
        // the source hop waited on an owner outage for the invitation's whole life: Communications never held a request
        const fanout = fanoutDouble();
        const gateway = gatewayDouble(() => Effect.succeed(Option.none()));
        yield* TestClock.setTime(STOP_MS - 10 * 60_000);
        yield* observe(gateway, fanout).pipe(Effect.flip);
        yield* TestClock.setTime(STOP_MS);
        yield* observe(gateway, fanout);
        expect(fanout.recorded).toStrictEqual([
          { legalEntityId: LEGAL_ENTITY, values: [INVITATION, PROOF, 'NOT_SUBMITTED', null] },
          { legalEntityId: LEGAL_ENTITY, values: [INVITATION, PROOF, 'NOT_SUBMITTED', 'NOT_SUBMITTED_BY_EXPIRY'] },
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('ends a short-lived invitation one grace after its expiry, never waking at a time already past', () =>
    Effect.gen(function* expiry() {
      const expiresMs = ISSUED_MS + 5 * 60_000;
      const shortLived = { ...reference, expiresAt: new Date(expiresMs).toISOString() };
      const stopMs = expiresMs + INVITATION_OUTCOME_GRACE_AFTER_EXPIRY_MS;
      // Core settles a deferral after the handler returns, and a wake already past by then is a charged failure: so the
      // last ask before the stop is at least one prompt step ahead, even when that is a little past the stop
      for (const before of [30_000, 1]) {
        yield* TestClock.setTime(stopMs - before);
        const failure = yield* observe(gatewayDouble(), fanoutDouble(), outcomeDelivery(), shortLived).pipe(
          Effect.flip,
        );
        expect(deferredWakeOf(failure)).toBe(stopMs - before + INVITATION_OUTCOME_PROMPT_STEP_MS);
      }
      // the wake past the stop asks once more, records it and ends
      yield* TestClock.setTime(stopMs - 1 + INVITATION_OUTCOME_PROMPT_STEP_MS);
      const fanout = fanoutDouble();
      yield* observe(gatewayDouble(), fanout, outcomeDelivery(), shortLived);
      expect(fanout.recorded).toHaveLength(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    'keeps observing through more transient store and scope failures than the retry budget, until the final reading',
    () =>
      Effect.gen(function* spreadOutages() {
        let feed = feedOf('NO_FAILURE', [{ status: 'PROVIDER_ACCEPTED' }]);
        const gateway = gatewayDouble(() => Effect.succeed(Option.some(feed)));
        // the routine fails, then the company scope cannot be opened, again and again over the invitation's week
        const outages: StoreOutage[] = [
          'ROUTINE',
          'SCOPE_UNAVAILABLE',
          'ROUTINE',
          'SCOPE_UNAVAILABLE',
          'ROUTINE',
          'ROUTINE',
        ];
        let visit = 0;
        const fanout = fanoutDouble([OTHER_LEGAL_ENTITY, LEGAL_ENTITY], 'RECORDED', () => outages[visit] ?? 'NONE');
        const asks = [
          ISSUED_MS + 60_000,
          ...outages.slice(1).map((_outage, index) => ISSUED_MS + (index + 1) * DAY_MS),
        ];
        for (const now of asks) {
          yield* TestClock.setTime(now);
          const failure = yield* observe(gateway, fanout).pipe(Effect.flip);
          // each is a deferral on the cadence, which Core never charges to the retry budget, never a rejection
          const step = now < ISSUED_MS + INVITATION_OUTCOME_PROMPT_PHASE_MS ? PROMPT_STEP_MS : LATE_STEP_MS;
          expect(deferredWakeOf(failure)).toBe(now + step);
          visit += 1;
        }
        expect(fanout.recorded).toStrictEqual([]);

        // a final reading whose record fails is asked again, never taken as the end
        feed = feedOf('FAILED', [{ status: 'FAILED' }]);
        const lastOutage = ISSUED_MS + 6 * DAY_MS;
        outages.push('ROUTINE');
        yield* TestClock.setTime(lastOutage);
        expect(deferredWakeOf(yield* observe(gateway, fanout).pipe(Effect.flip))).toBe(lastOutage + LATE_STEP_MS);
        visit += 1;

        // the store answers again: the bounce is recorded in the invitation's company and the observation ends
        yield* TestClock.setTime(lastOutage + LATE_STEP_MS);
        yield* observe(gateway, fanout);
        expect(fanout.recorded).toStrictEqual([
          { legalEntityId: LEGAL_ENTITY, values: [INVITATION, PROOF, 'FAILED', 'FAILED'] },
        ]);
        expect(visit).toBeGreaterThan(OUTBOX_WORKER_GENERATED_DEFAULTS.retryPolicy.maxAttempts);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('ends at the hard stop even while the store is failing, keeping the last reading', () =>
    Effect.gen(function* stopsInOutage() {
      yield* TestClock.setTime(STOP_MS);
      for (const outage of ['ROUTINE', 'SCOPE_UNAVAILABLE'] as const) {
        const fanout = fanoutDouble([LEGAL_ENTITY], 'RECORDED', () => outage);
        yield* observe(
          gatewayDouble(() => Effect.succeed(Option.some(feedOf('NO_FAILURE', [{ status: 'PROVIDER_ACCEPTED' }])))),
          fanout,
        );
        expect(fanout.recorded).toStrictEqual([]);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('refuses a Core scope it cannot verify, and an invitation company it never visits', () =>
    Effect.gen(function* refusesScope() {
      yield* TestClock.setTime(ISSUED_MS + 60_000);
      const answer = gatewayDouble(() =>
        Effect.succeed(Option.some(feedOf('NO_FAILURE', [{ status: 'PROVIDER_ACCEPTED' }]))),
      );
      const invalid = yield* observe(
        answer,
        fanoutDouble([LEGAL_ENTITY], 'RECORDED', () => 'SCOPE_INVALID'),
      ).pipe(Effect.flip);
      expect(invalid).toMatchObject({ code: 'WORKER_CONTEXT_INVALID', retryable: false });
      // Core visited every company of the Tenant, and none is the invitation's: nothing is recorded, and it is no outage
      const elsewhere = fanoutDouble([OTHER_LEGAL_ENTITY]);
      const unvisited = yield* observe(answer, elsewhere).pipe(Effect.flip);
      expect(unvisited).toMatchObject({ code: 'INVITATION_COMPANY_NOT_IN_SCOPE', retryable: false });
      expect(elsewhere.recorded).toStrictEqual([]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('records nothing while Communications is unavailable and asks again within the window', () =>
    Effect.gen(function* unavailable() {
      yield* TestClock.setTime(ISSUED_MS);
      const fanout = fanoutDouble();
      for (const reason of ['NOT_CONFIGURED', 'OUTCOME_UNAVAILABLE'] as const) {
        const failure = yield* observe(
          gatewayDouble(() => Effect.fail(new InvitationCommunicationOutcomeUnavailable({ reason }))),
          fanout,
        ).pipe(Effect.flip);
        expect(deferredWakeOf(failure)).toBe(ISSUED_MS + PROMPT_STEP_MS);
      }
      expect(fanout.recorded).toStrictEqual([]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('gives up a feed Read that never answers well within the lease, and asks again on the cadence', () =>
    Effect.gen(function* hangs() {
      yield* TestClock.setTime(ISSUED_MS + 60_000);
      const fanout = fanoutDouble();
      const fiber = yield* observe(
        gatewayDouble(() => Effect.never),
        fanout,
      ).pipe(Effect.flip, Effect.forkChild);
      // still waiting just before the bound: the ask, not the delivery, is what ends
      yield* TestClock.adjust(INVITATION_OUTCOME_ASK_TIMEOUT_MS - 1);
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      const failure = yield* Fiber.join(fiber);
      // a timed-out ask is an unavailable Communications: nothing recorded, the normal deferral, no charged attempt
      expect(deferredWakeOf(failure)).toBe(ISSUED_MS + 60_000 + INVITATION_OUTCOME_ASK_TIMEOUT_MS + PROMPT_STEP_MS);
      expect(fanout.recorded).toStrictEqual([]);
      // the bound leaves most of the lease for the record and the settlement
      expect(INVITATION_OUTCOME_ASK_TIMEOUT_MS).toBeLessThanOrEqual(
        observeCounterpartyInvitationCommunicationOutcomeWorker.descriptor.leaseDurationMs / 3,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('refuses a delivery that is not its own, before asking anybody', () =>
    Effect.gen(function* refuses() {
      yield* TestClock.setTime(ISSUED_MS);
      const contexts = [
        outcomeDelivery({
          workerKey: 'commerce.customer-context.submit-counterparty-invitation-communication-request',
        }),
        outcomeDelivery({ topic: 'commerce.customer-context.counterparty-invitation-delivery-requested.v1' }),
        // the request message holds completion debt; the observer never holds a delivery of it
        outcomeDelivery({ topic: REQUESTED_TOPIC }),
        outcomeDelivery({ tenantId: OTHER_TENANT }),
        outcomeDelivery({ consumerModuleKey: 'communications.core' }),
      ];
      const gateway = gatewayDouble();
      const fanout = fanoutDouble();
      for (const context of contexts) {
        const failure = yield* observe(gateway, fanout, context).pipe(Effect.flip);
        expect(Schema.is(ObserveCounterpartyInvitationCommunicationOutcomeRejected)(failure)).toBe(true);
        expect(failure).toMatchObject({ code: 'WORKER_CONTEXT_INVALID', retryable: false });
      }
      expect(gateway.asked).toStrictEqual([]);
      expect(fanout.recorded).toStrictEqual([]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('treats a proof its company does not hold as a warning, not a failure', () =>
    Effect.gen(function* missing() {
      yield* TestClock.setTime(ISSUED_MS);
      const fanout = fanoutDouble([LEGAL_ENTITY], 'NOT_FOUND');
      yield* observe(
        gatewayDouble(() => Effect.succeed(Option.some(feedOf('SOURCE_STALE')))),
        fanout,
      );
      expect(fanout.recorded).toHaveLength(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it('spreads invitations issued together, each wake 60 s to 1 h ahead and at most 60 s past the hard stop', () => {
    // one batch: 200 invitations issued and expiring at the same moments, their proofs differing only in the last digits
    const batch = Array.from({ length: 200 }, (_proof, index) =>
      Option.getOrThrow(
        invitationOutcomeScheduleOf({
          ...reference,
          proofReference: `7e000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
        }),
      ),
    );
    const asks = [
      ISSUED_MS,
      ISSUED_MS + 60_000,
      PROMPT_END_MS - 1,
      PROMPT_END_MS,
      ISSUED_MS + 3 * DAY_MS,
      STOP_MS - 2 * INVITATION_OUTCOME_LATE_STEP_MS,
      STOP_MS - INVITATION_OUTCOME_LATE_STEP_MS,
      STOP_MS - INVITATION_OUTCOME_LATE_JITTER_MS,
      STOP_MS - 59_999,
      STOP_MS - 1,
    ];
    for (const schedule of batch) {
      for (const now of asks) {
        const ahead = nextInvitationOutcomeAskAt(schedule, now) - now;
        expect(ahead).toBeGreaterThanOrEqual(INVITATION_OUTCOME_PROMPT_STEP_MS);
        // the late step is the worker's maxDeferralMs (pinned in the next test)
        expect(ahead).toBeLessThanOrEqual(INVITATION_OUTCOME_LATE_STEP_MS);
        expect(now + ahead).toBeLessThanOrEqual(STOP_MS + INVITATION_OUTCOME_PROMPT_STEP_MS);
      }
    }
    // the steps are spread over their whole jitter, so the batch's asks drift apart from the first deferral on
    const promptSteps = batch.map(({ promptStepMs }) => promptStepMs);
    const lateSteps = batch.map(({ lateStepMs }) => lateStepMs);
    expect(new Set(promptSteps).size).toBeGreaterThan(190);
    expect(new Set(lateSteps).size).toBeGreaterThan(190);
    expect(Math.max(...promptSteps) - Math.min(...promptSteps)).toBeGreaterThan(
      0.9 * INVITATION_OUTCOME_PROMPT_JITTER_MS,
    );
    expect(Math.max(...lateSteps) - Math.min(...lateSteps)).toBeGreaterThan(0.9 * INVITATION_OUTCOME_LATE_JITTER_MS);
    // and an invitation keeps its own steps on every delivery
    expect(Option.getOrThrow(invitationOutcomeScheduleOf(reference))).toStrictEqual({
      endMs: STOP_MS,
      lateStepMs: LATE_STEP_MS,
      promptStepMs: PROMPT_STEP_MS,
      promptUntilMs: PROMPT_END_MS,
    });
  });

  it('keeps each deferral to one late step, within the Core deferral ceiling', () => {
    const { descriptor } = observeCounterpartyInvitationCommunicationOutcomeWorker;
    expect(descriptor.topic).toBe(OBSERVATION_TOPIC);
    expect(descriptor.maxDeferralMs).toBe(INVITATION_OUTCOME_LATE_STEP_MS);
    expect(descriptor.maxDeferralMs).toBeLessThanOrEqual(90_000_000);
    expect(descriptor.legalEntityScope).toBe('required');
    expect(INVITATION_OUTCOME_PROMPT_STEP_MS).toBe(60_000);
    expect(INVITATION_OUTCOME_PROMPT_PHASE_MS).toBe(15 * 60_000);
    expect(INVITATION_OUTCOME_LATE_STEP_MS).toBe(60 * 60_000);
    expect(INVITATION_OUTCOME_GRACE_AFTER_EXPIRY_MS).toBe(60 * 60_000);
  });
});
