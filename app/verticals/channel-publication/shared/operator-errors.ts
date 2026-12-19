import { Schema } from 'effect';

/*
 * The refusals of the operator operations of Channel Publication (#1743). Each has one tag and one code, carries no
 * payload, address, owner text or SQL, and its names tell the Action transport generator the HTTP class it has.
 */

/** Another target of the Tenant already publishes this exact context. */
const publicationTargetAlreadyExistsFields = { code: Schema.Literal('publication_target_already_exists') };
const publicationTargetAlreadyExistsContract = Schema.TaggedStruct(
  'PublicationTargetAlreadyExists',
  publicationTargetAlreadyExistsFields,
);
export const PublicationTargetAlreadyExists = Schema.TaggedError<typeof publicationTargetAlreadyExistsContract.Type>()(
  'PublicationTargetAlreadyExists',
  publicationTargetAlreadyExistsFields,
);

/** Another target of the Tenant holds this recipient registration. */
const registrationScopeClaimedFields = { code: Schema.Literal('registration_scope_claimed') };
const registrationScopeClaimedContract = Schema.TaggedStruct(
  'RegistrationScopeClaimed',
  registrationScopeClaimedFields,
);
export const RegistrationScopeClaimed = Schema.TaggedError<typeof registrationScopeClaimedContract.Type>()(
  'RegistrationScopeClaimed',
  registrationScopeClaimedFields,
);

/** The target holds or has held another registration; a different recipient needs a new target. */
const registrationChangeRefusedFields = { code: Schema.Literal('registration_change_conflict') };
const registrationChangeRefusedContract = Schema.TaggedStruct(
  'RegistrationChangeRefused',
  registrationChangeRefusedFields,
);
export const RegistrationChangeRefused = Schema.TaggedError<typeof registrationChangeRefusedContract.Type>()(
  'RegistrationChangeRefused',
  registrationChangeRefusedFields,
);

/** The target holds no recipient registration. */
const registrationNotHeldFields = { code: Schema.Literal('registration_not_held') };
const registrationNotHeldContract = Schema.TaggedStruct('RegistrationNotHeld', registrationNotHeldFields);
export const RegistrationNotHeld = Schema.TaggedError<typeof registrationNotHeldContract.Type>()(
  'RegistrationNotHeld',
  registrationNotHeldFields,
);

/** The registration is not one the format of the target takes. */
const registrationInvalidFields = { code: Schema.Literal('recipient_registration_invalid') };
const registrationInvalidContract = Schema.TaggedStruct('RegistrationInvalid', registrationInvalidFields);
export const RegistrationInvalid = Schema.TaggedError<typeof registrationInvalidContract.Type>()(
  'RegistrationInvalid',
  registrationInvalidFields,
);

/** An owner does not confirm the declared context: it refused, found it absent or named another value. */
const publicationContextRefusedFields = { code: Schema.Literal('publication_context_refused') };
const publicationContextRefusedContract = Schema.TaggedStruct(
  'PublicationContextRefused',
  publicationContextRefusedFields,
);
export const PublicationContextRefused = Schema.TaggedError<typeof publicationContextRefusedContract.Type>()(
  'PublicationContextRefused',
  publicationContextRefusedFields,
);

/** An owner could not be asked or gave no usable answer; nothing is verified from a default. */
const contextVerificationUnavailableFields = { code: Schema.Literal('context_verification_unavailable') };
const contextVerificationUnavailableContract = Schema.TaggedStruct(
  'ContextVerificationUnavailable',
  contextVerificationUnavailableFields,
);
export const ContextVerificationUnavailable = Schema.TaggedError<typeof contextVerificationUnavailableContract.Type>()(
  'ContextVerificationUnavailable',
  contextVerificationUnavailableFields,
);

/** No derivation of the public address is bound, so no target can be given one. */
const publicKeyUnavailableFields = { code: Schema.Literal('public_key_unavailable') };
const publicKeyUnavailableContract = Schema.TaggedStruct('PublicKeyUnavailable', publicKeyUnavailableFields);
export const PublicKeyUnavailable = Schema.TaggedError<typeof publicKeyUnavailableContract.Type>()(
  'PublicKeyUnavailable',
  publicKeyUnavailableFields,
);

/** The configuration version the caller saw is not the effective one. */
const configurationVersionConflictFields = { code: Schema.Literal('configuration_version_conflict') };
const configurationVersionConflictContract = Schema.TaggedStruct(
  'ConfigurationVersionConflict',
  configurationVersionConflictFields,
);
export const ConfigurationVersionConflict = Schema.TaggedError<typeof configurationVersionConflictContract.Type>()(
  'ConfigurationVersionConflict',
  configurationVersionConflictFields,
);

/** The activation epoch the caller saw is not the current one. */
const activationEpochConflictFields = { code: Schema.Literal('activation_epoch_conflict') };
const activationEpochConflictContract = Schema.TaggedStruct('ActivationEpochConflict', activationEpochConflictFields);
export const ActivationEpochConflict = Schema.TaggedError<typeof activationEpochConflictContract.Type>()(
  'ActivationEpochConflict',
  activationEpochConflictFields,
);

/** The refresh schedule version the caller saw is not the current one. */
const scheduleVersionConflictFields = { code: Schema.Literal('refresh_schedule_version_conflict') };
const scheduleVersionConflictContract = Schema.TaggedStruct('ScheduleVersionConflict', scheduleVersionConflictFields);
export const ScheduleVersionConflict = Schema.TaggedError<typeof scheduleVersionConflictContract.Type>()(
  'ScheduleVersionConflict',
  scheduleVersionConflictFields,
);

/** The value is not one the format or the owner knows. */
const configurationValueRefusedFields = { code: Schema.Literal('configuration_value_refused') };
const configurationValueRefusedContract = Schema.TaggedStruct(
  'ConfigurationValueRefused',
  configurationValueRefusedFields,
);
export const ConfigurationValueRefused = Schema.TaggedError<typeof configurationValueRefusedContract.Type>()(
  'ConfigurationValueRefused',
  configurationValueRefusedFields,
);

/** The owner of the named record could not confirm it. */
const configurationVerificationUnavailableFields = { code: Schema.Literal('configuration_verification_unavailable') };
const configurationVerificationUnavailableContract = Schema.TaggedStruct(
  'ConfigurationVerificationUnavailable',
  configurationVerificationUnavailableFields,
);
export const ConfigurationVerificationUnavailable = Schema.TaggedError<
  typeof configurationVerificationUnavailableContract.Type
>()('ConfigurationVerificationUnavailable', configurationVerificationUnavailableFields);

/** The declared output is not the one the target publishes. */
const targetOutputMismatchFields = { code: Schema.Literal('target_output_conflict') };
const targetOutputMismatchContract = Schema.TaggedStruct('TargetOutputMismatch', targetOutputMismatchFields);
export const TargetOutputMismatch = Schema.TaggedError<typeof targetOutputMismatchContract.Type>()(
  'TargetOutputMismatch',
  targetOutputMismatchFields,
);

/** The operation is one of a product feed; a sitemap has none. */
const targetNotAFeedFields = { code: Schema.Literal('target_is_not_a_feed') };
const targetNotAFeedContract = Schema.TaggedStruct('TargetNotAFeed', targetNotAFeedFields);
export const TargetNotAFeed = Schema.TaggedError<typeof targetNotAFeedContract.Type>()(
  'TargetNotAFeed',
  targetNotAFeedFields,
);

/** The target holds no active publication intent. */
const targetNotActiveFields = { code: Schema.Literal('target_not_active') };
const targetNotActiveContract = Schema.TaggedStruct('TargetNotActive', targetNotActiveFields);
export const TargetNotActive = Schema.TaggedError<typeof targetNotActiveContract.Type>()(
  'TargetNotActive',
  targetNotActiveFields,
);

/** The target is still active; withdraw it first. */
const targetStillActiveFields = { code: Schema.Literal('target_lifecycle_active') };
const targetStillActiveContract = Schema.TaggedStruct('TargetStillActive', targetStillActiveFields);
export const TargetStillActive = Schema.TaggedError<typeof targetStillActiveContract.Type>()(
  'TargetStillActive',
  targetStillActiveFields,
);

/** Recovery never activates a feed; a new activation is a separate intent. */
const feedReactivationRefusedFields = { code: Schema.Literal('target_lifecycle_withdrawn') };
const feedReactivationRefusedContract = Schema.TaggedStruct('FeedReactivationRefused', feedReactivationRefusedFields);
export const FeedReactivationRefused = Schema.TaggedError<typeof feedReactivationRefusedContract.Type>()(
  'FeedReactivationRefused',
  feedReactivationRefusedFields,
);
