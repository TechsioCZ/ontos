import { Context, Effect, Schema } from 'effect';

import { PublicationContextSchema } from '../domain/context.ts';
import { RetentionAssessmentSchema } from '../lifecycle/evidence.ts';
import {
  ActivationEpochSchema,
  ConfigurationVersionSchema,
  GenerationAttemptIdSchema,
  InvalidationSequenceSchema,
  ItemIdentityKeySchema,
  OfferExternalIdSchema,
  PublicationTargetIdSchema,
  PublicationTenantIdSchema,
} from '../domain/identifiers.ts';
import { CompletenessEvidenceSchema, OwnerEvidenceSchema } from './outcomes.ts';

/*
 * The seam between the publication lifecycle and the sitemap and feed builders. A builder receives one verified
 * context and the configuration version to build, reads the owner ports, and answers a complete artifact set or a
 * reason it built none. It never writes a database row and never publishes: the lifecycle alone decides whether a
 * built candidate becomes the published revision.
 */

const BuildRequestSchema = Schema.Struct({
  activationEpoch: ActivationEpochSchema,
  attemptId: GenerationAttemptIdSchema,
  configurationVersion: ConfigurationVersionSchema,
  context: PublicationContextSchema,
  /** The newest invalidation known when the attempt started; the candidate's evidence has to cover it. */
  invalidationSequenceSeen: InvalidationSequenceSchema,
  targetId: PublicationTargetIdSchema,
  /** The Tenant of the build, which an owner adapter selects its authority by. */
  tenantId: PublicationTenantIdSchema,
});
export type BuildRequest = typeof BuildRequestSchema.Type;

const ArtifactKindSchema = Schema.Literals(['SITEMAP_INDEX', 'SITEMAP_PART', 'FEED']);

const BuiltArtifactSchema = Schema.Struct({
  bytes: Schema.Uint8Array,
  contentType: Schema.Literal('application/xml; charset=utf-8'),
  kind: ArtifactKindSchema,
  name: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
});

/**
 * Why nothing was built. One unverifiable mandatory fact stops the whole output; it is not guessed around.
 * `NO_ELIGIBLE_ITEMS` is the one reason that is a fact and not an outage: the owners proved the eligible set complete and
 * empty, so it is the only reason on which the lifecycle may end the published revision of the target. Every other reason
 * keeps it. `ALL_OFFERS_WITHHELD` is not that proof: the owners listed offers and every one of them is kept out of the
 * file by a format, owner-absence or Tenant rule, which can be one systemic refusal and not an empty catalogue; the
 * previous revision stays and the report says why each offer is out. `CONTEXT_NOT_SERVED` is a builder that does not
 * serve this kind of context (or a context it cannot serve).
 */
export const NotBuiltReasonSchema = Schema.Literals([
  'BUILDER_NOT_AVAILABLE',
  'CONTEXT_NOT_SERVED',
  'CONTEXT_NOT_VERIFIED',
  'OWNER_REFUSED_CONTEXT',
  'MANDATORY_FACT_UNVERIFIABLE',
  'ELIGIBLE_SET_NOT_ESTABLISHED',
  'NO_ELIGIBLE_ITEMS',
  'ALL_OFFERS_WITHHELD',
  'RECIPIENT_KEY_COLLISION',
  'ARTIFACT_LIMIT_EXCEEDED',
]);

const noteText = (maxLength: number) => Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maxLength));

/**
 * The most addresses a built candidate names. A sitemap lists at most `MAX_CANDIDATES` pages and a feed at most the items
 * of its recipient's limit; the bound only stops a builder that names more than any document it can write holds.
 */
export const LISTED_ADDRESSES_MAX = 1_000_000;

const listedAddresses = () => Schema.Array(noteText(2000)).check(Schema.isMaxLength(LISTED_ADDRESSES_MAX));

/**
 * The most entries of one list of a report. A report names the offers or URLs a build judged, which can be as many as the
 * inventory, and the lifecycle stores it for the operator: a longer list keeps its first entries in the order the builder
 * judged them and counts the rest in `omitted`, so a systematic refusal never grows the report with the inventory.
 */
export const REPORT_MAX_ENTRIES = 200;

const entriesOf = <Entry extends Schema.Top>(entry: Entry) =>
  Schema.Array(entry).check(Schema.isMaxLength(REPORT_MAX_ENTRIES));

/** What is said about one item of an output: its identity key, a fixed reason and, where it helps, a short detail. */
const ItemNoteSchema = Schema.Struct({
  detail: Schema.optionalKey(noteText(500)),
  key: noteText(2000),
  reason: noteText(100),
});

/** An offer a target held that its next document no longer lists, with why and, only when it is unique, its successor. */
const EndedItemSchema = Schema.Struct({
  cause: noteText(100),
  key: noteText(2000),
  successor: Schema.optionalKey(noteText(2000)),
});

/** What the recipient's documentation says about absence and empty files, and that D27 claims its own issuance only. */
const ReceiverNoteSchema = Schema.Struct({
  absenceRemovesOffer: Schema.Literals(['DOCUMENTED', 'NOT_DOCUMENTED']),
  claim: noteText(100),
  emptyDocument: Schema.Literal('NOT_DOCUMENTED'),
  evidence: noteText(4000),
});

const omittedCount = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)));

/** How many entries of each list were left out because the list holds `REPORT_MAX_ENTRIES`. A list that is whole has no count. */
const OmittedSchema = Schema.Struct({
  collisions: omittedCount,
  ended: omittedCount,
  fieldNotes: omittedCount,
  ineligible: omittedCount,
  missing: omittedCount,
  unmatchedRules: omittedCount,
  withheld: omittedCount,
  withoutLastmod: omittedCount,
});
export type ReportOmitted = typeof OmittedSchema.Type;

/**
 * What the operator is told about one build, next to the artifacts or next to the reason there are none. It is
 * diagnostics for an authorized operator and is never part of a public document. A sitemap fills `ineligible`, `missing`
 * and `withoutLastmod`; a feed fills `missing` (Variants the Catalog cannot judge), `withheld` (offers a confirmed reason keeps out of the file), `ended`,
 * `fieldNotes`, `receiver`, `registrationScopeKey`, `unmatchedRules` (Tenant rules that name no offer of this build),
 * `collisions` (offers whose recipient id is taken, with who holds it) and `registrationChanged` (held offers of the target
 * sit in another recipient namespace than its registration names now), and leaves `withoutLastmod` empty. Every list is
 * bounded (`REPORT_MAX_ENTRIES`); `omitted` counts what a list left out. The production composition adds `retention`,
 * the evaluation of this module's own record categories, which is bounded by their number.
 */
export const BuildReportSchema = Schema.Struct({
  collisions: ItemNoteSchema.pipe(entriesOf, Schema.optionalKey),
  ended: EndedItemSchema.pipe(entriesOf, Schema.optionalKey),
  fieldNotes: ItemNoteSchema.pipe(entriesOf, Schema.optionalKey),
  ineligible: entriesOf(ItemNoteSchema),
  missing: entriesOf(ItemNoteSchema),
  omitted: Schema.optionalKey(OmittedSchema),
  receiver: Schema.optionalKey(ReceiverNoteSchema),
  /** Held offers of this target whose recipient namespace is not the one its registration names now (the registration changed). */
  registrationChanged: Schema.optionalKey(
    Schema.Struct({ heldInOtherNamespace: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }),
  ),
  /** The source this document replaces at the recipient as a whole, so a registration change before issuance is found. */
  registrationScopeKey: Schema.optionalKey(noteText(2000)),
  retention: Schema.optionalKey(RetentionAssessmentSchema),
  unmatchedRules: ItemNoteSchema.pipe(entriesOf, Schema.optionalKey),
  withheld: ItemNoteSchema.pipe(entriesOf, Schema.optionalKey),
  withoutLastmod: entriesOf(ItemNoteSchema),
});
export type BuildReport = typeof BuildReportSchema.Type;

/** The lists of a report whose entries say something about one item, so each entry can be recorded on its own. */
export const ReportListSchema = Schema.Literals([
  'collisions',
  'fieldNotes',
  'ineligible',
  'missing',
  'unmatchedRules',
  'withheld',
  'withoutLastmod',
]);
export type ReportList = typeof ReportListSchema.Type;

/**
 * Everything one build said per item, whole (#1742, #1739): every entry the report's bounded lists stand for, and every
 * item the built documents list with a digest of what is exported for it, by which a later build tells a changed item
 * from an unchanged one. It grows with the inventory, so the lifecycle stores it row by row and it is never part of the
 * report, of a log or of a public document.
 */
export const ItemRecordsSchema = Schema.Struct({
  findings: Schema.Array(Schema.Struct({ ...ItemNoteSchema.fields, list: ReportListSchema })),
  listed: Schema.Array(Schema.Struct({ digest: noteText(64), key: noteText(2000) })),
});
export type ItemRecords = typeof ItemRecordsSchema.Type;

/** A list as a report carries it: its first `REPORT_MAX_ENTRIES` entries, each made by `toEntry`, and the number left out. */
export interface BoundedEntries<Entry> {
  readonly entries: readonly Entry[];
  readonly omitted: number;
}

/**
 * Cuts a list to `REPORT_MAX_ENTRIES` before any entry is made, so the work and the memory of a report stay bounded however
 * many items were judged. The one helper every builder uses for every list of its report.
 */
export const boundedEntries = <Item, Entry>(
  items: readonly Item[],
  toEntry: (item: Item) => Entry,
): BoundedEntries<Entry> => ({
  entries: items.slice(0, REPORT_MAX_ENTRIES).map(toEntry),
  omitted: Math.max(0, items.length - REPORT_MAX_ENTRIES),
});

/** The `omitted` counts of a report (only the lists that left entries out), or nothing when every list is whole. */
export const omittedOf = (counts: Readonly<Record<string, number>>): ReportOmitted | undefined => {
  const kept = Object.entries(counts).filter(([, count]) => count > 0);
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
};

/*
 * The texts of a report are bounded and a builder cuts a longer one; a report never fails a build and never grows with an
 * owner's free text, because the lifecycle stores it for the operator.
 */
const TEXT_LIMITS = { detail: 500, key: 2000, notBuiltDetail: 2000, reason: 100 } as const;
const cut = (text: string, maxLength: number): string => text.slice(0, maxLength);

/** One note of a report. An empty detail is left out. */
export const reportNote = (key: string, reason: string, detail?: string): typeof ItemNoteSchema.Type => {
  const note = { key: cut(key, TEXT_LIMITS.key), reason: cut(reason, TEXT_LIMITS.reason) };
  return detail === undefined || detail === '' ? note : { ...note, detail: cut(detail, TEXT_LIMITS.detail) };
};

/** An item key as a report carries it. */
export const reportKey = (key: string): string => cut(key, TEXT_LIMITS.key);

/** The detail of a `NotBuilt`. */
export const notBuiltDetail = (detail: string): string => cut(detail, TEXT_LIMITS.notBuiltDetail);

const BuildOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('Built', {
    artifacts: Schema.NonEmptyArray(BuiltArtifactSchema),
    completeness: CompletenessEvidenceSchema,
    evidence: Schema.Array(OwnerEvidenceSchema),
    itemCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    /** The whole per-item record; a builder that states none has its report's entries recorded and nothing as listed. */
    items: Schema.optionalKey(ItemRecordsSchema),
    /**
     * Every address the documents list as a page or an offer, exactly as the owners stated it. The lifecycle's public gate
     * reads the finished bytes back and refuses an address that is not in this list (a hidden alias on the page host), so a
     * builder lists the addresses it wrote and nothing else.
     */
    listedAddresses: listedAddresses(),
    /**
     * The recipient keys of the offers a feed lists, in the namespace of its registration (#1729). Staging holds them,
     * so a later build meets a collision or a changed identity; a sitemap has none.
     */
    offerKeys: Schema.optionalKey(
      Schema.Struct({
        namespace: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2000)),
        offers: Schema.Array(
          Schema.Struct({
            externalId: OfferExternalIdSchema,
            identityKey: ItemIdentityKeySchema,
          }),
        ),
      }),
    ),
    /** A sitemap's own part addresses, the only addresses its index may list; a feed has none. */
    partAddresses: Schema.optionalKey(listedAddresses()),
    report: Schema.optionalKey(BuildReportSchema),
    /** The earliest bound among the owner evidence used; absent when no owner gave one. */
    validUntil: Schema.optionalKey(Schema.DateTimeUtc),
  }),
  Schema.TaggedStruct('NotBuilt', {
    /** The finer fact that stopped the build, fixed text of the builder; `reason` is what the lifecycle decides on. */
    code: noteText(100),
    /** For the operator; never part of a public document. */
    detail: Schema.String.check(Schema.isMaxLength(2000)),
    /**
     * The owner evidence that proved the set empty; non-empty exactly for `NO_ELIGIBLE_ITEMS`. The first entry is the
     * owner's completeness statement: the lifecycle stores it as such and never cuts it.
     */
    evidence: Schema.Array(OwnerEvidenceSchema),
    items: Schema.optionalKey(ItemRecordsSchema),
    reason: NotBuiltReasonSchema,
    report: Schema.optionalKey(BuildReportSchema),
  }),
]);
export type BuildOutcome = typeof BuildOutcomeSchema.Type;
export type BuiltOutcome = Extract<BuildOutcome, { readonly _tag: 'Built' }>;
export type NotBuilt = Extract<BuildOutcome, { readonly _tag: 'NotBuilt' }>;

/** One builder per output, delivered with each output; the lifecycle calls `build` by the context's output. */
export class OutputBuilders extends Context.Service<
  OutputBuilders,
  { readonly build: (request: BuildRequest) => Effect.Effect<BuildOutcome> }
>()('@app/channel-publication/ports/output-builder/OutputBuilders') {}

/** One builder: the sitemap builder and the feed builder each are one, and `OutputBuildersLive` chooses between them. */
export type OutputBuilder = (typeof OutputBuilders)['Service'];

/**
 * One `OutputBuilders` out of one builder per context kind, chosen by the request's context tag. A kind that has no
 * builder, or a builder that is not delivered, answers `CONTEXT_NOT_SERVED`: it never falls back to another builder.
 */
export const outputBuildersByContext = (
  builders: Partial<Record<BuildRequest['context']['_tag'], OutputBuilder>>,
): OutputBuilder => ({
  build: (request) =>
    builders[request.context._tag]?.build(request) ??
    Effect.succeed({
      _tag: 'NotBuilt',
      code: 'CONTEXT_NOT_SERVED',
      detail: `no builder serves a ${request.context._tag}`,
      evidence: [],
      reason: 'CONTEXT_NOT_SERVED',
    }),
});
