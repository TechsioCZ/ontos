/**
 * The consumer views of the three candidate-bound resolutions Customer Context issues evidence for (E29 #1950, #1959,
 * #1960, ADR-0041): Commerce Quantity, Purchase Currency and Payment Terms, the latter also for a Guest. A consumer asks
 * with the claims it holds (the candidate digest, the purchase-purpose context, the holder) and reads back only the
 * outcome tag and the candidate-bound evidence reference; the owner's own schemas decide the answer and conform to
 * these views. A view never states a verdict: the Cart verifies every reference again with its owner.
 */
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { PaymentTermRefSchema } from '@app/payment-term-catalog-contracts/resources/payment-term';
import { Schema } from 'effect';

import { PurchasePurposeOperationSchema } from './purchase-purpose-context.ts';

import {
  CurrencyEvidenceSchema,
  PaymentTermsEvidenceSchema,
  QuantityEvidenceSchema,
} from './purchase-candidate-evidence.ts';

const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const tenantId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('ResolutionTenantId')));
const resourceId = Schema.toEncoded(reference.pipe(Schema.brand('ResolutionResourceId')));
const channelId = Schema.toEncoded(reference.pipe(Schema.brand('ResolutionChannelId')));
const marketId = Schema.toEncoded(reference.pipe(Schema.brand('ResolutionMarketId')));
const sellingLegalEntityId = Schema.toEncoded(
  Schema.String.check(Schema.isUUID()).pipe(Schema.brand('ResolutionSellingLegalEntityId')),
);
const storefrontId = Schema.toEncoded(reference.pipe(Schema.brand('ResolutionStorefrontId')));
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);

/** The pre-write purchase candidate a resolution is bound to; every field is a claim the owner verifies. */
export const ResolutionCandidateBindingSchema = Schema.Struct({
  candidateDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  contextRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  continuity: Schema.optionalKey(Schema.Struct({ guestEvidenceRef: reference, guestSessionRef: reference })),
  counterpartyResourceId: Schema.optionalKey(resourceId),
  operation: Schema.optionalKey(PurchasePurposeOperationSchema),
});
export type ResolutionCandidateBinding = typeof ResolutionCandidateBindingSchema.Type;

export const ResolutionRetailProfileRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.customer-context'),
  resourceId,
  resourceType: Schema.Literal('commerce.customer-context.retail-customer-profile'),
  tenantId,
});
export const ResolutionCounterpartyProfileRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.customer-context'),
  resourceId,
  resourceType: Schema.Literal('commerce.customer-context.counterparty-purchasing-profile'),
  tenantId,
});
export const ResolutionProfileRefSchema = Schema.Union([
  ResolutionRetailProfileRefSchema,
  ResolutionCounterpartyProfileRefSchema,
]);

export const ResolutionAuthorizationSubjectSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('RETAIL') }),
  Schema.Struct({
    counterpartyRef: Schema.Struct({
      moduleId: Schema.Literal('party.registry'),
      resourceId,
      resourceType: Schema.Literal('party.registry.counterparty'),
      tenantId,
    }),
    kind: Schema.Literal('COUNTERPARTY'),
  }),
]);

/** The commercial scope a Quantity and a Payment Terms resolution are asked for. */
export const ResolutionPurchasingScopeSchema = Schema.Struct({
  channelId,
  commerceMarketId: marketId,
  sellingLegalEntityId,
  storefrontId,
  tenantId,
});

/* Commerce Quantity (#1950). One line per occurrence of the candidate, named by the occurrence identity. */
export const QuantityResolutionLineRequestSchema = Schema.Struct({
  lineId: resourceId,
  requestedQuantity: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(80),
    Schema.isPattern(/^(?:[1-9]\d*(?:\.\d+)?|0\.0*[1-9]\d*)$/u),
  ),
  selection: CatalogSelectionSchema,
});

export const CommerceQuantityResolutionRequestViewSchema = Schema.Struct({
  at: instant,
  candidate: ResolutionCandidateBindingSchema,
  lines: Schema.Array(QuantityResolutionLineRequestSchema).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  purchasingContext: Schema.Struct({
    channelId,
    commerceMarketId: marketId,
    sellingLegalEntityId,
    storefrontId,
    tenantId,
  }),
  subject: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('GUEST') }),
    Schema.Struct({ kind: Schema.Literal('RETAIL'), profileRef: ResolutionRetailProfileRefSchema }),
    Schema.Struct({ kind: Schema.Literal('COUNTERPARTY'), profileRef: ResolutionCounterpartyProfileRefSchema }),
  ]),
});
export type CommerceQuantityResolutionRequestView = typeof CommerceQuantityResolutionRequestViewSchema.Type;

/** The outcome tag of a Quantity resolution; only a permitted or rejected answer carries candidate-bound evidence. */
export const CommerceQuantityResolutionResponseViewSchema = Schema.Union([
  Schema.TaggedStruct('COMMERCE_QUANTITY_PERMITTED', { evidence: Schema.optionalKey(QuantityEvidenceSchema) }),
  Schema.TaggedStruct('COMMERCE_QUANTITY_REJECTED', {
    evidence: Schema.optionalKey(QuantityEvidenceSchema),
    /** The owner's reason class of the refusal (additive): the caller names it, never the limit behind it. */
    reason: Schema.optionalKey(
      Schema.Literals([
        'NORMALIZATION_REQUIRED',
        'BELOW_MINIMUM',
        'ABOVE_MAXIMUM',
        'NOT_MULTIPLE',
        'PHYSICAL_NOT_MULTIPLE',
      ]),
    ),
  }),
  ...(
    [
      'COMMERCE_QUANTITY_CONTEXT_REFUSED',
      'MISSING_COMMERCE_QUANTITY_POLICY',
      'INCONSISTENT_COMMERCE_QUANTITY_POLICY',
      'BROKEN_COMMERCE_QUANTITY_ASSIGNMENT',
      'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE',
    ] as const
  ).map((tag) => Schema.TaggedStruct(tag, {})),
]);
export type CommerceQuantityResolutionResponseView = typeof CommerceQuantityResolutionResponseViewSchema.Type;

/* Purchase Currency (#1959). */
export const PurchaseCurrencyResolutionRequestViewSchema = Schema.Struct({
  contextRevision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1500)),
  explicitChoice: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u))),
  purchasingContext: Schema.Struct({
    candidateDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
    candidateOperation: Schema.optionalKey(PurchasePurposeOperationSchema),
    channelId,
    marketId,
    sellingLegalEntityId,
    storefrontId,
    tenantId,
  }),
  requestedAt: instant,
  subject: Schema.Union([
    Schema.Struct({ guestEvidenceRef: reference, guestSessionRef: reference, kind: Schema.Literal('GUEST') }),
    Schema.Struct({
      authorizationSubject: ResolutionAuthorizationSubjectSchema,
      kind: Schema.Literal('PROFILE'),
      profileRef: ResolutionProfileRefSchema,
    }),
  ]),
});
export type PurchaseCurrencyResolutionRequestView = typeof PurchaseCurrencyResolutionRequestViewSchema.Type;

export const PurchaseCurrencyResolutionResponseViewSchema = Schema.Union([
  Schema.TaggedStruct('PURCHASE_CURRENCY_RESOLVED', {
    candidateEvidence: Schema.optionalKey(CurrencyEvidenceSchema),
    currencyCode: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u)),
  }),
  ...(['EXPLICIT_CHOICE_INVALID', 'NO_USABLE_CURRENCY', 'INCONSISTENT_CURRENCY_POLICY'] as const).map((tag) =>
    Schema.TaggedStruct(tag, {}),
  ),
]);
export type PurchaseCurrencyResolutionResponseView = typeof PurchaseCurrencyResolutionResponseViewSchema.Type;

/* Payment Terms (#1960), for a profile and for a Guest. */
const PaymentTermsPurchasingContextSchema = Schema.Struct({
  channelId,
  contextRevision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  marketId,
  sellingLegalEntityId,
  storefrontId,
});

export const PaymentTermsResolutionRequestViewSchema = Schema.Struct({
  at: instant,
  authorizationSubject: ResolutionAuthorizationSubjectSchema,
  candidate: ResolutionCandidateBindingSchema,
  explicitChoice: Schema.optionalKey(PaymentTermRefSchema),
  profileRef: ResolutionProfileRefSchema,
  purchasingContext: PaymentTermsPurchasingContextSchema,
});
export type PaymentTermsResolutionRequestView = typeof PaymentTermsResolutionRequestViewSchema.Type;

export const GuestPaymentTermsResolutionRequestViewSchema = Schema.Struct({
  at: instant,
  candidate: ResolutionCandidateBindingSchema,
  explicitChoice: Schema.optionalKey(PaymentTermRefSchema),
  purchasingContext: PaymentTermsPurchasingContextSchema,
});
export type GuestPaymentTermsResolutionRequestView = typeof GuestPaymentTermsResolutionRequestViewSchema.Type;

export const PaymentTermsResolutionResponseViewSchema = Schema.Union([
  ...(['EXPLICIT_CHOICE', 'PREFERRED_ENTITLEMENT', 'POLICY_FALLBACK'] as const).map((tag) =>
    Schema.TaggedStruct(tag, { candidateEvidence: Schema.optionalKey(PaymentTermsEvidenceSchema) }),
  ),
  ...(
    [
      'EXPLICIT_CHOICE_INVALID',
      'BROKEN_ENTITLEMENT',
      'NO_USABLE_PAYMENT_TERM',
      'INCONSISTENT_CONFIGURATION',
      'MISSING_PAYMENT_TERM_POLICY',
      'INCONSISTENT_PAYMENT_TERM_POLICY',
      'BROKEN_PAYMENT_TERM_POLICY',
      'PAYMENT_TERM_POLICY_UNVERIFIABLE',
    ] as const
  ).map((tag) => Schema.TaggedStruct(tag, {})),
]);
export type PaymentTermsResolutionResponseView = typeof PaymentTermsResolutionResponseViewSchema.Type;
