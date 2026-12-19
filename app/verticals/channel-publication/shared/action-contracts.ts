import { Schema } from 'effect';

import { OwnerKeySchema } from '../src/domain/context.ts';
import { ChannelSchema } from '../src/domain/identifiers.ts';
import { DueReasonSchema } from '../src/refresh/policy.ts';
import { RevisionIssuanceIdSchema, WithdrawalIdSchema } from './lifecycle-identifiers.ts';

/*
 * Wire contracts of the Channel Publication Actions, exported here so the generated HTTP transport and the manifest
 * can name them. The operator Actions are declared in `operator-contracts.ts`; an Action that is still a fail-closed
 * stub has an empty contract.
 */

export {
  ActivateFeedPayloadSchema,
  ActivateFeedResultSchema,
  AttestRegistrationReleasePayloadSchema,
  AttestRegistrationReleaseResultSchema,
  ChangeExclusionPayloadSchema,
  ChangeExclusionResultSchema,
  CreateTargetPayloadSchema,
  CreateTargetResultSchema,
  DeactivateFeedPayloadSchema,
  DeactivateFeedResultSchema,
  RecoverTargetPayloadSchema,
  RecoverTargetResultSchema,
  RequestManualRefreshPayloadSchema,
  RequestManualRefreshResultSchema,
  SetCategoryMappingPayloadSchema,
  SetCategoryMappingResultSchema,
  SetOfferOverridePayloadSchema,
  SetOfferOverrideResultSchema,
  SetRefreshIntervalPayloadSchema,
  SetRefreshIntervalResultSchema,
  UpdateConfigurationPayloadSchema,
  UpdateConfigurationResultSchema,
} from './operator-contracts.ts';

const canonicalUuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
/** The brands are those of the domain identifiers, so a payload value is accepted where the lifecycle takes one. */
const PublicationRevisionId = canonicalUuid.pipe(Schema.brand('PublicationRevisionId'));
const PublicationTargetId = canonicalUuid.pipe(Schema.brand('PublicationTargetId'));
const StorefrontApplicationId = canonicalUuid.pipe(Schema.brand('PublicationStorefrontApplicationUuid'));
/** How an owner names one statement, and what within it the statement is about. */
const statementKey = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200));
const SignalKey = statementKey.pipe(Schema.brand('PublicationSignalKey'));
const SubjectKey = statementKey.pipe(Schema.brand('PublicationSubjectKey'));

/** The revision to make the published one, and the revision the caller saw as published when it decided to switch. */
export const IssueRevisionPayloadSchema = Schema.Struct({
  expectedPreviousRevisionId: Schema.optionalKey(PublicationRevisionId),
  revisionId: PublicationRevisionId,
});

/** `ALREADY_ISSUED` repeats the answer of an issuance that took effect; it writes nothing and says whether it still stands. */
export const IssueRevisionResultSchema = Schema.Struct({
  issuanceId: RevisionIssuanceIdSchema,
  outcome: Schema.Literals(['ISSUED', 'ALREADY_ISSUED']),
  revisionId: PublicationRevisionId,
  stillPublished: Schema.Boolean,
});

/** The target the scheduler sees as due. The Action decides again under the target's lock. */
export const AdmitScheduledRefreshPayloadSchema = Schema.Struct({ targetId: PublicationTargetId });

export const AdmitScheduledRefreshResultSchema = Schema.Struct({
  activationEpoch: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  outcome: Schema.Literals(['ADMITTED', 'NOT_ACTIVE', 'NOT_DUE']),
  reason: Schema.optionalKey(DueReasonSchema),
});

/** The same admission asked by the Tenant's enrolled integration, so the build it names may ask owners (#1722). */
export const AdmitOwnerRefreshPayloadSchema = Schema.Struct({
  ...AdmitScheduledRefreshPayloadSchema.fields,
  /** The delivery only takes in what the target's owners say changed (#1739); no build is requested. */
  signalsOnly: Schema.optionalKey(Schema.Literal(true)),
});
export const AdmitOwnerRefreshResultSchema = AdmitScheduledRefreshResultSchema;

/** An owner's statement that what was built from it before may no longer be served. `signalKey` is the owner's name of it. */
export const RecordInvalidationPayloadSchema = Schema.Struct({
  /** Narrows the statement to this Channel's targets that materially depend on the owner. */
  channel: Schema.optionalKey(ChannelSchema),
  observedAt: Schema.DateTimeUtcFromString,
  owner: OwnerKeySchema,
  reason: Schema.Literals(['OWNER_SIGNAL', 'REVOCATION']),
  signalKey: SignalKey,
  storefrontApplicationId: StorefrontApplicationId,
  subjectKey: Schema.optionalKey(SubjectKey),
});

export const RecordInvalidationResultSchema = Schema.Struct({
  alreadyRecorded: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  invalidatedTargetIds: Schema.Array(PublicationTargetId),
});

/** The target and the activation epoch the request was made for: a request of another epoch never stops the current one. */
export const WithdrawTargetPayloadSchema = Schema.Struct({
  activationEpoch: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  targetId: PublicationTargetId,
});

/** Withdrawn, or already withdrawn in that epoch with the withdrawal that took effect, or not withdrawn and why. */
export const WithdrawTargetResultSchema = Schema.Struct({
  activationEpoch: Schema.optionalKey(Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))),
  outcome: Schema.Literals(['WITHDRAWN', 'ALREADY_WITHDRAWN', 'NOT_WITHDRAWN']),
  reason: Schema.optionalKey(Schema.Literals(['EPOCH_NOT_REACHED', 'NOTHING_TO_WITHDRAW', 'STALE_EPOCH'])),
  withdrawalId: Schema.optionalKey(WithdrawalIdSchema),
});
