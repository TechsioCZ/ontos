import { PublicDocumentKeySchema } from '@app/channel-publication-contracts/public-document';
import { Schema } from 'effect';

import {
  ActivationEpochSchema,
  CommerceMarketIdSchema,
  ConfigurationVersionSchema,
  GenerationAttemptIdSchema,
  PublicationRevisionIdSchema,
  PublicationTargetIdSchema,
  RecipientAccountKeySchema,
  RecipientSourceKeySchema,
  SellingLegalEntityIdSchema,
  StorefrontAppIdSchema,
} from '../src/domain/identifiers.ts';
import { ItemIdentitySchema } from '../src/domain/items.ts';
import { PublicationOutputSchema } from '../src/domain/outputs.ts';
import { RetentionAssessmentSchema } from '../src/lifecycle/evidence.ts';
import { GuidanceSchema } from '../src/operations/guidance.ts';
import { ItemKeySchema, SubjectKeySchema } from '../src/operations/item-key.ts';
import { FindingEffectSchema } from '../src/operations/problem-findings.ts';
import { BuildReportSchema } from '../src/ports/output-builder.ts';
import { WithdrawalIdSchema } from './lifecycle-identifiers.ts';
import { RefreshIntentIdSchema } from './operator-contracts.ts';

/*
 * Wire contracts of the six protected diagnostic Reads of Channel Publication (#1742, #1743). Every number says what it
 * counts and whether it is the whole number; what was not recorded is absent and named as not recorded, never zero.
 * Times, ids, reason codes and digests are D27's own facts. No field is for an owner payload, price, credential or
 * internal address; the diagnostic text a builder states is filtered before it is stored (`operatorSafeText`).
 */

/** The largest page of targets one request returns. */
export const MAX_TARGET_PAGE_SIZE = 100;

const Instant = Schema.DateTimeUtcFromString;
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const IntentStateSchema = Schema.Literals(['ACTIVE', 'NEVER_ACTIVATED', 'WITHDRAWN']);

const targetRequest = { targetId: PublicationTargetIdSchema };

const targetSummary = {
  channel: Schema.Literals(['B2B', 'B2C']),
  configurationVersion: ConfigurationVersionSchema,
  displayName: Schema.optionalKey(Schema.String),
  intent: Schema.Struct({ epoch: ActivationEpochSchema, state: IntentStateSchema }),
  language: Schema.optionalKey(Schema.String),
  output: PublicationOutputSchema,
  siteArea: Schema.optionalKey(Schema.Struct({ host: Schema.String, pathPrefix: Schema.String })),
  storefrontAppId: StorefrontAppIdSchema,
  targetId: PublicationTargetIdSchema,
};
const TargetSummarySchema = Schema.Struct(targetSummary);

export const ListTargetsRequestContract = Schema.Struct({
  after: Schema.optionalKey(PublicationTargetIdSchema),
  pageSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: MAX_TARGET_PAGE_SIZE, minimum: 1 }))),
});
export const ListTargetsResponseContract = Schema.Struct({
  items: Schema.Array(Schema.Struct({ ...targetSummary, published: Schema.Boolean })),
  /** Present when another page follows; pass it as `after`. */
  next: Schema.optionalKey(PublicationTargetIdSchema),
});

export const TargetDetailRequestContract = Schema.Struct(targetRequest);
export const TargetDetailResponseContract = Schema.Struct({
  commercial: Schema.optionalKey(
    Schema.Struct({
      currency: Schema.String,
      marketId: CommerceMarketIdSchema,
      sellingLegalEntityId: SellingLegalEntityIdSchema,
    }),
  ),
  contextEvidence: Schema.Array(
    Schema.Struct({
      contractVersion: Schema.String,
      dimension: Schema.String,
      owner: Schema.String,
      recordedAt: Instant,
      reference: Schema.String,
    }),
  ),
  entries: Schema.Array(Schema.Struct({ kind: Schema.String, subjectKey: SubjectKeySchema, value: Schema.JsonObject })),
  /** Active entries beyond the ones listed. */
  entriesOmitted: Count,
  /** Present only when the deployment can derive the target's address. */
  publicDocumentKey: Schema.optionalKey(PublicDocumentKeySchema),
  refreshSchedule: Schema.Struct({ intervalSeconds: Schema.Int, nextDueAt: Instant, version: Schema.Int }),
  registration: Schema.optionalKey(
    Schema.Struct({
      accountKey: RecipientAccountKeySchema,
      feedLabel: Schema.optionalKey(Schema.String),
      sourceKey: RecipientSourceKeySchema,
      state: Schema.Literals(['HELD', 'RELEASED']),
      targetCountry: Schema.String,
    }),
  ),
  target: TargetSummarySchema,
});

/** Whether one public path is proven stopped, with the reference of the evidence when one was recorded. */
const PathEffectSchema = Schema.Struct({
  effect: Schema.String,
  evidenceRef: Schema.optionalKey(Schema.String),
  path: Schema.String,
});

/** What an attempt that ended without a candidate left for the operator; unknown stored fields are dropped. */
export const FailureDetailSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  /** Where the public gate found what it refused: the document and the item, never the refused value. */
  findings: Schema.JsonObject.pipe(Schema.Array, Schema.optionalKey),
  /**
   * Every entry of the report, those its lists cut included, was recorded item by item. `problem-groups` lists them
   * while the rows are kept: the newest, the last compared and the published attempt.
   */
  itemsListed: Schema.optionalKey(Schema.Boolean),
  leaks: Schema.Struct({ count: Count, kind: Schema.String }).pipe(Schema.Array, Schema.optionalKey),
  report: Schema.optionalKey(BuildReportSchema),
  reportTruncated: Schema.optionalKey(Count),
});

/**
 * Whether the items of an attempt were recorded: all of them, some of them (the rest are only counted), none because the
 * attempt kept no report, or there is no finished attempt at all.
 */
const CoverageSchema = Schema.Struct({
  activationEpoch: Schema.optionalKey(Schema.Int),
  attemptId: Schema.optionalKey(GenerationAttemptIdSchema),
  attemptState: Schema.optionalKey(Schema.String),
  /**
   * `SUPERSEDED` when the target's epoch, configuration or invalidations are newer than the attempt: what it recorded
   * was true then, and nothing is known about the target as it is now until it is built again.
   */
  basis: Schema.optionalKey(Schema.Literals(['CURRENT', 'SUPERSEDED'])),
  configurationVersion: Schema.optionalKey(Schema.Int),
  observedAt: Schema.optionalKey(Instant),
  state: Schema.Literals(['NOT_ATTEMPTED', 'NOT_RECORDED', 'PARTIAL', 'RECORDED']),
});

/** The newest attempts, invalidations and issuances, newest first and cut to the lifecycle's history bound. */
const HistorySchema = Schema.Struct({
  attempts: Schema.Array(
    Schema.Struct({
      attemptId: GenerationAttemptIdSchema,
      failureReason: Schema.optionalKey(Schema.String),
      generationSequence: Schema.Int,
      startedAt: Instant,
      state: Schema.String,
    }),
  ),
  invalidations: Schema.Array(
    Schema.Struct({
      observedAt: Instant,
      owner: Schema.optionalKey(Schema.String),
      reason: Schema.String,
      recordedAt: Instant,
      sequence: Schema.Int,
      subjectKey: Schema.optionalKey(SubjectKeySchema),
    }),
  ),
  issuances: Schema.Array(
    Schema.Struct({
      activationEpoch: Schema.Int,
      issuedAt: Instant,
      previousRevisionId: Schema.optionalKey(PublicationRevisionIdSchema),
      revisionId: PublicationRevisionIdSchema,
    }),
  ),
});

export const StatusSummaryRequestContract = Schema.Struct(targetRequest);
/** Why the background work of a target is not being done, as far as the deployment answering the Read can see. */
const BackgroundHoldSchema = Schema.Literals([
  'ENROLLMENT_NOT_ESTABLISHED',
  'REFRESH_OVERDUE',
  'REFRESH_REQUEST_UNANSWERED',
  'REFRESH_SCHEDULER_NOT_ENROLLED',
  'RESTORE_HELD',
  'RESTORE_HOLD_UNREADABLE',
  'REVISION_BUILDER_NOT_ENROLLED',
  'SIGNAL_INTAKE_NOT_ENROLLED',
  'WITHDRAWAL_WORKER_NOT_ENROLLED',
]);

export const StatusSummaryResponseContract = Schema.Struct({
  history: HistorySchema,
  /** Present when something holds the work; absent says that none of the listed causes was seen, not that all is well. */
  holds: BackgroundHoldSchema.pipe(Schema.Array, Schema.optionalKey),
  invalidationSequence: Count,
  itemProblems: CoverageSchema,
  /** The newest issuance, also after a withdrawal removed the published revision. */
  lastIssuance: Schema.optionalKey(Schema.Struct({ issuedAt: Instant, revisionId: PublicationRevisionIdSchema })),
  latestAttempt: Schema.optionalKey(
    Schema.Struct({
      activationEpoch: Schema.Int,
      attemptId: GenerationAttemptIdSchema,
      configurationVersion: Schema.Int,
      failureDetail: Schema.optionalKey(FailureDetailSchema),
      failureReason: Schema.optionalKey(Schema.String),
      invalidationSequenceSeen: Count,
      state: Schema.String,
    }),
  ),
  latestRevision: Schema.optionalKey(
    Schema.Struct({
      artifacts: Schema.Array(
        Schema.Struct({ byteLength: Count, kind: Schema.String, name: Schema.String, sha256: Schema.String }),
      ),
      evidence: Schema.Array(
        Schema.Struct({
          contractVersion: Schema.String,
          owner: Schema.String,
          reference: Schema.String,
          role: Schema.String,
        }),
      ),
      /** References of the revision beyond the ones listed. */
      evidenceOmitted: Count,
      issued: Schema.Boolean,
      revisionId: PublicationRevisionIdSchema,
    }),
  ),
  openRefreshRequests: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      refreshIntentId: RefreshIntentIdSchema,
      requestedAt: Instant,
      requestedByCaller: Schema.Boolean,
      state: Schema.String,
    }),
  ),
  openRefreshRequestsOmitted: Count,
  published: Schema.optionalKey(
    Schema.Struct({
      activationEpoch: Schema.Int,
      configurationVersion: Schema.Int,
      issuedAt: Instant,
      /** The items of the published revision, not of the Catalog or of any inventory. */
      itemCount: Count,
      receipt: Schema.Literals(['RECEIPT_CONFIRMED', 'RECEIPT_UNKNOWN']),
      revisionId: PublicationRevisionIdSchema,
      validUntil: Schema.optionalKey(Instant),
    }),
  ),
  /**
   * The approved Retention Rule of each record category, or what is owed for it, as the newest finished attempt stated
   * it (`itemProblems.basis` says whether that attempt still speaks for the target). Absent when it stated none.
   */
  retention: Schema.optionalKey(RetentionAssessmentSchema),
  /**
   * `NOT_REFUSED_BY_STORED_STATE` says that nothing stored withholds the published revision. It does not say that a
   * request is answered: the restore hold and the public route are checked where a request is served.
   */
  serving: Schema.Struct({
    reason: Schema.optionalKey(Schema.String),
    state: Schema.Literals(['NOT_REFUSED_BY_STORED_STATE', 'REFUSED']),
  }),
  target: TargetSummarySchema,
  withdrawal: Schema.optionalKey(
    Schema.Struct({
      epoch: Schema.Int,
      paths: Schema.Array(PathEffectSchema),
      state: Schema.String,
      withdrawalId: WithdrawalIdSchema,
    }),
  ),
});

/** A number of distinct items: exact, or only the listed ones of a report that left some out. */
const ItemCountSchema = Schema.Struct({ count: Count, exact: Schema.Boolean });

/** The furthest item of a group a page may start at. */
const MAX_ITEM_KEY_OFFSET = 1_000_000;

/**
 * What became of an item between passes (#1739). `ENDED` is stated only by a pass that judged the whole set;
 * `UNVERIFIED` where an owner did not confirm why the item is gone, or the newest pass did not judge the whole set.
 */
export const ItemChangeSchema = Schema.Literals(['NEW', 'CHANGED', 'UNCHANGED', 'ENDED', 'UNVERIFIED']);

export const ProblemGroupsRequestContract = Schema.Struct({
  ...targetRequest,
  /** Where the item keys of every group start; pass `nextItemKeyOffset` for the next page of the same attempt. */
  itemKeyOffset: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: MAX_ITEM_KEY_OFFSET, minimum: 0 }))),
});
export const ProblemGroupsResponseContract = Schema.Struct({
  /** The distinct items held back in the observed attempt; one item with two reasons counts once. Absent when unknown. */
  affectedItems: Schema.optionalKey(ItemCountSchema),
  /** Why the observed attempt as a whole produced no file. */
  attemptReason: Schema.optionalKey(Schema.Struct({ guidance: GuidanceSchema, reason: Schema.String })),
  coverage: CoverageSchema,
  /**
   * Entries neither the stored report nor the per-item record keeps, so their items are in no group. Absent when no
   * report was kept at all.
   */
  entriesOmitted: Schema.optionalKey(Schema.Struct({ heldBack: Count, notes: Count, settings: Count })),
  /** Offers the Tenant excluded from this target now, whatever any attempt observed. */
  excludedByTenant: Count,
  groups: Schema.Array(
    Schema.Struct({
      /** One page of the item keys of the group, from `itemKeyOffset`. */
      itemKeys: Schema.Array(ItemKeySchema),
      items: ItemCountSchema,
      /** `HELD_BACK` items are not in the file; a `NOTE` or a `SETTING` does not by itself keep an item out. */
      effect: FindingEffectSchema,
      guidance: GuidanceSchema,
      /** The fact of the item an owner found absent, when the reason is about one. */
      fact: Schema.optionalKey(Schema.String),
      reason: Schema.String,
    }),
  ),
  /**
   * What became of the listed items as of `comparedAttemptId`, the newest pass that judged the whole set. Absent before
   * such a pass.
   */
  itemChanges: Schema.optionalKey(
    Schema.Struct({
      comparedAttemptId: GenerationAttemptIdSchema,
      groups: Schema.Array(
        Schema.Struct({
          change: ItemChangeSchema,
          /** One page of the item keys of the group, from `itemKeyOffset`. */
          itemKeys: Schema.Array(ItemKeySchema),
          items: Count,
        }),
      ),
    }),
  ),
  /** Present when some group has more item keys than this page reaches. */
  nextItemKeyOffset: Schema.optionalKey(Count),
  targetId: PublicationTargetIdSchema,
});

export const ItemExplanationRequestContract = Schema.Struct({
  item: ItemIdentitySchema,
  targetId: PublicationTargetIdSchema,
});
export const ItemExplanationResponseContract = Schema.Struct({
  /**
   * What is known about this item. `NOT_DETERMINED` is not "included": whether the issued file lists the item is
   * `inPublishedRevision`, and an item the observed attempt did not name is not proven eligible. `AWAITING_REFRESH` says
   * that the observed attempt is superseded, so it says nothing about the item now; it promises neither a place in the
   * file nor a refusal.
   */
  conclusion: Schema.Literals([
    'AWAITING_REFRESH',
    'EXCLUDED_BY_TENANT',
    'HELD_BACK_IN_LATEST_ATTEMPT',
    'NOTHING_PUBLISHED',
    'NOT_DETERMINED',
  ]),
  /** Absent when no pass that judged the whole set listed or ended the item. */
  change: Schema.optionalKey(ItemChangeSchema),
  configurationSelected: Schema.optionalKey(Schema.Boolean),
  coverage: CoverageSchema,
  excludedByTenant: Schema.Boolean,
  findings: Schema.Array(
    Schema.Struct({
      detail: Schema.optionalKey(Schema.String),
      effect: FindingEffectSchema,
      guidance: GuidanceSchema,
      reason: Schema.String,
    }),
  ),
  /**
   * Whether the file of the published revision lists the item, which is what was issued, apart from what a later
   * attempt found. Absent when nothing is published or what it lists was not recorded.
   */
  inPublishedRevision: Schema.optionalKey(Schema.Boolean),
  itemKey: ItemKeySchema,
  publishedRevision: Schema.optionalKey(Schema.Struct({ issuedAt: Instant, revisionId: PublicationRevisionIdSchema })),
  recipientCategoryOverride: Schema.optionalKey(Schema.String),
  targetId: PublicationTargetIdSchema,
});

export const OperationOutcomeRequestContract = Schema.Struct({
  operation: Schema.Union([
    Schema.TaggedStruct('Activation', { activationEpoch: ActivationEpochSchema }),
    Schema.TaggedStruct('Configuration', { configurationVersion: ConfigurationVersionSchema }),
    Schema.TaggedStruct('Refresh', { refreshIntentId: RefreshIntentIdSchema }),
    Schema.TaggedStruct('Withdrawal', { withdrawalId: WithdrawalIdSchema }),
  ]),
  targetId: PublicationTargetIdSchema,
});
/** What became of one recorded operation. An accepted request and its effect are different facts. */
export const OperationOutcomeResponseContract = Schema.Union([
  Schema.TaggedStruct('NotFound', {}),
  Schema.TaggedStruct('ActivationOutcome', {
    /** Whether any revision of that epoch was issued. */
    issuedInEpoch: Schema.Boolean,
    recordedAt: Instant,
    requestedByCaller: Schema.Boolean,
  }),
  Schema.TaggedStruct('ConfigurationOutcome', {
    effective: Schema.Boolean,
    /** Whether the published revision was built on exactly this version. */
    publishedOnIt: Schema.Boolean,
    recordedAt: Instant,
    requestedByCaller: Schema.Boolean,
  }),
  Schema.TaggedStruct('RefreshOutcome', {
    attemptId: Schema.optionalKey(GenerationAttemptIdSchema),
    /** Whether the revision of the attempt that satisfied the request was issued. */
    issued: Schema.Boolean,
    recordedAt: Instant,
    requestedByCaller: Schema.Boolean,
    state: Schema.Literals(['REJECTED', 'REQUESTED', 'SATISFIED', 'UNRESOLVED']),
  }),
  Schema.TaggedStruct('WithdrawalOutcome', {
    epoch: Schema.Int,
    paths: Schema.Array(PathEffectSchema),
    recordedAt: Instant,
    requestedByCaller: Schema.Boolean,
    /** `COMPLETE` only when every path is proven stopped. */
    state: Schema.Literals(['ACCEPTED', 'COMPLETE', 'PARTIALLY_VERIFIED']),
  }),
]);
