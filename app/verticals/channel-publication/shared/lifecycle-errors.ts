import { Schema } from 'effect';

/*
 * What the publication lifecycle refuses or cannot do (#1734, #1735, #1737). No error carries bytes, an address, a key,
 * a digest or SQL text. The tags and codes also name the HTTP class an Action transport generator derives from them.
 */

/** Every reason the switch of the published revision is refused; the database states each one except the three noted. */
export const SWITCH_REFUSAL_REASONS = [
  'ACTIVATION_EPOCH_CHANGED',
  'ARTIFACTS_INCOMPLETE',
  'CONFIGURATION_SUPERSEDED',
  'EVIDENCE_EXPIRED',
  'INVALIDATED_AFTER_EVIDENCE',
  'NOT_COMPLETED',
  'OLDER_THAN_PUBLISHED',
  'PUBLISHED_REVISION_CHANGED',
  'REGISTRATION_NOT_HELD',
  'REVISION_UNKNOWN',
  'TARGET_NOT_ACTIVE',
] as const;
export const SwitchRefusalReasonSchema = Schema.Literals(SWITCH_REFUSAL_REASONS);

const revisionNotIssuableFields = {
  code: Schema.Literal('revision_not_issuable_conflict'),
  reasons: Schema.NonEmptyArray(SwitchRefusalReasonSchema),
};
const revisionNotIssuableContract = Schema.TaggedStruct('RevisionNotIssuable', revisionNotIssuableFields);
/** The candidate cannot become the published revision. Nothing was switched and nothing was written. */
export const RevisionNotIssuable = Schema.TaggedError<typeof revisionNotIssuableContract.Type>()(
  'RevisionNotIssuable',
  revisionNotIssuableFields,
);

const revisionUnknownFields = { code: Schema.Literal('revision_not_found') };
const revisionUnknownContract = Schema.TaggedStruct('RevisionUnknown', revisionUnknownFields);
/** No such revision of this target in this Tenant. Answered alike for a missing one and one of another target. */
export const RevisionUnknown = Schema.TaggedError<typeof revisionUnknownContract.Type>()(
  'RevisionUnknown',
  revisionUnknownFields,
);

const lifecycleUnavailableFields = { code: Schema.Literal('lifecycle_persistence_unavailable') };
const lifecycleUnavailableContract = Schema.TaggedStruct('LifecycleUnavailable', lifecycleUnavailableFields);
/** A stored fact could not be read or written. The statement, its parameters and its cause stay in the server log. */
export const LifecycleUnavailable = Schema.TaggedError<typeof lifecycleUnavailableContract.Type>()(
  'LifecycleUnavailable',
  lifecycleUnavailableFields,
);

const targetUnknownFields = { code: Schema.Literal('target_not_found') };
const targetUnknownContract = Schema.TaggedStruct('TargetUnknown', targetUnknownFields);
/** No such target in this Tenant. */
export const TargetUnknown = Schema.TaggedError<typeof targetUnknownContract.Type>()(
  'TargetUnknown',
  targetUnknownFields,
);

const attemptFencedFields = { code: Schema.Literal('attempt_fenced_conflict') };
const attemptFencedContract = Schema.TaggedStruct('AttemptFenced', attemptFencedFields);
/**
 * The attempt is not the running one the caller holds the fencing token of: a lease was taken, the attempt finished or
 * was superseded. A late worker writes nothing.
 */
export const AttemptFenced = Schema.TaggedError<typeof attemptFencedContract.Type>()(
  'AttemptFenced',
  attemptFencedFields,
);
