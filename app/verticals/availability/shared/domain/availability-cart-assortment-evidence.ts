import { AvailabilityInstantSchema } from '@app/availability-contracts/current-availability-values';
import { Schema } from 'effect';

import { AvailabilitySubjectSchema } from './availability-subject.ts';

const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());

/**
 * The purchasing subject an Assortment PURCHASE decision was made for, as Assortment names it: a Guest by the owner-issued
 * evidence, a Retail Customer by the exact Profile, a Counterparty Buyer by the Counterparty (not by a purchasing
 * profile: Assortment evidence carries no profile of a Counterparty).
 */
export const AvailabilityCartAssortmentSubjectSchema = Schema.Union([
  Schema.Struct({ guestEvidenceRef: reference, kind: Schema.Literal('GUEST') }),
  Schema.Struct({ kind: Schema.Literal('RETAIL_PROFILE'), profileRef: reference }),
  Schema.Struct({ counterpartyRef: reference, kind: Schema.Literal('COUNTERPARTY') }),
]);
export type AvailabilityCartAssortmentSubject = typeof AvailabilityCartAssortmentSubjectSchema.Type;

/**
 * What Assortment can truthfully state about the PURCHASE evidence it issued for a Cart: the subject, the exact Selection
 * and the purpose its decision was made for, the outcome, and whether its own proofs still hold. It carries no quantity
 * and no purchasing context: Assortment decides eligibility of a Selection, not an amount or a Cart. Matching the summed
 * demand against stock is Availability's own check, never an Assortment claim.
 */
export const AvailabilityCartAssortmentAnswerSchema = Schema.Struct({
  /** CURRENT when the owner proves the decision's material facts and sets still hold; STALE when they do not. */
  currentness: Schema.Literals(['CURRENT', 'STALE']),
  decidedAt: AvailabilityInstantSchema,
  evidenceRef: reference,
  outcome: Schema.Literals(['ELIGIBLE', 'INELIGIBLE', 'INDETERMINATE']),
  purpose: Schema.Literal('PURCHASE'),
  selection: AvailabilitySubjectSchema.fields.selection,
  sourceRevisionRefs: Schema.Array(reference).check(Schema.isMinLength(1)),
  subject: AvailabilityCartAssortmentSubjectSchema,
});
export type AvailabilityCartAssortmentAnswer = typeof AvailabilityCartAssortmentAnswerSchema.Type;
