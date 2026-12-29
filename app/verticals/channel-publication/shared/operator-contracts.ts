import { Schema } from 'effect';

import { PublicationContextSchema } from '../src/domain/context.ts';
import {
  ActivationEpochSchema,
  ConfigurationVersionSchema,
  PublicationTargetIdSchema,
} from '../src/domain/identifiers.ts';
import { OfferSelectionSchema } from '../src/domain/items.ts';
import { PublicationOutputSchema } from '../src/domain/outputs.ts';
import { RecipientRegistrationSchema } from '../src/domain/registration.ts';
import {
  CatalogCategoryIdSchema,
  CategoryMappingValueSchema,
  OfferOverrideValueSchema,
  RecipientCategoryListSchema,
} from '../src/feeds/configuration.ts';
import { MAX_REFRESH_INTERVAL_SECONDS, MIN_REFRESH_INTERVAL_SECONDS } from '../src/operations/refresh-interval.ts';
import { WithdrawalIdSchema } from './lifecycle-identifiers.ts';

/*
 * Wire contracts of the operator Actions of Channel Publication (#1743). Every change names what the caller saw
 * (configuration version, activation epoch or schedule version), so a request made from an outdated view is refused
 * instead of applied over a newer decision. A result states what was accepted; acceptance of a refresh is never a
 * statement that anything was issued.
 */

/** The most complete Product Configurations one request selects or deselects. */
const MAX_SELECTIONS_PER_REQUEST = 100;

const DisplayNameSchema = Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(200));
export const RefreshIntentIdSchema = Schema.String.check(Schema.isUUID(), Schema.isLowercased()).pipe(
  Schema.brand('PublicationRefreshIntentId'),
);
const ChangeOutcomeSchema = Schema.Literals(['UNCHANGED', 'UPDATED']);

/** The configuration version of the target the caller saw. */
const configurationBasis = {
  expectedConfigurationVersion: ConfigurationVersionSchema,
  targetId: PublicationTargetIdSchema,
};
/** The activation epoch of the target the caller saw; 0 for a feed that was never activated. */
const epochBasis = { expectedActivationEpoch: ActivationEpochSchema, targetId: PublicationTargetIdSchema };

/** What a configuration change did: the version now in force, and whether the published file stopped being served. */
const configurationOutcome = {
  configurationVersion: ConfigurationVersionSchema,
  /** A restriction was added: the published file is not served again before a rebuild. */
  invalidated: Schema.Boolean,
  outcome: ChangeOutcomeSchema,
  refreshIntentId: Schema.optionalKey(RefreshIntentIdSchema),
};

export const CreateTargetPayloadSchema = Schema.Struct({
  context: PublicationContextSchema,
  displayName: Schema.optionalKey(DisplayNameSchema),
  registration: Schema.optionalKey(RecipientRegistrationSchema),
});

/** A created feed has no intent to publish; creation is neither activation nor issuance. */
export const CreateTargetResultSchema = Schema.Struct({
  activationEpoch: ActivationEpochSchema,
  configurationVersion: ConfigurationVersionSchema,
  intentState: Schema.Literals(['ACTIVE', 'NEVER_ACTIVATED']),
  output: PublicationOutputSchema,
  refreshIntentId: Schema.optionalKey(RefreshIntentIdSchema),
  targetId: PublicationTargetIdSchema,
});

const SelectionListSchema = Schema.Array(OfferSelectionSchema).check(Schema.isMaxLength(MAX_SELECTIONS_PER_REQUEST));

export const UpdateConfigurationPayloadSchema = Schema.Struct({
  ...configurationBasis,
  /** The recipient categories a mapping is checked against; `null` removes the list, and then no category is published. */
  categoryList: RecipientCategoryListSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  deselectConfigurations: Schema.optionalKey(SelectionListSchema),
  /** `null` removes the name. */
  displayName: DisplayNameSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  /** Only for a target that never held another registration: a different recipient is a different target. */
  registration: Schema.optionalKey(RecipientRegistrationSchema),
  selectConfigurations: Schema.optionalKey(SelectionListSchema),
});
export const UpdateConfigurationResultSchema = Schema.Struct(configurationOutcome);

export const SetCategoryMappingPayloadSchema = Schema.Struct({
  ...configurationBasis,
  categoryId: CatalogCategoryIdSchema,
  /** `null` removes the mapping. */
  mapping: Schema.OptionFromNullOr(CategoryMappingValueSchema),
});
export const SetCategoryMappingResultSchema = Schema.Struct(configurationOutcome);

export const SetOfferOverridePayloadSchema = Schema.Struct({
  ...configurationBasis,
  /** `null` removes the override. */
  override: Schema.OptionFromNullOr(OfferOverrideValueSchema),
  selection: OfferSelectionSchema,
});
export const SetOfferOverrideResultSchema = Schema.Struct(configurationOutcome);

/** Removing an exclusion only restores the standard eligibility rules; it never forces an offer into the file. */
export const ChangeExclusionPayloadSchema = Schema.Struct({
  ...configurationBasis,
  excluded: Schema.Boolean,
  selection: OfferSelectionSchema,
});
export const ChangeExclusionResultSchema = Schema.Struct(configurationOutcome);

export const SetRefreshIntervalPayloadSchema = Schema.Struct({
  expectedScheduleVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  intervalSeconds: Schema.Int.check(
    Schema.isBetween({ maximum: MAX_REFRESH_INTERVAL_SECONDS, minimum: MIN_REFRESH_INTERVAL_SECONDS }),
  ),
  targetId: PublicationTargetIdSchema,
});
export const SetRefreshIntervalResultSchema = Schema.Struct({
  intervalSeconds: Schema.Int,
  outcome: ChangeOutcomeSchema,
  scheduleVersion: Schema.Int,
});

export const ActivateFeedPayloadSchema = Schema.Struct({ ...epochBasis, output: PublicationOutputSchema });
export const ActivateFeedResultSchema = Schema.Struct({
  activationEpoch: ActivationEpochSchema,
  outcome: Schema.Literals(['ACTIVATED', 'ALREADY_ACTIVE']),
  refreshIntentId: Schema.optionalKey(RefreshIntentIdSchema),
});

export const DeactivateFeedPayloadSchema = Schema.Struct({ ...epochBasis, output: PublicationOutputSchema });
/** The answer of a withdrawal. Proof that every path stopped is a separate, later fact. */
export const DeactivateFeedResultSchema = Schema.Struct({
  activationEpoch: Schema.optionalKey(ActivationEpochSchema),
  outcome: Schema.Literals(['WITHDRAWN', 'ALREADY_WITHDRAWN', 'NOT_WITHDRAWN']),
  reason: Schema.optionalKey(Schema.Literals(['EPOCH_NOT_REACHED', 'NOTHING_TO_WITHDRAW', 'STALE_EPOCH'])),
  withdrawalId: Schema.optionalKey(WithdrawalIdSchema),
});

export const RequestManualRefreshPayloadSchema = Schema.Struct(epochBasis);
/** The request was recorded. It is not an issuance; its outcome is read by the returned id. */
export const RequestManualRefreshResultSchema = Schema.Struct({
  activationEpoch: ActivationEpochSchema,
  outcome: Schema.Literal('REQUESTED'),
  refreshIntentId: RefreshIntentIdSchema,
});

export const RecoverTargetPayloadSchema = Schema.Struct(epochBasis);
export const RecoverTargetResultSchema = Schema.Struct({
  activationEpoch: ActivationEpochSchema,
  /**
   * `IN_PROGRESS`: an attempt still holds the target. `ALREADY_CURRENT`: the published revision is the one the current
   * intent and configuration ask for. `REFRESH_REQUESTED`: a new attempt was requested. `REAUTHORIZED`: a withdrawn
   * sitemap was given a new activation epoch.
   */
  outcome: Schema.Literals(['ALREADY_CURRENT', 'IN_PROGRESS', 'REAUTHORIZED', 'REFRESH_REQUESTED']),
  refreshIntentId: Schema.optionalKey(RefreshIntentIdSchema),
});

export const AttestRegistrationReleasePayloadSchema = Schema.Struct({
  /** The operator's own reference to the evidence that the recipient no longer reads this source for the target. */
  attestationRef: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(500)),
  targetId: PublicationTargetIdSchema,
});
export const AttestRegistrationReleaseResultSchema = Schema.Struct({
  outcome: Schema.Literals(['ALREADY_RELEASED', 'RELEASED']),
  releasedOfferKeys: Schema.Int,
});
