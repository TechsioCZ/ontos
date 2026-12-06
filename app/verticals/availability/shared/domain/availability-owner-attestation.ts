import type { OperationalScope } from '@app/core-runtime';
import { Schema } from 'effect';

import { AvailabilityMaterialEvidenceSchema } from './availability-currentness.ts';
import type { AvailabilitySubject, AvailabilityUseBoundary } from './availability-subject.ts';

/** The owner attests that its fact is Current for the exact use, or says that it is not. */
export const AvailabilityOwnerAttestationSchema = Schema.Union([
  Schema.TaggedStruct('CURRENT', { materialEvidence: AvailabilityMaterialEvidenceSchema }),
  Schema.TaggedStruct('NOT_CURRENT', { reason: Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()) }),
]);
export type AvailabilityOwnerAttestation = typeof AvailabilityOwnerAttestationSchema.Type;

export interface AvailabilityAttestationRequest {
  readonly scope: OperationalScope;
  readonly subject: AvailabilitySubject;
  readonly useBoundary: AvailabilityUseBoundary;
}
