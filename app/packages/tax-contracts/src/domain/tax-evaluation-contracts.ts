import { OntosModuleIdSchema } from '@app/core-runtime/modules/module-id';
import { Match, Schema } from 'effect';

import {
  CustomerSafeTaxDecompositionNeedSchema,
  CustomerSafeTaxProjectionSchema,
} from './tax-kernel/customer-safe-tax-projection.ts';
import {
  PricingResultRefSchema,
  PurchaseDemandOccurrenceIdSchema,
  TaxPurchaseBindingSchema,
} from './tax-kernel/purchase-binding.ts';
import { ShippingSourceObservationSchema } from './tax-kernel/shipping-allocation.ts';
import { TaxClassificationInputSchema } from './tax-kernel/tax-classification.ts';
import { TaxDecisionIdSchema } from './tax-kernel/tax-decision.ts';
import { BoundedIdentifierSchema, distinctBy } from './tax-kernel/tax-domain-primitives.ts';
import { RequiredTaxRegimeSchema } from './tax-kernel/launch-coverage.ts';
import { TaxTreatmentCategorySchema } from './tax-kernel/tax-treatment.ts';
import { TaxJurisdictionInputSchema } from './tax-kernel/tax-jurisdiction.ts';
import { TaxOutcomeSchema } from './tax-kernel/tax-outcome.ts';
import { TaxEvaluationTimeSchema, TaxRelevantTimeSchema } from './tax-kernel/tax-time.ts';
import { PublishedPricingLineSchema } from './tax-kernel/taxable-basis.ts';
import { ApplicableTaxRuleSetResponseContractSchema } from './tax-governed-read-contracts.ts';
import { SellerVatRegimeAtInstantSelectionSchema } from './seller-vat-regime-contracts.ts';

const FingerprintSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

const distinctOccurrenceIds = distinctBy(
  ({ occurrenceId }: Readonly<{ occurrenceId: string }>) => occurrenceId,
  'Each Purchase Demand Occurrence appears once',
);

/** Owner-issued Catalog classification evidence of one exact occurrence (#926 F6, #937 F13). */
const OccurrenceCatalogEvidenceSchema = Schema.Struct({
  classificationInput: TaxClassificationInputSchema,
  occurrenceId: PurchaseDemandOccurrenceIdSchema,
});

/** Explicit Tax legal supply meaning of a Set occurrence; an ordinary occurrence declares none (#934, #920 F25-F30). */
const SetSupplyMeaningDeclarationSchema = Schema.Struct({
  meaning: Schema.Literals(['WHOLE_TREATMENT_SET', 'MULTI_SUPPLY_SET']),
  occurrenceId: PurchaseDemandOccurrenceIdSchema,
});

/**
 * Owner-issued Shipping charge of the exact purchase, with its explicit amount basis, and the occurrences it
 * relates to; TAX derives the gross line-value weights itself (PO decision D3 on #907). Effect `Struct` decoding
 * ignores excess keys, so a caller that still sends the old `allocationWeights` has it dropped, never applied.
 */
export const ShippingEvaluationInputSchema = Schema.Struct({
  affectedOccurrenceIds: Schema.NonEmptyArray(PurchaseDemandOccurrenceIdSchema).check(
    distinctBy((occurrenceId: string) => occurrenceId, 'Each affected occurrence appears once'),
  ),
  source: ShippingSourceObservationSchema,
});

/**
 * TAX's receiving contract for a purchase-scoped owner handoff, independent of rate classification. The declared
 * source and authority contract are provenance claims, not authenticated issuer proof. Until the owner integration
 * is activated this observation is CALLER_SUPPLIED_UNVERIFIED, like the other foreign evidence (#907 A1, #892).
 * A reference alone never establishes ordinary scope: purpose, exact purchase, time and complete predicate meaning
 * must also be present. This contract does not assign whole-purchase Tax authority to Catalog or Commerce.
 */
const eligibilitySubject = {
  authorityContractRef: BoundedIdentifierSchema,
  contract: Schema.Literal('TAX_LAUNCH_ELIGIBILITY_V1'),
  evidencePurpose: Schema.Literal('TAX'),
  ownerEvidenceRef: BoundedIdentifierSchema,
  ownerEvidenceRevisionRef: BoundedIdentifierSchema,
  purchase: TaxPurchaseBindingSchema,
  sourceOwner: OntosModuleIdSchema,
  taxRelevantTime: TaxRelevantTimeSchema,
};

export const TaxSupportedCaseEligibilitySchema = Schema.Union([
  Schema.TaggedStruct('CURRENT', {
    ...eligibilitySubject,
    materialEvidenceCompleteness: Schema.Union([
      Schema.TaggedStruct('OWNER_QUALIFIED_COMPLETE', { ownerEvidenceRef: BoundedIdentifierSchema }),
      Schema.TaggedStruct('NOT_ESTABLISHED', {}),
    ]),
    requiredTaxRegimes: Schema.NonEmptyArray(RequiredTaxRegimeSchema).check(
      distinctBy((regime: string) => regime, 'Each required regime appears once'),
    ),
    requiredTaxTreatments: Schema.NonEmptyArray(TaxTreatmentCategorySchema).check(
      distinctBy((treatment: string) => treatment, 'Each required treatment appears once'),
    ),
  }),
  Schema.TaggedStruct('NOT_USABLE', {
    ...eligibilitySubject,
    state: Schema.Literals(['STALE', 'UNAVAILABLE', 'CONFLICTING', 'UNVERIFIABLE']),
  }),
]);
export type TaxSupportedCaseEligibility = typeof TaxSupportedCaseEligibilitySchema.Type;

/**
 * Prospective Tax evaluation request for one exact purchase at a caller-declared Tax-Relevant Time (#941 F6). Foreign
 * owner facts (Pricing, Catalog, Shipping, places) arrive as owner-issued evidence the server-side caller holds;
 * Tenant and Selling Legal Entity are checked against the trusted Operational Scope, never trusted from here.
 */
export const TaxEvaluationRequestSchema = Schema.Struct({
  catalog: Schema.optionalKey(Schema.Array(OccurrenceCatalogEvidenceSchema).check(distinctOccurrenceIds)),
  decompositionNeed: CustomerSafeTaxDecompositionNeedSchema,
  // Omission stays decodable for durable pre-contract retries; a new evaluation treats it as indeterminate.
  eligibility: Schema.optionalKey(TaxSupportedCaseEligibilitySchema),
  places: TaxJurisdictionInputSchema,
  pricing: Schema.Struct({
    pricingResultRef: PricingResultRefSchema,
    publishedLines: Schema.Array(PublishedPricingLineSchema),
  }),
  purchase: TaxPurchaseBindingSchema,
  setSupplyMeanings: Schema.optionalKey(Schema.Array(SetSupplyMeaningDeclarationSchema).check(distinctOccurrenceIds)),
  shipping: Schema.optionalKey(ShippingEvaluationInputSchema),
  taxRelevantTime: TaxRelevantTimeSchema,
});
export type TaxEvaluationRequest = typeof TaxEvaluationRequestSchema.Type;

/**
 * Why a request is not one structurally bound purchase. These are request rejections, never Tax Outcomes: the closed
 * #938 outcome set describes evaluated purchases only.
 */
export const TaxEvaluationRequestRejectionReasonSchema = Schema.Literals([
  'STRUCTURAL_BINDING_INVALID',
  'SET_MEANING_UNDECLARED',
  'FUTURE_TAX_RELEVANT_TIME',
]);
export type TaxEvaluationRequestRejectionReason = typeof TaxEvaluationRequestRejectionReasonSchema.Type;

/** Why an evaluation candidate was discarded before publication (#942 F17-F18; Unit 10 C). */
export const TaxEvaluationDiscardReasonSchema = Schema.Literals(['RULE_SET_CHANGED', 'SELLER_VAT_REGIME_CHANGED']);
export type TaxEvaluationDiscardReason = typeof TaxEvaluationDiscardReasonSchema.Type;

/** Declared use of the compared meanings; the same states and use give the same conclusion (#943 F10). */
export const TaxMaterialityDeclaredUseSchema = Schema.Literal('LAUNCH_PURCHASE');

/** Tax meaning that changed (#943 F2-F5, #937 F39-F45). */
export const TaxMaterialChangeSchema = Schema.Literals([
  'TAXABLE_SUPPLY_UNITS',
  'APPLICABILITY',
  'JURISDICTION',
  'TREATMENT',
  'CLASSIFICATION',
  'TAXABLE_BASIS',
  'SHIPPING_ALLOCATION',
  'PUBLISHED_TAX_AMOUNT',
  'PURCHASE_TAX_TOTAL',
  'TAX_ROUNDING_POLICY',
]);
export type TaxMaterialChange = typeof TaxMaterialChangeSchema.Type;

/** Provenance/evidence that changed while the material meaning was preserved (#943 F6-F7, F9; #937 F59-F63). */
export const TaxEvidenceDifferenceSchema = Schema.Literals([
  'GOVERNING_TAX_RULE_REVISION',
  'CATALOG_EVIDENCE',
  'PLACE_EVIDENCE',
  'PRICING_SOURCE',
  'SHIPPING_SOURCE',
  'PURCHASE_CANDIDATE',
  'TAX_RELEVANT_TIME',
  'TAX_EVALUATION_TIME',
  'SELLER_VAT_REGIME_DECLARATION_REVISION',
]);
export type TaxEvidenceDifference = typeof TaxEvidenceDifferenceSchema.Type;

const ComparedMeaningSchema = Schema.Struct({ decisionId: TaxDecisionIdSchema, meaningFingerprint: FingerprintSchema });

/** TAX cannot attest anything about the pair; consumers must not infer equivalence from it (#943 F8). */
export const TaxMaterialityUnverifiableSchema = Schema.TaggedStruct('UNVERIFIABLE', {
  reason: Schema.Literals(['NOT_DETERMINED', 'DECISION_IDENTITY_MISMATCH', 'DIFFERENT_PURCHASE']),
});

/** At least one material Tax meaning changed (#943 F2-F5, F14). */
export const TaxMaterialChangeConclusionSchema = Schema.TaggedStruct('MATERIAL', {
  current: ComparedMeaningSchema,
  previous: ComparedMeaningSchema,
  reasons: Schema.NonEmptyArray(TaxMaterialChangeSchema),
});

/** Preserved material meaning; changed provenance is named, never fabricated as unchanged (#943 F7, F9, F16). */
export const TaxNonMaterialAttestationSchema = Schema.TaggedStruct('ATTESTED_NON_MATERIAL', {
  currentDecisionId: TaxDecisionIdSchema,
  evidenceDifferences: Schema.Array(TaxEvidenceDifferenceSchema),
  preservedMeaningFingerprint: FingerprintSchema,
  previousDecisionId: TaxDecisionIdSchema,
});

/** TAX-owned materiality conclusion of one exact old/new pair (#943 F1-F10). */
export const TaxMaterialityConclusionSchema = Schema.Union([
  TaxMaterialityUnverifiableSchema,
  TaxMaterialChangeConclusionSchema,
  TaxNonMaterialAttestationSchema,
]);
export type TaxMaterialityConclusion = typeof TaxMaterialityConclusionSchema.Type;

const RowCountSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const AttemptSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/**
 * Where the Pricing, Catalog, Shipping and place facts of an evaluation came from. The generic evaluation and the final
 * Order Tax take owner-issued evidence the server-side caller supplies, checked only for permission and structural
 * binding (human decision A on #907): `CALLER_SUPPLIED_UNVERIFIED`. The prospective merchandise Tax of a purchase
 * candidate (#892, #1958) is stamped `OWNER_VERIFIED` only when TAX itself verified or fetched every input with its owner
 * and took no fact from the caller; nothing a caller sends can state it.
 */
export const TaxForeignEvidenceOriginSchema = Schema.Literals(['CALLER_SUPPLIED_UNVERIFIED', 'OWNER_VERIFIED']);
export type TaxForeignEvidenceOrigin = typeof TaxForeignEvidenceOriginSchema.Type;

/** Completeness evidence of one decisive rule predicate actually used (#942 F16, #937 F31, F36-F37). */
const RuleSetEvidenceSchema = Schema.Struct({
  outcome: ApplicableTaxRuleSetResponseContractSchema.fields.outcome,
  predicateFingerprint: FingerprintSchema,
  rowCount: RowCountSchema,
  setFingerprint: FingerprintSchema,
  taxClassificationCode: Schema.String,
});

const HeadRevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** Seller VAT Regime evidence actually used, selected for the Tax-Relevant Time (Unit 10 C; #942 F5, F16). */
const SellerVatRegimeEvidenceSchema = Schema.Struct({
  headRevision: HeadRevisionSchema,
  selectedFor: TaxRelevantTimeSchema,
  selection: SellerVatRegimeAtInstantSelectionSchema,
  setFingerprint: FingerprintSchema,
});

/** Explainable evidence of one evaluation: times, attempts and the TAX own state tokens it rests on (#942 F16). */
export const TaxEvaluationEvidenceSchema = Schema.Struct({
  attempts: AttemptSchema,
  discarded: Schema.Array(
    Schema.Struct({ attempt: AttemptSchema, discardedBecause: TaxEvaluationDiscardReasonSchema }),
  ),
  // Historical finals truthfully retain absent proof. Every new evaluation records its observation or its absence.
  eligibility: Schema.optionalKey(
    Schema.Struct({
      foreignEvidenceOrigin: TaxForeignEvidenceOriginSchema,
      observation: Schema.Union([TaxSupportedCaseEligibilitySchema, Schema.TaggedStruct('NOT_ESTABLISHED', {})]),
    }),
  ),
  exhausted: Schema.optionalKey(Schema.Literal('EVALUATION_RACE_UNRESOLVED')),
  foreignEvidenceOrigin: TaxForeignEvidenceOriginSchema,
  notDeterminedBecause: Schema.optionalKey(Schema.Literal('SELLER_VAT_REGIME_NOT_DECLARED')),
  ruleSets: Schema.Array(RuleSetEvidenceSchema),
  sellerVatRegime: SellerVatRegimeEvidenceSchema,
  taxEvaluationTime: TaxEvaluationTimeSchema,
  taxRelevantTime: TaxRelevantTimeSchema,
});

/**
 * Prospective evaluation response: a Tax Outcome with its customer-safe projection and evidence, or a request
 * rejection that is not a Tax Outcome. Nothing is persisted; a prospective result is never final Order Tax (#941 F6).
 */
export const TaxEvaluationResponseContractSchema = Schema.Union([
  Schema.TaggedStruct('EVALUATED', {
    customerSafe: CustomerSafeTaxProjectionSchema,
    evidence: TaxEvaluationEvidenceSchema,
    outcome: TaxOutcomeSchema,
  }),
  Schema.TaggedStruct('TAX_EVALUATION_REQUEST_REJECTED', {
    reasons: Schema.NonEmptyArray(TaxEvaluationRequestRejectionReasonSchema),
  }),
]);

export type TaxEvaluationResponseContract = typeof TaxEvaluationResponseContractSchema.Type;

/**
 * Whether TAX has verified a foreign-evidence origin against its owners (#1958). Exhaustive on purpose: a new origin does
 * not compile until its verification status is decided here, with its owner evidence.
 */
const isOwnerVerifiedOrigin = (origin: TaxForeignEvidenceOrigin): boolean =>
  Match.value(origin).pipe(
    Match.when('CALLER_SUPPLIED_UNVERIFIED', () => false),
    Match.when('OWNER_VERIFIED', () => true),
    Match.exhaustive,
  );

/**
 * Whether a prospective evaluation may be treated as the verified merchandise Tax Cart readiness requires
 * (#1958): a determined Tax Outcome whose foreign evidence TAX itself verified with its owners. `EVALUATED`, a
 * present amount, a determined zero or an unverified origin are each not enough. A consumer reads this answer
 * from TAX and never promotes a caller-supplied input itself. The eligibility observation states its own origin
 * and must be owner-verified too.
 */
export const taxEvaluationIsOwnerVerified = (response: TaxEvaluationResponseContract): boolean =>
  Match.value(response).pipe(
    Match.tag('EVALUATED', ({ evidence, outcome }) =>
      Match.value(outcome).pipe(
        Match.tag(
          'TAX_DETERMINED',
          () =>
            isOwnerVerifiedOrigin(evidence.foreignEvidenceOrigin) &&
            (evidence.eligibility === undefined || isOwnerVerifiedOrigin(evidence.eligibility.foreignEvidenceOrigin)),
        ),
        Match.orElse(() => false),
      ),
    ),
    Match.orElse(() => false),
  );

/** Exact old and new Tax meanings of one purchase/use; no Bundle, Attempt or approval identity (#943 F11-F13). */
export const TaxMaterialityComparisonRequestContractSchema = Schema.Struct({
  current: TaxOutcomeSchema,
  declaredUse: TaxMaterialityDeclaredUseSchema,
  previous: TaxOutcomeSchema,
});
