import { Schema } from 'effect';

export { AvailabilityDecisionOutcomeSchema } from '@app/availability-contracts/current-availability-values';

const AvailabilityEvidenceOwnerSchema = Schema.Literals([
  'CATALOG',
  'COMMERCE_PURCHASING_CONTEXT',
  'ASSORTMENT',
  'INVENTORY',
  'AVAILABILITY_POLICY',
]);

export const AvailabilityOwnerEvidenceUnavailable = Schema.TaggedError<Error>()(
  'AvailabilityOwnerEvidenceUnavailable',
  {
    owner: AvailabilityEvidenceOwnerSchema,
  },
);
export type AvailabilityOwnerEvidenceUnavailableError = InstanceType<typeof AvailabilityOwnerEvidenceUnavailable>;

export const AvailabilityOwnerEvidenceUnverifiable = Schema.TaggedError<Error>()(
  'AvailabilityOwnerEvidenceUnverifiable',
  {
    owner: AvailabilityEvidenceOwnerSchema,
  },
);
export type AvailabilityOwnerEvidenceUnverifiableError = InstanceType<typeof AvailabilityOwnerEvidenceUnverifiable>;

export type AvailabilityOwnerFailure =
  | AvailabilityOwnerEvidenceUnavailableError
  | AvailabilityOwnerEvidenceUnverifiableError;
