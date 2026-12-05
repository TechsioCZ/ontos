import type {
  OutboxWorkerHandlerContext,
  OutboxWorkerLegalEntityScope,
  OutboxWorkerLegalEntityScopeFanoutService,
} from '@app/core-runtime';
import { OutboxWorkerLegalEntityScopeFanout } from '@app/core-runtime';
import { OutboxWorkerDeferred } from '@app/core-runtime/outbox/worker';
import { Effect, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { CommunicationOutcomeFeedSchema } from '../../packages/communications-contracts/src/communication-history.ts';
import type { CommunicationOutcomeFeed } from '../../packages/communications-contracts/src/communication-history.ts';
import { CommunicationResourceRefSchema } from '../../packages/communications-contracts/src/communication-request.ts';
import type { OutboxPayload as ProofDeliveryReference } from '../../verticals/commerce-customer-context/shared/outbox/commerce-customer-context-counterparty-invitation-delivery-requested-v1.ts';
import { invitationCommunicationObservationOf } from '../../verticals/commerce-customer-context/src/invitation-communications/communication-outcome.ts';
import { InvitationCommunicationOutcomeGateway } from '../../verticals/commerce-customer-context/src/workers/invitation-communication-outcome-gateway.ts';
import type { ObserveCounterpartyInvitationCommunicationOutcomeRejected } from '../../verticals/commerce-customer-context/src/workers/observe-counterparty-invitation-communication-outcome.worker.ts';
import {
  handleObserveCounterpartyInvitationCommunicationOutcome,
  invitationOutcomeScheduleOf,
} from '../../verticals/commerce-customer-context/src/workers/observe-counterparty-invitation-communication-outcome.worker.ts';
import { HistorySlotKeySchema } from '../../verticals/communications/shared/communication-history.ts';
import {
  CommunicationDecisionIdSchema,
  CommunicationRequestIdSchema,
  MessageIntentIdSchema,
} from '../../verticals/communications/shared/communication-intake.ts';
import { counterpartyInvitationType } from '../../verticals/communications/src/domain/catalog/approved-registry.ts';
import { sourceOutcomeFeedOf } from '../../verticals/communications/src/domain/history/source-outcome.ts';
import { summarizeIntent } from '../../verticals/communications/src/domain/history/timeline.ts';
import {
  attempt,
  factsOf,
  observation,
  recovery,
  stop,
} from '../../verticals/communications/tests/unit/support/history-fixtures.ts';

/**
 * #1405 INV-COM-12 (HR-12), cross-owner: the invitation owner's reading of the outcome feed, fed with what Communications
 * really publishes. Each feed is derived by Communications' own history summary and source outcome feed from intent facts,
 * crosses the published contract schema as the wire does, and is read by Customer Context's own reader and observer.
 * Pure: no database, no HTTP. Every value is FICTIONAL.
 */

type IntentFacts = Parameters<typeof factsOf>[0];

const OWNER = 'commerce.customer-context';
const recipientRef = Schema.decodeUnknownSync(CommunicationResourceRefSchema)({
  moduleId: OWNER,
  resourceId: '7e000000-0000-4000-8000-0000000003a3',
  resourceType: 'commerce.customer-context.counterparty-invitation-recipient',
});

/**
 * The feed Communications publishes about the invitation's one required message, as it arrives over the wire. The decision
 * and the intent carry no closed reason of their own (`reasons` stays empty), as for an invitation that was handed off.
 */
const publishedFeedOf = (
  facts: IntentFacts,
  reasons: { readonly decision?: string; readonly intent?: string } = {},
): CommunicationOutcomeFeed => {
  const feed = sourceOutcomeFeedOf({
    decision: {
      decisionId: CommunicationDecisionIdSchema.make('7e000000-0000-4000-8000-0000000003a1'),
      noMessageReason: reasons.decision,
      outcome: 'MESSAGE_INTENTS',
      requiredness: counterpartyInvitationType.requiredness,
      unresolvedSlots: [],
    },
    intents: [
      {
        intentId: MessageIntentIdSchema.make('7e000000-0000-4000-8000-0000000003a2'),
        reason: reasons.intent,
        recipientRef,
        slotKey: HistorySlotKeySchema.make('invitee'),
        summary: summarizeIntent(factsOf(facts)),
      },
    ],
    requestId: CommunicationRequestIdSchema.make('7e000000-0000-4000-8000-0000000003a4'),
  });
  return Schema.decodeUnknownSync(CommunicationOutcomeFeedSchema)(
    Schema.encodeSync(CommunicationOutcomeFeedSchema)(feed),
  );
};

const ACCEPTED = attempt('ACCEPTED');
const readingOf = (facts: IntentFacts) => {
  const { codes, final, outcome } = invitationCommunicationObservationOf(Option.some(publishedFeedOf(facts)));
  return { codes, final, outcome };
};

describe('the invitation owner reads what Communications really publishes', () => {
  it('rests on an invitation type that is required and has no recovery rule', () => {
    expect(counterpartyInvitationType.requiredness).toBe('REQUIRED');
    expect(counterpartyInvitationType.recovery).toBeUndefined();
  });

  it('reads a permanent bounce after the provider accepted the message as a final FAILED', () => {
    const bounced = {
      attempts: [ACCEPTED],
      observations: [observation('DELIVERY_FAILED', { failureClass: 'BOUNCED_PERMANENT', observed: 9 })],
    };
    // the fact the reading rests on: Communications publishes the bounce as a FAILED message with no reason
    const published = publishedFeedOf(bounced);
    expect(published).toMatchObject({
      messages: [{ attention: 'FAILURE', status: 'FAILED' }],
      requiredOutcome: 'FAILED',
    });
    expect(published.messages[0]?.reason).toBeUndefined();
    expect(readingOf(bounced)).toStrictEqual({ codes: ['FAILED'], final: true, outcome: 'FAILED' });
    const dropped = {
      attempts: [ACCEPTED],
      observations: [observation('DELIVERY_FAILED', { failureClass: 'DROPPED_BY_PROVIDER', observed: 9 })],
    };
    expect(readingOf(dropped)).toMatchObject({ final: true, outcome: 'FAILED' });
  });

  it('reads a provider refusal as a final FAILED, before and after Communications halted its recovery', () => {
    const refused = { attempts: [attempt('REJECTED')] };
    expect(readingOf(refused)).toMatchObject({ final: true, outcome: 'FAILED' });
    expect(
      readingOf({ ...refused, recoveries: [recovery({ code: 'NO_RECOVERY_RULE', outcome: 'HALTED' })] }),
    ).toStrictEqual({ codes: ['NO_RECOVERY_RULE'], final: true, outcome: 'FAILED' });
  });

  it('keeps observing an accepted, a soft-bounced and a prepared message, and ends on a delivery', () => {
    expect(readingOf({ attempts: [ACCEPTED] })).toStrictEqual({
      codes: ['PROVIDER_ACCEPTED'],
      final: false,
      outcome: 'SENT',
    });
    expect(
      readingOf({
        attempts: [ACCEPTED],
        observations: [observation('DELIVERY_FAILED', { failureClass: 'BOUNCED_TRANSIENT', observed: 9 })],
      }),
    ).toMatchObject({ final: false, outcome: 'UNCERTAIN' });
    // an intent still waiting for its handoff, and a handoff that began without an answer yet
    expect(readingOf({})).toMatchObject({ final: false, outcome: 'PENDING' });
    expect(readingOf({ attempts: [attempt('PREPARED')] })).toMatchObject({ final: false, outcome: 'UNCERTAIN' });
    expect(
      readingOf({ attempts: [ACCEPTED], observations: [observation('DELIVERY_PROVEN', { observed: 9 })] }),
    ).toStrictEqual({ codes: ['DELIVERED'], final: true, outcome: 'SENT' });
  });

  it('reads a proven Privacy stop as a final NOT_SENT', () => {
    expect(readingOf({ intentStatus: 'SUPPRESSED', reason: 'PRIVACY_NOT_ALLOWED', stops: [stop()] })).toMatchObject({
      final: true,
      outcome: 'NOT_SENT',
    });
  });
});

const TENANT = '7e000000-0000-4000-8000-0000000003b1';
const LEGAL_ENTITY = '7e000000-0000-4000-8000-0000000003b2';
const INVITATION = '7e000000-0000-4000-8000-0000000003b3';
const PROOF = '7e000000-0000-4000-8000-0000000003b4';
const ISSUED_AT = '2026-11-22T10:00:00.000Z';
const ISSUED_MS = Date.parse(ISSUED_AT);

const reference: ProofDeliveryReference = {
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: '7e000000-0000-4000-8000-0000000003b5',
    resourceType: 'party.registry.counterparty',
    tenantId: TENANT,
  },
  expiresAt: '2026-11-29T10:00:00.000Z',
  invitationRef: {
    moduleId: OWNER,
    resourceId: INVITATION,
    resourceType: 'commerce.customer-context.counterparty-access-invitation',
    tenantId: TENANT,
  },
  issueActionInvocationId: '7e000000-0000-4000-8000-0000000003b6',
  issuedAt: ISSUED_AT,
  legalEntityId: LEGAL_ENTITY,
  proofReference: PROOF,
};

// this invitation's own steps (the base steps moved by the offset its proof fixes)
const { lateStepMs, promptStepMs } = Option.getOrThrow(invitationOutcomeScheduleOf(reference));

const delivery: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: 'claim:invitation-outcome-reading',
  compositionRevision: 'c'.repeat(64),
  consumerModuleKey: OWNER,
  deliveryId: 'delivery:invitation-outcome-reading',
  domainEventId: 'event:invitation-outcome-reading',
  messageId: 'message:invitation-outcome-reading',
  producerModuleKey: OWNER,
  tenantId: TENANT,
  tenantSequenceNo: 1n,
  topic: 'commerce.customer-context.counterparty-invitation-communication-observation-requested.v1',
  workerKey: 'commerce.customer-context.observe-counterparty-invitation-communication-outcome',
};

const wakeOf = (
  failure: ObserveCounterpartyInvitationCommunicationOutcomeRejected | OutboxWorkerDeferred,
): number | undefined => (Schema.is(OutboxWorkerDeferred)(failure) ? failure.wakeAtMs : undefined);

describe('the invitation outcome observer over what Communications really publishes', () => {
  it.effect('records the bounce that comes days after the acceptance, and only then ends', () =>
    Effect.gen(function* lateBounce() {
      const recorded: unknown[][] = [];
      const scope = (tenantId: string): OutboxWorkerLegalEntityScope => ({
        completionPublisher: { publish: () => Effect.die('The outcome observer publishes no completion event') },
        legalEntityId: LEGAL_ENTITY,
        routineInvoker: {
          invoke: (routine, values) => {
            recorded.push([...values]);
            return Schema.decodeUnknownEffect(routine.resultSchema)({ operation_outcome: 'RECORDED' }).pipe(
              Effect.map((row) => [row]),
              Effect.orDie,
            );
          },
        },
        tenantId,
      });
      const fanout: OutboxWorkerLegalEntityScopeFanoutService = {
        forEachScope: (context, visit) => visit(scope(context.tenantId)),
      };
      let facts: IntentFacts = { attempts: [ACCEPTED] };
      const observeOnce = handleObserveCounterpartyInvitationCommunicationOutcome(
        { delivery: reference },
        delivery,
      ).pipe(
        Effect.provideService(InvitationCommunicationOutcomeGateway, {
          ask: () => Effect.sync(() => Option.some(publishedFeedOf(facts))),
        }),
        Effect.provideService(OutboxWorkerLegalEntityScopeFanout, fanout),
      );

      yield* TestClock.setTime(ISSUED_MS + 60_000);
      expect(wakeOf(yield* Effect.flip(observeOnce))).toBe(ISSUED_MS + 60_000 + promptStepMs);
      const threeDaysLater = ISSUED_MS + 3 * 24 * 60 * 60_000;
      yield* TestClock.setTime(threeDaysLater);
      expect(wakeOf(yield* Effect.flip(observeOnce))).toBe(threeDaysLater + lateStepMs);

      facts = {
        attempts: [ACCEPTED],
        observations: [observation('DELIVERY_FAILED', { failureClass: 'BOUNCED_PERMANENT', observed: 9 })],
      };
      yield* TestClock.setTime(threeDaysLater + lateStepMs);
      yield* observeOnce;
      expect(recorded.map((values) => values[2])).toStrictEqual(['SENT', 'SENT', 'FAILED']);
      expect(recorded.at(-1)).toStrictEqual([INVITATION, PROOF, 'FAILED', 'FAILED']);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
