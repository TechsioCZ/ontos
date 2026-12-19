import { Match, Schema } from 'effect';

import { LanguageTagSchema, PublicationRevisionIdSchema, PublicationTargetIdSchema } from './identifiers.ts';
import type { LanguageTag, PublicationRevisionId, PublicationTargetId } from './identifiers.ts';
import { TargetIntentSchema } from './intent.ts';
import { GenerationAttemptStateSchema } from './revisions.ts';
import type { CompletenessSchema } from './revisions.ts';

/*
 * What a report about a target may say (#1719, #1721). Support of a format, a Tenant's configuration, active
 * issuance, an attempt, a recipient's receipt and the recipient's real use of a source are separate facts; this
 * module never derives one from another and never reports what no evidence supports.
 */

/** A recipient's confirmation of a revision, only if its delivery path can give one. */
const ObservedAcknowledgementSchema = Schema.TaggedStruct('AcknowledgementObserved', {
  evidenceRef: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500)),
  observedAt: Schema.DateTimeUtc,
  revisionId: PublicationRevisionIdSchema,
});

const AcknowledgementSchema = Schema.Union([
  ObservedAcknowledgementSchema,
  Schema.TaggedStruct('AcknowledgementUnsupported', {}),
]);
export type Acknowledgement = typeof AcknowledgementSchema.Type;

const isObserved = Schema.is(ObservedAcknowledgementSchema);

const ReceiptReportSchema = Schema.Literals(['RECEIPT_CONFIRMED', 'RECEIPT_UNKNOWN']);
type ReceiptReport = typeof ReceiptReportSchema.Type;

/**
 * Whether a revision's receipt is confirmed. An HTTP fetch, an import guess or the lack of a mechanism is unknown, and
 * so is the confirmation of another revision.
 */
export const reportReceipt = (
  revisionId: PublicationRevisionId,
  acknowledgements: readonly Acknowledgement[],
): ReceiptReport =>
  acknowledgements.some((item) => isObserved(item) && item.revisionId === revisionId)
    ? 'RECEIPT_CONFIRMED'
    : 'RECEIPT_UNKNOWN';

/** Who verifies a recipient's use of a source. Having nobody yet is a stated fact, not a name. */
const VerificationOwnerSchema = Schema.Union([
  Schema.TaggedStruct('VerificationOwnerNamed', {
    owner: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  }),
  Schema.TaggedStruct('VerificationOwnerUnassigned', {}),
]);

/** Whether a recipient really uses a registered source. A found address or a legacy template never confirms it. */
const RecipientUseSchema = Schema.Union([
  Schema.TaggedStruct('RecipientUseEvidenced', {
    registrationEvidenceRef: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500)),
    sourceEvidenceRef: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500)),
  }),
  Schema.TaggedStruct('RecipientUseUnconfirmed', {
    /** Who has to verify it; the unconfirmed use is handed to the launch handoff with this owner, or with none yet. */
    verificationOwner: VerificationOwnerSchema,
  }),
]);

/** Where a withdrawal has to be effective: every path D27 controls. A flag in the database is none of them. */
const WithdrawalPathSchema = Schema.Literals(['ORIGIN', 'PART_URLS', 'RESPONSE_CACHE', 'STOREFRONT_ROUTE']);
type WithdrawalPath = typeof WithdrawalPathSchema.Type;

const PathEffectSchema = Schema.Literals(['PROVEN_STOPPED', 'UNVERIFIED']);
type PathEffect = typeof PathEffectSchema.Type;

const WithdrawalProgressSchema = Schema.Literals(['ACCEPTED', 'PARTIALLY_VERIFIED', 'COMPLETE']);
type WithdrawalProgress = typeof WithdrawalProgressSchema.Type;

/** A withdrawal is complete only when every path is proven stopped; an accepted intent is not an effect. */
export const withdrawalProgress = (
  effects: Readonly<Partial<Record<WithdrawalPath, PathEffect>>>,
): WithdrawalProgress => {
  const proven = WithdrawalPathSchema.literals.filter((path) => effects[path] === 'PROVEN_STOPPED');
  if (proven.length === WithdrawalPathSchema.literals.length) {
    return 'COMPLETE';
  }
  return proven.length > 0 ? 'PARTIALLY_VERIFIED' : 'ACCEPTED';
};

const TargetFactsSchema = Schema.Struct({
  activation: Schema.Literals(['NOT_ACTIVATED', 'ACTIVE', 'WITHDRAWN']),
  configured: Schema.Boolean,
  issuing: Schema.Union([
    Schema.TaggedStruct('NothingIssued', {}),
    Schema.TaggedStruct('Issuing', { revisionId: PublicationRevisionIdSchema }),
  ]),
  latestAttempt: Schema.Union([
    Schema.TaggedStruct('NoAttemptYet', {}),
    Schema.TaggedStruct('LatestAttempt', { state: GenerationAttemptStateSchema }),
  ]),
  receipt: ReceiptReportSchema,
  recipientUse: RecipientUseSchema,
  target: PublicationTargetIdSchema,
});
type TargetFacts = typeof TargetFactsSchema.Type;

const TargetFactInputsSchema = Schema.Struct({
  acknowledgements: Schema.Array(AcknowledgementSchema),
  configured: Schema.Boolean,
  intent: TargetIntentSchema,
  latestAttempt: Schema.optionalKey(GenerationAttemptStateSchema),
  publishedRevisionId: Schema.optionalKey(PublicationRevisionIdSchema),
  recipientUse: Schema.optionalKey(RecipientUseSchema),
  target: PublicationTargetIdSchema,
});
type TargetFactInputs = typeof TargetFactInputsSchema.Type;

/**
 * The facts of a target, each from its own evidence. The issued revision and the latest attempt are both reported, so a
 * failed attempt is never taken for the revision that is still issued; recipient use is unconfirmed unless evidence
 * says otherwise.
 */
export const describeTarget = (inputs: TargetFactInputs): TargetFacts => ({
  activation: Match.value(inputs.intent).pipe(
    Match.withReturnType<TargetFacts['activation']>(),
    Match.tag('Active', () => 'ACTIVE'),
    Match.tag('NeverActivated', () => 'NOT_ACTIVATED'),
    Match.tag('Withdrawn', () => 'WITHDRAWN'),
    Match.exhaustive,
  ),
  configured: inputs.configured,
  issuing:
    inputs.publishedRevisionId === undefined
      ? { _tag: 'NothingIssued' }
      : { _tag: 'Issuing', revisionId: inputs.publishedRevisionId },
  latestAttempt:
    inputs.latestAttempt === undefined
      ? { _tag: 'NoAttemptYet' }
      : { _tag: 'LatestAttempt', state: inputs.latestAttempt },
  receipt:
    inputs.publishedRevisionId === undefined
      ? 'RECEIPT_UNKNOWN'
      : reportReceipt(inputs.publishedRevisionId, inputs.acknowledgements),
  recipientUse: inputs.recipientUse ?? {
    _tag: 'RecipientUseUnconfirmed',
    verificationOwner: { _tag: 'VerificationOwnerUnassigned' },
  },
  target: inputs.target,
});

const EligibleSetOutcomeSchema = Schema.Literals(['PROVEN_EMPTY', 'NON_EMPTY', 'EMPTY_UNVERIFIED']);
type EligibleSetOutcome = typeof EligibleSetOutcomeSchema.Type;

/**
 * What a set of eligible items says. Zero is a claim only when the owner evidence of the whole scope is complete; an
 * outage or an unfinished traversal also yields zero rows and proves nothing. A sitemap target stays in every case.
 */
export const eligibleSetOutcome = (
  eligibleCount: number,
  completeness: typeof CompletenessSchema.Type,
): EligibleSetOutcome => {
  if (eligibleCount > 0) {
    return 'NON_EMPTY';
  }
  return completeness === 'COMPLETE' ? 'PROVEN_EMPTY' : 'EMPTY_UNVERIFIED';
};

const SitemapLanguageChangeSchema = Schema.Struct({
  addedLanguages: Schema.Array(LanguageTagSchema),
  /** A change of the eligible languages inside one site scope never changes the target or its entry address. */
  identityChanges: Schema.Literal(false),
  needsNewRevision: Schema.Boolean,
  removedLanguages: Schema.Array(LanguageTagSchema),
});
type SitemapLanguageChange = typeof SitemapLanguageChangeSchema.Type;

/** What adding or removing languages inside one approved site scope means: the same target, and a revision if they differ. */
export const sitemapLanguageChange = (
  before: readonly LanguageTag[],
  after: readonly LanguageTag[],
): SitemapLanguageChange => {
  const previous = new Set<string>(before);
  const next = new Set<string>(after);
  const addedLanguages = after.filter((language) => !previous.has(language));
  const removedLanguages = before.filter((language) => !next.has(language));
  return {
    addedLanguages,
    identityChanges: false,
    needsNewRevision: addedLanguages.length > 0 || removedLanguages.length > 0,
    removedLanguages,
  };
};

const SitemapScopeMoveSchema = Schema.Struct({
  destination: Schema.Union([
    Schema.TaggedStruct('ExistingTarget', { target: PublicationTargetIdSchema }),
    Schema.TaggedStruct('NewTargetForScope', {}),
  ]),
  /** Items of both targets are assessed again; neither is assumed to hold the moved representation. */
  reassesses: Schema.Literal('BOTH_SCOPES'),
  /** Creating or reusing the destination never ends the source target or rewrites its history. */
  sourceEnds: Schema.Literal(false),
});
type SitemapScopeMove = typeof SitemapScopeMoveSchema.Type;

/**
 * Moving a language to another approved site scope. The destination's existing target is reused; only without one is a
 * target created. The source keeps its identity and its history even with no eligible URL left.
 */
export const moveLanguageToScope = (destinationTarget?: PublicationTargetId): SitemapScopeMove => ({
  destination:
    destinationTarget === undefined
      ? { _tag: 'NewTargetForScope' }
      : { _tag: 'ExistingTarget', target: destinationTarget },
  reassesses: 'BOTH_SCOPES',
  sourceEnds: false,
});
