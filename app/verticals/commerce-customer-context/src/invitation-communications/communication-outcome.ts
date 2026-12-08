import type { CommunicationOutcomeFeed } from '@app/communications-contracts/communication-history';
import type { CommunicationOutcomeFeedRequest } from '@app/communications-contracts/communication-outcome-feed';
import { CommunicationOutcomeFeedRequestSchema } from '@app/communications-contracts/communication-outcome-feed';
import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvocationError, ScopedRoutineInvoker } from '@app/core-runtime';
import { Effect, Match, Option, Schema } from 'effect';

import type { OutboxPayload } from '../../shared/outbox/commerce-customer-context-counterparty-invitation-communication-observation-requested-v1.ts';
import { counterpartyInvitationCommunicationRequest } from './communication-request.ts';

/**
 * What the invitation owner (#326) records about the Communication Request of ONE invitation proof (#1405 INV-COM-12,
 * HR-12), read from the `communication-outcome-feed` Communications publishes for a registered source workflow. It is the
 * owner's own reading of Communications' aggregate, never more than the feed proves:
 * - SENT: every required message is at least provider-accepted (NOT delivery);
 * - NOT_SENT: Communications decided that nothing leaves (no message, a stop, a stale source, nothing owed);
 * - FAILED: a required message is proven not sent or not delivered: a provider refusal, or a bounce or drop after the
 *   provider accepted it. The invitation type has no recovery rule, so Communications never continues such a message,
 *   whether or not its recovery evaluation has recorded a code yet; a bounce after acceptance never gets one, because
 *   nothing is recovered after an acceptance;
 * - PENDING: a message is still waiting for its handoff, or is held for a new evaluation;
 * - UNCERTAIN: a provider effect is unknown or its evidence needs reconciliation (reconciled, never resent);
 * - NOT_SUBMITTED: Communications holds no request of this proof (yet).
 * The record changes nothing of the invitation: no rollback, no new proof, no resend.
 */
export const InvitationCommunicationOutcomeSchema = Schema.Literals([
  'FAILED',
  'NOT_SENT',
  'NOT_SUBMITTED',
  'PENDING',
  'SENT',
  'UNCERTAIN',
]);
export type InvitationCommunicationOutcome = typeof InvitationCommunicationOutcomeSchema.Type;

export interface InvitationCommunicationObservation {
  /** The closed codes behind the outcome, at most 32, each a closed code of the feed. */
  readonly codes: readonly string[];
  /**
   * True when no later reading of the feed can change the outcome, so the observer stops: FAILED (never continued for this
   * type), NOT_SENT (Communications decided nothing leaves), or SENT with every message DELIVERED. A message that is only
   * provider-accepted can still bounce, so SENT alone is not final.
   */
  readonly final: boolean;
  readonly outcome: InvitationCommunicationOutcome;
}

/**
 * The closed code the owner records when its observation reaches the hard stop and Communications still holds no request
 * of the proof: a hop waited on an owner outage until the invitation expired, so the message was lost, never refused. It
 * keeps that apart from a proof whose message was never asked for (no record at all).
 */
export const INVITATION_NOT_SUBMITTED_BY_EXPIRY = {
  codes: ['NOT_SUBMITTED_BY_EXPIRY'],
  final: true,
  outcome: 'NOT_SUBMITTED',
} as const satisfies InvitationCommunicationObservation;

const MAX_CODES = 32;
const decodeQuestion = Schema.decodeUnknownEffect(CommunicationOutcomeFeedRequestSchema, { onExcessProperty: 'error' });

/**
 * The feed question of one relayed proof: the same occurrence, purpose and source references as the request the source
 * worker submitted, built by the same function, so the observer can never ask about another request.
 */
export const invitationCommunicationOutcomeQuestion = (
  delivery: OutboxPayload['delivery'],
): Effect.Effect<CommunicationOutcomeFeedRequest, Schema.SchemaError> =>
  counterpartyInvitationCommunicationRequest(delivery).pipe(
    Effect.flatMap(({ occurrence, purpose, scope }) => {
      const references = { counterpartyRef: scope.counterpartyRef };
      return decodeQuestion({
        occurrence: { occurrenceId: occurrence.occurrenceId, revision: occurrence.revision },
        purpose,
        scope: scope.storefrontRef === undefined ? references : { ...references, storefrontRef: scope.storefrontRef },
      });
    }),
  );

const codesOf = (feed: CommunicationOutcomeFeed): readonly string[] => [
  ...new Set([
    ...(feed.noMessageReason === undefined ? [] : [feed.noMessageReason]),
    ...feed.unresolvedSlots.map(({ reason }) => reason),
    ...feed.messages.map(({ reason, status }) => reason ?? status),
  ]),
];

const outcomeOfFeed = (feed: CommunicationOutcomeFeed): InvitationCommunicationOutcome =>
  Match.value(feed.requiredOutcome).pipe(
    Match.when('NO_FAILURE', () => 'SENT' as const),
    Match.whenOr('NOT_REQUIRED', 'REQUIREDNESS_UNKNOWN', 'SOURCE_STALE', () => 'NOT_SENT' as const),
    // the feed publishes no fact that tells a refusal still to be evaluated from a bounce that is never recovered, and for
    // this type neither continues: a FAILED message is the invitation's failure, a suppression or other stop is NOT_SENT
    Match.when('FAILED', () =>
      feed.messages.some(({ status }) => status === 'FAILED') ? ('FAILED' as const) : ('NOT_SENT' as const),
    ),
    Match.when('UNKNOWN', () => 'UNCERTAIN' as const),
    Match.whenOr('IN_PROGRESS', 'NEEDS_REEVALUATION', () => 'PENDING' as const),
    Match.exhaustive,
  );

const isFinal = (feed: CommunicationOutcomeFeed, outcome: InvitationCommunicationOutcome): boolean =>
  outcome === 'FAILED' ||
  outcome === 'NOT_SENT' ||
  (outcome === 'SENT' && feed.messages.length > 0 && feed.messages.every(({ status }) => status === 'DELIVERED'));

/** The owner's reading of one feed answer; absence is NOT_SUBMITTED, which is a fact, never an outage. */
export const invitationCommunicationObservationOf = (
  feed: Option.Option<CommunicationOutcomeFeed>,
): InvitationCommunicationObservation =>
  Option.match(feed, {
    onNone: () => ({ codes: [], final: false, outcome: 'NOT_SUBMITTED' as const }),
    onSome: (answer) => {
      const outcome = outcomeOfFeed(answer);
      return { codes: codesOf(answer).slice(0, MAX_CODES), final: isFinal(answer, outcome), outcome };
    },
  });

const recordOutcomeRoutine = defineScopedRoutine({
  name: 'record_invitation_communication_outcome',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
  ],
  resultSchema: Schema.Struct({ operation_outcome: Schema.Literals(['NOT_FOUND', 'RECORDED']) }),
  routineKey: 'counterparty-invitation-proof.record-communication-outcome',
  schema: 'commerce_customer_context',
});

/** Records one observation on the proof row of the scope's own company; a proof the scope does not hold is NOT_FOUND. */
export const recordInvitationCommunicationOutcome = (
  invoker: ScopedRoutineInvoker,
  input: {
    readonly invitationId: string;
    readonly observation: InvitationCommunicationObservation;
    readonly proofReference: string;
  },
): Effect.Effect<'NOT_FOUND' | 'RECORDED', ScopedRoutineInvocationError> =>
  invoker
    .invoke(recordOutcomeRoutine, [
      input.invitationId,
      input.proofReference,
      input.observation.outcome,
      input.observation.codes.length === 0 ? null : input.observation.codes.join(','),
    ])
    .pipe(Effect.map((rows) => rows[0]?.operation_outcome ?? 'NOT_FOUND'));
