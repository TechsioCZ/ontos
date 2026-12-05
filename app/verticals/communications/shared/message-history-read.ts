import { CommunicationResourceRefSchema } from '@app/communications-contracts/communication-request';
import {
  FailureClassSchema,
  ProviderDropCauseSchema,
  ProviderKeySchema,
  ProviderRefSchema,
} from '@app/communications-contracts/message-handoff';
import { ProviderBindingSchema } from '@app/communications-contracts/prepared-submission';
import { OntosModuleIdSchema } from '@app/core-runtime/modules/manifest';
import { LegalEntityRefSchema } from '@app/core-runtime/resources/legal-entity';
import { OutboxDeliveryStateSchema, OutboxMessageIdSchema, OutboxWorkerKeySchema } from '@app/core-runtime/sdk/core';
import { Schema } from 'effect';

import { HistorySlotKeySchema, HistoryStatusSchema, MessageAttentionSchema } from './communication-history.ts';
import {
  CommunicationDecisionIdSchema,
  CommunicationRequestIdSchema,
  MessageIntentIdSchema,
} from './communication-intake.ts';
import {
  TemplateLifecycleStateSchema,
  TemplatePrincipalIdSchema,
  TemplateRevisionIdSchema,
  TemplateScopeSchema,
  TemplateTextSourceSchema,
} from './template-revision.ts';

/**
 * Published, schema-only SAFE projection of the message history (#1409). This is the ONLY shape a history Read can
 * return: a typed allow-list of fields, so a body, a template text, an address, a link, a token, a provider payload or a
 * secret has no field to travel in, whatever the store holds (ACC-01, ACC-05). Reading history is never reading the
 * source Resource: every source fact is a `ResourceRef`, and a reference grants nothing (ACC-03).
 *
 * The template revision is shown as a PREVIEW marker only: the text of a revision is not the e-mail that was sent
 * (ACC-01, AC-04), and no personalised body is stored or rebuilt anywhere.
 */

/**
 * The one technical page cap of the history list, defined once. It bounds one response and the work of one Read; it
 * is not a business number. A larger `limit` is refused at decoding instead of being silently clamped.
 */
export const MESSAGE_HISTORY_MAX_PAGE_SIZE = 50;

/**
 * The most pages one FILTERED list Read scans before it answers (#1672). It bounds the work of one Read, is not a business
 * number, and applies only while an `attention` filter leaves rows out. A Read that spends it answers with the rows found so
 * far, a `nextCursor` and `scanBudgetSpent: true`, so an empty page with a cursor always says why.
 */
export const MESSAGE_HISTORY_MAX_SCAN_PAGES = 5;

/**
 * The closed reason of a message whose external effect is still unknown, contradicted or disputed, and the capability that has
 * to find out (#1660). Both are derived from the stored facts on every Read; neither is stored and neither authorizes anything.
 */
export const EFFECT_UNKNOWN_REASON_CODE = 'EFFECT_UNKNOWN_RECONCILIATION_REQUIRED';
export const RECONCILIATION_CAPABILITY = 'MESSAGING_ADAPTER';
const ReconciliationCapabilitySchema = Schema.Literal(RECONCILIATION_CAPABILITY);
/**
 * The ONE next step permitted on such a message (#1660 AC2): that capability records further qualified evidence about the
 * original attempt. The value is closed and grants nothing: no send, no resend and no manual outcome can be named by it.
 */
export const UNRESOLVED_PERMITTED_NEXT_STEP = 'RECORD_QUALIFIED_EVIDENCE';

/**
 * The capability that owns the reason of an unfinished message (#1672), named after the existing owner of the gate, fact or
 * work behind it. It is derived on every Read, is not a business state and assigns no authority.
 */
export const ResponsibleCapabilitySchema = Schema.Literals([
  'COMMUNICATIONS',
  'CORE_DELIVERY',
  'DOCUMENT_OWNER',
  RECONCILIATION_CAPABILITY,
  'PRIVACY',
  'RECIPIENT_OWNER',
  'SOURCE_OWNER',
]);
export type ResponsibleCapability = typeof ResponsibleCapabilitySchema.Type;

/**
 * The ONE next step an existing owner procedure permits on an unfinished message (#1672, #1660). It grants nothing and no value
 * names a send, a resend or a manual outcome.
 *
 * Versions: under schema 1 `permittedNextStep` grew from the single value `RECORD_QUALIFIED_EVIDENCE` (and
 * `responsibleCapability` from `MESSAGING_ADAPTER`) to the values below, and "a next step is present" stopped meaning "the
 * effect is unresolved": it means the message needs attention (`attention` other than NO_FAILURE). Schema 2 (D7, #1660,
 * #1672) is the version both history Reads and their operation references declare since their responses carry what a strict
 * decoder of schema 1 refuses: new closed values (the two Core delivery steps, the timeline kind `CORE_DELIVERY_STATE`, the
 * `CORE_DELIVERY_*` and `PROVIDER_SUPPRESSION_LIST` reasons) and optional fields (`coreDeliveries`, a timeline entry's
 * `coreDelivery`, `lastObservation.dropCause`). A caller pinned to schema 1 is answered "no such operation", never a response
 * it cannot read.
 * - RECORD_QUALIFIED_EVIDENCE: further qualified evidence about the original attempt;
 * - CURRENT_GATES_REEVALUATION: only a new evaluation of every Current gate may continue a message that is held unproven;
 * - CURRENT_RECOVERY_ELIGIBILITY: the provider provably did not take it, or the call boundary refused it; only Communications
 *   recovery (#1403) may allow another attempt;
 * - COMPOSE_MESSAGING_ADAPTER: this deployment composes no adapter, so no request is possible; composing one sends nothing;
 * - SOURCE_OWNER_DECIDES: final for this message; the source workflow decides what follows;
 * - REPAIR_PROVIDER_CONFIGURATION: no request was possible; repair the configuration, which by itself sends nothing. When Core's
 *   delivery of the message is dead meanwhile, the headline also says `CORE_DELIVERY_DEAD`, and it needs its own redrive;
 * - INSPECT_CORE_DELIVERY: no evaluation is recorded and Core's delivery state could not be read with the message, or Core's
 *   delivery of it has not moved when Core's own policy says it should have (`CORE_DELIVERY_STALLED`: due, or past its lease,
 *   for more than a minute): Core's owner looks at why;
 * - AWAIT_CORE_DELIVERY: no evaluation is recorded yet and Core's delivery of the message waits, is deferred or runs;
 * - REDRIVE_CORE_DELIVERY: Core's delivery of the message is dead; an operator redrives it (`coreDeliveries` names the Outbox
 *   message and worker). A redrive asks for the evaluation again and can never send a message twice.
 */
export const PermittedNextStepSchema = Schema.Literals([
  UNRESOLVED_PERMITTED_NEXT_STEP,
  'AWAIT_CORE_DELIVERY',
  'CURRENT_GATES_REEVALUATION',
  'COMPOSE_MESSAGING_ADAPTER',
  'CURRENT_RECOVERY_ELIGIBILITY',
  'INSPECT_CORE_DELIVERY',
  'REDRIVE_CORE_DELIVERY',
  'REPAIR_PROVIDER_CONFIGURATION',
  'SOURCE_OWNER_DECIDES',
]);
export type PermittedNextStep = typeof PermittedNextStepSchema.Type;

/**
 * Which hop of the handoff a Core delivery of a message is: the relay that asks for the evaluation (`request-message-handoff`),
 * the evaluation and handoff itself (`prepare-message-handoff`), or another worker of this owner.
 */
export const CoreDeliveryStageSchema = Schema.Literals(['HANDOFF_RELAY', 'HANDOFF_PREPARATION', 'OTHER']);
export type CoreDeliveryStage = typeof CoreDeliveryStageSchema.Type;

/**
 * What Core's Outbox is doing with one delivery of this message (#1660, #1672), read through Core's published delivery-state
 * Read and never stored here: state, how often it was tried, since when, and the Outbox message and worker an operator names to
 * redrive or release it. No payload, error text or address.
 */
export const MessageHistoryCoreDeliverySchema = Schema.Struct({
  attemptsCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  enqueuedAt: Schema.DateTimeUtcFromString,
  nextAttemptAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  outboxMessageId: OutboxMessageIdSchema,
  stage: CoreDeliveryStageSchema,
  state: OutboxDeliveryStateSchema,
  stateSince: Schema.DateTimeUtcFromString,
  workerKey: OutboxWorkerKeySchema,
});
export type MessageHistoryCoreDelivery = typeof MessageHistoryCoreDeliverySchema.Type;

/** Closed marker every returned template pin carries: the revision is a preview, not proof of the sent text. */
export const TEMPLATE_PREVIEW_MARKER = 'TEMPLATE_PREVIEW_NOT_EXACT_SENT_EMAIL';

/** A closed code: a letter, then letters, digits and underscores. No free text, address, link or markup fits. */
const ClosedCodeSchema = Schema.String.check(Schema.isMaxLength(80), Schema.isPattern(/^[A-Za-z]\w*$/u));

const OccurrenceIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u),
).pipe(Schema.brand('CommunicationOccurrenceId'));
const MessageTypeIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)).pipe(
  Schema.brand('CommunicationMessageTypeId'),
);

/**
 * The ONE fixed shape of a mask, defined once: at most three visible characters, then at least three hiding characters, then
 * either nothing, a short visible tail of at most four characters, or `@` and a domain without any whitespace or another `@`.
 * A text that shows the local part of an address (`*john.smith@example.com`), shows nothing hidden or has another shape is
 * not a mask, however many hiding characters it contains.
 */
export const ENDPOINT_MASK_MAX_VISIBLE_PREFIX = 3;
export const ENDPOINT_MASK_MIN_HIDDEN = 3;
export const ENDPOINT_MASK_MAX_VISIBLE_TAIL = 4;
export const ENDPOINT_MASK_MAX_DOMAIN = 60;
const ENDPOINT_MASK_PATTERN = new RegExp(
  `^[^\\s@*\u2022]{0,${String(ENDPOINT_MASK_MAX_VISIBLE_PREFIX)}}[*\u2022]{${String(ENDPOINT_MASK_MIN_HIDDEN)},}` +
    `(?:@[^\\s@]{1,${String(ENDPOINT_MASK_MAX_DOMAIN)}}|[^\\s@*\u2022]{0,${String(ENDPOINT_MASK_MAX_VISIBLE_TAIL)}})$`,
  'u',
);

/**
 * The owner's mask of the ORIGINAL endpoint. It is representable only when it is structurally a mask (the fixed shape above):
 * a text that reads as a whole address, or hides nothing, cannot be one. The stored mask was vetted when it was stored; this is
 * the independent second check of the projection.
 */
export const EndpointMaskSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isPattern(ENDPOINT_MASK_PATTERN),
);

export const HistoryChannelSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(40),
  Schema.isPattern(/^[a-z][a-z0-9-]*$/u),
);

/**
 * The EXACT scope a history is read in. Every dimension is a reference; an absent dimension selects only requests that
 * have none: the scope is matched exactly, never widened (ACC-02). Tenant and Legal Entity are not request fields:
 * Core's trusted operation scope is the only way to choose them.
 */
export const HistorySourceScopeSelectionSchema = Schema.Struct({
  counterpartyRef: Schema.optionalKey(CommunicationResourceRefSchema),
  profileRef: Schema.optionalKey(CommunicationResourceRefSchema),
  storefrontRef: Schema.optionalKey(CommunicationResourceRefSchema),
});

/** The scope a listed message was requested in, as references only. */
export const MessageHistoryScopeSchema = Schema.Struct({
  ...HistorySourceScopeSelectionSchema.fields,
  legalEntityId: Schema.optionalKey(LegalEntityRefSchema.fields.resourceId),
});

export const MessageHistorySourceSchema = Schema.Struct({
  moduleId: OntosModuleIdSchema,
  occurrence: Schema.Struct({
    occurrenceId: OccurrenceIdSchema,
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  /** The business purpose the source asked for, as its stable key. */
  purpose: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  scope: MessageHistoryScopeSchema,
});

/** The ORIGINAL recipient: a reference and a role, and the owner's mask unless the caller may not read it. */
export const MessageHistoryRecipientSchema = Schema.Struct({
  channel: Schema.optionalKey(HistoryChannelSchema),
  /** Governed by its own field permission: omitted from the result when the caller may not read it. */
  endpointMask: Schema.optionalKey(EndpointMaskSchema),
  ref: CommunicationResourceRefSchema,
  role: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
});

/** The language and template pins the message was decided under. The notice marks them as a preview, never as the sent text. */
export const MessageHistoryTemplateSchema = Schema.Struct({
  /** The digest of the exact subject and body used (#1406); a fingerprint, never the text and never a secret. */
  contentDigest: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u))),
  language: Schema.Literals(['cs', 'en']),
  messageType: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  mode: Schema.optionalKey(Schema.Literals(['A', 'B'])),
  notice: Schema.Literal(TEMPLATE_PREVIEW_MARKER),
  /** The Tenant revision number of the activated text. */
  revisionNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** Which text the message used: always a Tenant revision an administrator activated (no built-in fallback exists; #1398, #1406). */
  source: TemplateTextSourceSchema,
});

/** What the facts PROVE about the message, and nothing stronger; the same vocabulary the source outcome feed uses. */
export const MessageHistoryHeadlineSchema = Schema.Struct({
  /**
   * As the source outcome feed derives it, except that a message still IN_PROGRESS whose Core delivery is dead, released or
   * stalled (`CORE_DELIVERY_STALLED`) is NEEDS_REEVALUATION here (#1660, #1672): nothing evaluates it by itself any more. The
   * backlog filter uses the same value, judged when the page is read.
   */
  attention: MessageAttentionSchema,
  contradictory: Schema.Boolean,
  deliveryProven: Schema.Boolean,
  needsReconciliation: Schema.Boolean,
  /** Present on every message that is not accepted or delivered without dispute (`attention` other than NO_FAILURE). */
  permittedNextStep: Schema.optionalKey(PermittedNextStepSchema),
  providerAccepted: Schema.Boolean,
  /**
   * Closed reasons of a suppression, of a held or stopped handoff, of an answer or bounce that left the message unfinished
   * (a provider drop is `DROPPED_BY_PROVIDER`, followed by `PROVIDER_SUPPRESSION_LIST` when the provider said its own
   * suppression list held the address), in the order they were recorded. `HANDOFF_NOT_EVALUATED` means no evaluation is
   * recorded at all; `CORE_DELIVERY_<STATE>` replaces it when Core's delivery of the message waits, is deferred, runs, died
   * or was released, followed by `CORE_DELIVERY_STALLED` when it has not moved when Core's own policy says it should have, and
   * `CORE_DELIVERY_DEAD` follows another reason when Core's delivery died meanwhile.
   */
  reasonCodes: Schema.Array(ClosedCodeSchema),
  /** Present together with `permittedNextStep`. */
  responsibleCapability: Schema.optionalKey(ResponsibleCapabilitySchema),
  status: HistoryStatusSchema,
});

/** One document the owner approved for disclosure with the message: a reference and a form, never a byte, link or name. */
const MessageHistoryDocumentSchema = Schema.Struct({
  document: CommunicationResourceRefSchema,
  form: Schema.Literals(['ATTACHMENT', 'LINK']),
  pinnedAt: Schema.DateTimeUtcFromString,
  position: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 })),
});

/**
 * Explicit Resend, told from either end (#1402 D9, AC-09): `RESEND_OF` says this message was issued as a new request to resend
 * the named original; `RESENT_AS` says the named message is a resend of this one. The reason is from the closed approved list.
 */
const MessageHistoryResendLinkSchema = Schema.Struct({
  direction: Schema.Literals(['RESEND_OF', 'RESENT_AS']),
  intentId: MessageIntentIdSchema,
  kind: Schema.Literal('EXPLICIT_RESEND'),
  reasonCode: ClosedCodeSchema,
});
/**
 * Technical Retry (#1402 H-09, #1403): a later attempt of the SAME message, with the earlier attempt it follows and why that one
 * no longer blocked it. Both attempt numbers are named, so the link explains itself from either attempt.
 */
const MessageHistoryRetryLinkSchema = Schema.Struct({
  attemptNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  basisKind: Schema.Literals(['PRIOR_NOT_ATTEMPTED', 'PRIOR_REJECTED', 'RECONCILED_NON_ACCEPTANCE']),
  kind: Schema.Literal('TECHNICAL_RETRY'),
  previousAttemptNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  reasonCode: ClosedCodeSchema,
});
const MessageHistoryLinkSchema = Schema.Union([MessageHistoryResendLinkSchema, MessageHistoryRetryLinkSchema]);
export type MessageHistoryLink = typeof MessageHistoryLinkSchema.Type;

/**
 * The audit of the template a message used (#1398 AC-02, T-07): which revision, whether it was in force at the decision, and who
 * activated it, when, for which scope and why. It carries identity, a digest, a Principal reference and the reason the
 * administrator gave (bounded text, never a template text), so it has its OWN field permission and is omitted without it.
 */
const MessageHistoryTemplateUseSchema = Schema.Struct({
  activation: Schema.optionalKey(
    Schema.Struct({
      activatedAt: Schema.DateTimeUtcFromString,
      activatedByPrincipalId: TemplatePrincipalIdSchema,
      reason: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(500)),
      scope: TemplateScopeSchema,
    }),
  ),
  activeAtDecisionTime: Schema.Boolean,
  contentDigest: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  lifecycleState: TemplateLifecycleStateSchema,
  revisionId: TemplateRevisionIdSchema,
  revisionNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  scope: TemplateScopeSchema,
  source: TemplateTextSourceSchema,
});

export const TimelineObservationKindSchema = Schema.Literals([
  'ACCEPTANCE_PROVEN',
  'DELIVERY_FAILED',
  'DELIVERY_PROVEN',
  'NON_ACCEPTANCE_PROVEN',
]);

/**
 * What one Delivery Attempt can be matched with at the provider it was bound to (#1672): the original provider, account and
 * environment, the provider's opaque reference and the latest observation by this owner's own order. No address, content,
 * digest, idempotency key, configuration, credential or provider payload has a field here.
 */
const MessageHistoryProviderCorrelationSchema = Schema.Struct({
  accountRef: Schema.optionalKey(ProviderBindingSchema.fields.accountRef),
  attemptNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  environment: Schema.optionalKey(ProviderBindingSchema.fields.environment),
  lastObservation: Schema.optionalKey(
    Schema.Struct({
      /** Why the provider dropped it, when its event said (HR-35, #1672); only with `DROPPED_BY_PROVIDER`. */
      dropCause: Schema.optionalKey(ProviderDropCauseSchema),
      failureClass: Schema.optionalKey(FailureClassSchema),
      kind: TimelineObservationKindSchema,
      observedAt: Schema.DateTimeUtcFromString,
      recordedAt: Schema.DateTimeUtcFromString,
    }),
  ),
  providerKey: Schema.optionalKey(ProviderKeySchema),
  providerRef: Schema.optionalKey(ProviderRefSchema),
  responsibleCapability: Schema.optionalKey(ReconciliationCapabilitySchema),
  unresolvedReason: Schema.optionalKey(Schema.Literal(EFFECT_UNKNOWN_REASON_CODE)),
});

export const MessageHistoryItemSchema = Schema.Struct({
  decidedAt: Schema.DateTimeUtcFromString,
  /** The documents the owner disclosed with this message, in the order they were pinned; empty when none. */
  documents: Schema.Array(MessageHistoryDocumentSchema),
  headline: MessageHistoryHeadlineSchema,
  intentId: MessageIntentIdSchema,
  lastEventAt: Schema.DateTimeUtcFromString,
  /**
   * Core's Outbox deliveries of this message, oldest first (#1660, #1672): present exactly when Core answered its delivery-state
   * Read for the page, so an absent list says nothing about Core. Core's Read needs no permission of its own: when Core could not
   * answer, the caller gets the history without it.
   */
  coreDeliveries: Schema.optionalKey(Schema.Array(MessageHistoryCoreDeliverySchema)),
  /** Explicit Resend and Technical Retry links of this message, from either end; empty when it has none. */
  links: Schema.Array(MessageHistoryLinkSchema),
  /** Governed by its own field permission: omitted from the result when the caller may not read it, and from a list. */
  providerCorrelation: Schema.optionalKey(Schema.Array(MessageHistoryProviderCorrelationSchema)),
  recipient: MessageHistoryRecipientSchema,
  requestId: CommunicationRequestIdSchema,
  slotKey: HistorySlotKeySchema,
  source: MessageHistorySourceSchema,
  /** Absent when the message was stopped before any template was pinned. */
  template: Schema.optionalKey(MessageHistoryTemplateSchema),
  /** Governed by its own field permission: omitted from the result when the caller may not read it, and from a list. */
  templateUse: Schema.optionalKey(MessageHistoryTemplateUseSchema),
  type: Schema.Struct({
    typeId: MessageTypeIdSchema,
    typeRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
});
export type MessageHistoryItem = typeof MessageHistoryItemSchema.Type;

/** The kinds of fact a timeline entry can be. Kept in step with the history domain by the projection's types. */
export const TimelineEntryKindSchema = Schema.Literals([
  'ATTEMPT_PREPARED',
  'CORE_DELIVERY_STATE',
  'HANDOFF_STOPPED',
  'INTENT_NOT_SENT',
  'INTENT_PREPARED',
  'INTENT_SUPPRESSED',
  'OBSERVATION_CONFLICTED',
  'PROVIDER_OBSERVED',
  'SUBMISSION_ANSWERED',
]);
export const TimelineTechnicalEvidenceSchema = Schema.Literals([
  'ACCEPTANCE_INDETERMINATE',
  'MESSAGE_INVALID',
  'NOT_ATTEMPTED',
  'PROVIDER_ACCEPTED',
  'PROVIDER_REJECTED',
  'PROVIDER_UNAVAILABLE',
  'SUBMISSION_STARTED',
]);

/**
 * One provider observation or decision fact. No attempt or provider identity, payload, address or link: the entry says
 * WHAT was proven and WHEN, with the closed reasons. The provider's clock is a claim (`occurredAt`), the order is this
 * owner's own (`outOfOrder` marks a late callback; both facts stay).
 */
export const MessageHistoryTimelineEntrySchema = Schema.Struct({
  /** Absent for a fact that belongs to no attempt (the decision of the intent). */
  attemptNumber: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /**
   * Present exactly on a `CORE_DELIVERY_STATE` entry: Core's delivery of the message that is not completed, as Core reads it NOW
   * (it is appended after the owner's own facts, at the time the delivery last changed). Never stored here.
   */
  coreDelivery: Schema.optionalKey(
    Schema.Struct({
      attemptsCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      stage: CoreDeliveryStageSchema,
      state: OutboxDeliveryStateSchema,
    }),
  ),
  kind: TimelineEntryKindSchema,
  /** The Explicit Resend or Technical Retry links this fact belongs to; absent when it has none. */
  links: Schema.optionalKey(Schema.Array(MessageHistoryLinkSchema)),
  observationKind: Schema.optionalKey(TimelineObservationKindSchema),
  occurredAt: Schema.DateTimeUtcFromString,
  outOfOrder: Schema.Boolean,
  reasonCodes: Schema.Array(ClosedCodeSchema),
  recordedAt: Schema.DateTimeUtcFromString,
  status: HistoryStatusSchema,
  technical: Schema.optionalKey(TimelineTechnicalEvidenceSchema),
});
export type MessageHistoryTimelineEntry = typeof MessageHistoryTimelineEntrySchema.Type;

/**
 * A request the catalog decided NO message for, or that left a slot unresolved (#1402 H-01, AC-01; #1401 I-07): a readable row
 * of its own, because it has no Message Intent to list. `NO_MESSAGE` is the catalog's zero-message decision; `NOT_SENT` is a
 * request whose slots could not be resolved to a legal recipient, so those messages do not exist. Neither is a provider failure
 * and neither is a delivered message.
 */
export const MessageHistoryRequestItemSchema = Schema.Struct({
  decidedAt: Schema.DateTimeUtcFromString,
  decisionId: CommunicationDecisionIdSchema,
  headline: Schema.Struct({
    /** The closed reason of the no-message decision, when there is one. */
    reasonCodes: Schema.Array(ClosedCodeSchema),
    status: Schema.Literals(['NO_MESSAGE', 'NOT_SENT']),
  }),
  requestId: CommunicationRequestIdSchema,
  source: MessageHistorySourceSchema,
  /** Slots a required type could not resolve to a recipient, each with its closed reason. */
  unresolvedSlots: Schema.Array(Schema.Struct({ reason: ClosedCodeSchema, slotKey: HistorySlotKeySchema })),
});
export type MessageHistoryRequestItem = typeof MessageHistoryRequestItemSchema.Type;

/**
 * The position after the last returned row (newest first). A row is a message (by its intent) or a request-level decision (by its
 * request); both are ordered by their decision time and then by their identity. The caller only echoes it back; the scope is
 * never taken from it.
 */
export const MessageHistoryCursorSchema = Schema.Union([
  Schema.Struct({ createdAt: Schema.DateTimeUtcFromString, intentId: MessageIntentIdSchema }),
  Schema.Struct({ createdAt: Schema.DateTimeUtcFromString, requestId: CommunicationRequestIdSchema }),
]);
export type MessageHistoryCursor = typeof MessageHistoryCursorSchema.Type;

export const MessageHistoryListRequestFieldsSchema = Schema.Struct({
  /**
   * The backlog filter (#1672): only messages whose headline `attention` is one of these. Request-level rows have no attention
   * and are left out: the failed required outcome of a request with no message (`NO_MESSAGE`, an unresolved slot) is read from
   * the source outcome feed, not from here. The Read scans at most `MESSAGE_HISTORY_MAX_SCAN_PAGES` pages of `limit` rows; when it
   * spends them before finding `limit` rows it says `scanBudgetSpent`, and the page, possibly empty, carries the `nextCursor`
   * to follow.
   */
  attention: Schema.optionalKey(Schema.NonEmptyArray(MessageAttentionSchema)),
  cursor: Schema.optionalKey(MessageHistoryCursorSchema),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MESSAGE_HISTORY_MAX_PAGE_SIZE)),
  ),
  occurrenceId: Schema.optionalKey(OccurrenceIdSchema),
  purpose: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  scope: Schema.optionalKey(HistorySourceScopeSelectionSchema),
  sourceModule: Schema.optionalKey(OntosModuleIdSchema),
});

export const MessageHistoryListResultSchema = Schema.Struct({
  items: Schema.Array(MessageHistoryItemSchema),
  /** Present exactly when more rows exist after this page. */
  nextCursor: Schema.optionalKey(MessageHistoryCursorSchema),
  /** Present, `true`, exactly when a filtered Read stopped because its scan budget was spent, not because the page was full. */
  scanBudgetSpent: Schema.optionalKey(Schema.Literal(true)),
  /** The request-level rows of this page (no-message and unresolved decisions); absent when the page has none. */
  requests: Schema.optionalKey(Schema.Array(MessageHistoryRequestItemSchema)),
});

/** The detail of ONE message (by its intent), or of ONE request-level decision that has no message (by its request). */
export const MessageHistoryDetailResultSchema = Schema.Union([
  Schema.Struct({
    message: MessageHistoryItemSchema,
    timeline: Schema.Array(MessageHistoryTimelineEntrySchema),
  }),
  Schema.Struct({ request: MessageHistoryRequestItemSchema }),
]);
