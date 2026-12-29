import {
  AvailabilityPurchaseDemandOccurrenceSchema,
  AvailabilityRequestedQuantitySchema,
} from '@app/availability-contracts/current-availability-values';
import { CatalogSelectionWithQuantitySchema } from '@app/catalog-selection-contracts/catalog-selection-evidence';
import { Schema } from 'effect';

import { AvailabilityPurchasingContextSchema } from './availability-subject.ts';

const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());

/**
 * What Availability keeps of one candidate decision so that it can ask the owners about exactly the same use again: the
 * preparation the Cart candidate named (exact Selection, the independent occurrences, the Assortment evidence reference),
 * the use it was decided for and the Commerce context snapshot the Selection was decided in (references only). The
 * snapshot fixes the Channel, Market and Storefront facts; its currentness is never taken from it, a verification asks
 * Customer Context again.
 */
export const StoredCartPreparationSchema = Schema.Struct({
  preparation: Schema.Struct({
    assortmentEvidenceRef: reference,
    demand: Schema.Array(AvailabilityPurchaseDemandOccurrenceSchema),
    quantity: AvailabilityRequestedQuantitySchema,
    representedInBundle: Schema.Boolean,
    /** Present only for a checkout submission (#2148); a binding without it was issued for a Cart preparation. */
    requestedUse: Schema.optionalKey(Schema.Literal('CHECKOUT_SUBMISSION')),
    selection: CatalogSelectionWithQuantitySchema.fields.selection,
  }),
  purchasingContext: AvailabilityPurchasingContextSchema,
});
export type StoredCartPreparation = typeof StoredCartPreparationSchema.Type;

/** One issuance of Cart evidence, as Availability keeps it. */
export const CartEvidenceBindingSchema = Schema.Struct({
  candidateDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  contextDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  issuedAt: Schema.DateTimeUtcFromDate,
  operation: Schema.Literals(['READ', 'PREPARE']),
  outcome: Schema.Literals(['AVAILABLE', 'UNAVAILABLE']),
  request: Schema.Json,
  subjectKind: Schema.Literals(['GUEST', 'RETAIL_PROFILE', 'COUNTERPARTY']),
  subjectRef: reference,
  validUntil: Schema.DateTimeUtcFromDate,
});
export type CartEvidenceBinding = typeof CartEvidenceBindingSchema.Type;
