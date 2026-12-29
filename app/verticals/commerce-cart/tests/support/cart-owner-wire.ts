/**
 * Wire-valid answers of every owner a Cart verification asks, scripted only at the published-client boundary
 * (`CandidateOwnerCalls`): each is decoded through the owner's own published schema, so a fixture that drifts from the
 * contract fails here instead of passing in the Cart. A mode turns one owner into the answer a real owner would give.
 */
import { VerifyPurchaseEvidenceResponseSchema } from '@app/assortment-contracts/verify-purchase-evidence';
import { VerifyCartAvailabilityEvidenceResponseSchema } from '@app/availability-contracts/verify-cart-availability-evidence';
import { CatalogQuantityHandoffSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type { CatalogResourceRefSchema } from '@app/catalog-selection-contracts';
import type { VerifyChangeCandidateRequest } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { PURCHASE_PURPOSE_CONTEXT_REVISION } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { VerifyQuantityEvidenceResponseSchema } from '@app/commerce-customer-context-contracts/verify-quantity-evidence';
import { comparePricingProposedTerms } from '@app/pricing-contracts/domain/price-reconfirmation';
import type {
  PurchasePurposePricingVerificationRequest,
  PurchasePurposePricingVerificationResponse,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import {
  PurchasePurposePricingVerificationRequestSchema,
  PurchasePurposePricingVerificationResponseSchema,
  purchasePurposeDecisionContextRef,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import {
  PurchasePurposeTaxInputSchema,
  PurchasePurposeTaxVerificationResponseSchema,
} from '@app/tax-contracts/domain/purchase-purpose-tax-contracts';
import { Effect, Schema } from 'effect';

import type { CandidateOwnerCalls } from '../../src/services/cart-candidate-verification.service.ts';
import { pricedTermsOf } from './cart-owner-fixtures.ts';

/** What an owner answers: its CURRENT evidence, or the way it fails to be current. */
export const OwnerModeSchema = Schema.Literals([
  'CURRENT',
  'MISMATCH',
  'REFUSED',
  'STALE',
  'UNAVAILABLE',
  'WRONG_HOLDER',
]);
export type OwnerMode = typeof OwnerModeSchema.Type;
export type OwnerModes = Partial<
  Record<'assortment' | 'availability' | 'context' | 'pricing' | 'quantity' | 'tax', OwnerMode>
>;

export interface OwnerWorld {
  readonly amount: string;
  readonly candidateDigest: string;
  readonly contextRef: string;
  /** The occurrence identities of the candidate's new occurrences, as the owners named them. */
  readonly ids: readonly string[];
  readonly marketId: string;
  /** The operation the candidate is verified for; a first addition is `PREPARE`. */
  readonly operation?: 'PREPARE' | 'READ';
  readonly principalId: string;
  readonly profileResourceId: string;
  readonly scope: CartScope;
  readonly selection: CatalogSelection;
  readonly tenantId: string;
  readonly unitRef: typeof CatalogResourceRefSchema.Type;
}

const strangerPrincipalId = '20000000-0000-4000-8000-0000000000ee';
export const TERMS_REF = `pricing:terms:${'b'.repeat(64)}`;
const TAX_EVIDENCE_REF = `tax:merchandise:${'c'.repeat(64)}`;
const FAR = '2999-12-31T00:00:00.000Z';
const NOW = '2026-12-22T10:00:00.000Z';
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;

const unavailable = { _tag: 'Unavailable', reason: 'scripted outage', retryable: true } as const;
const ok = <Value>(value: Value) => Effect.succeed({ _tag: 'Ok', value } as const);
const outage = () => Effect.succeed(unavailable);

export const makeHandoff = (
  world: Pick<OwnerWorld, 'tenantId' | 'unitRef'>,
  selection: CatalogSelection,
  amount: string,
  purpose: 'CART_VALIDATION' | 'PRICING' = 'PRICING',
) => {
  const { productRef, variantRef } = selection;
  const catalogSelection = { productRef, variantRef };
  const quantityBasis = {
    targetDivisibilityRevision: 3,
    targetRef: variantRef,
    unitRef: world.unitRef,
    unitRuleRevision: 7,
  };
  return Schema.decodeUnknownSync(CatalogQuantityHandoffSchema)({
    completeness: {
      observedAt: NOW,
      ownerRevision: 'owner-rev-1',
      scope: { kind: 'EXACT_PREDICATE', predicateRef: `quantity:${variantRef.resourceId}` },
    },
    divisible: true,
    equivalentSelectionKey: `eq:${variantRef.resourceId}`,
    evidence: {
      assessedAt: NOW,
      basis: [
        { role: 'PRODUCT', source: { resourceRef: productRef, revision: 1 } },
        { role: 'VARIANT', source: { resourceRef: variantRef, revision: 2 } },
        {
          provenance: 'CATALOG_OWNER_CONFIRMED_UNTYPED_DECISION',
          role: 'PRODUCT_TYPE_UNTYPED_DECISION',
          source: { resourceRef: productRef, revision: 1 },
        },
      ],
      membership: {
        attestationId: '77777777-7777-4777-8777-777777777777',
        observedAt: NOW,
        productRef,
        source: 'CATALOG_OWNER_CURRENT_READ',
        variant: { resourceRef: variantRef, revision: 2 },
      },
      purpose,
      selection: catalogSelection,
      status: 'VALID',
      validUntil: FAR,
    },
    hierarchyRevision: 'hierarchy-1',
    ownerRevision: 'owner-rev-1',
    quantity: {
      changed: false,
      notice: null,
      requested: amount,
      resulting: amount,
      rounding: 'HALF_UP',
      status: 'VALID',
      step: '0.000000001',
      targetId: variantRef.resourceId,
      tenantId: world.tenantId,
      unitId: world.unitRef.resourceId,
      unitRuleRevision: 7,
    },
    quantityBasis,
    selection: catalogSelection,
    status: 'READY',
    unitRef: world.unitRef,
  });
};

const retailProfileRef = (world: OwnerWorld) => ({
  moduleId: 'commerce.customer-context',
  resourceId: world.profileResourceId,
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId: world.tenantId,
});

/** What the edge states beside the candidate: the terms reference it was issued, and, as a claim only, earlier terms. */
interface EvidenceClaims {
  readonly previousTerms?: PurchasePurposePricingVerificationRequest['previousTerms'];
  readonly termsRef?: string;
}

/** The Pricing request the edge holds: exactly this candidate, priced at its resulting quantity. */
const pricingRequestOf = (
  world: OwnerWorld,
  {
    previousTerms,
    termsRef,
  }: Pick<PurchasePurposePricingVerificationRequest, 'previousTerms' | 'termsRef'> | EvidenceClaims = {},
) =>
  Schema.decodeUnknownSync(PurchasePurposePricingVerificationRequestSchema)({
    candidateDigest: world.candidateDigest,
    contextRef: world.contextRef,
    decision: {
      commercialScope: {
        channelId: 'B2C',
        marketId: world.marketId,
        sellingLegalEntityId: world.scope.sellingLegalEntityId,
      },
      currencyCode: 'CZK',
      lines: world.ids.map((occurrenceId) => ({
        catalog: makeHandoff(world, world.selection, world.amount),
        occurrenceId,
        pricingBasis: { quantity: world.amount, unitRef: world.unitRef },
      })),
      monetaryBoundary: 'PRE_TAX',
      operationTime: NOW,
      purchasingContext: {
        accessDecision: { decisionRef: 'access-decision:1', decisionRevision: '1' },
        actor: { kind: 'PRINCIPAL', principalId: world.principalId },
        commercialSettingsDecision: { decisionRef: 'commercial-settings:1', decisionRevision: '1' },
        contextRef: purchasePurposeDecisionContextRef(world.candidateDigest),
        contextRevision: PURCHASE_PURPOSE_CONTEXT_REVISION,
        currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency-resolution:1', resolutionRevision: '1' },
        subject: {
          authorizationSubject: { kind: 'RETAIL' },
          kind: 'PROFILE',
          profileRef: retailProfileRef(world),
        },
      },
      tenantId: world.tenantId,
    },
    operation: world.operation ?? 'PREPARE',
    purpose: 'PURCHASE',
    scope: world.scope,
    subject: {
      authorizationSubject: { kind: 'RETAIL' },
      kind: 'PROFILE',
      profileRef: retailProfileRef(world),
    },
    termsRef: termsRef ?? TERMS_REF,
    ...(previousTerms === undefined ? undefined : { previousTerms }),
  });

const taxPurchaseOf = (world: OwnerWorld) => ({
  currency: 'CZK',
  pricingResultRef: { pricingResultId: TERMS_REF, revision: 1 },
  purchaseCandidateRef: world.candidateDigest,
  purchaseDemandOccurrences: world.ids.map((occurrenceId) => ({
    catalogSelection: { productRef: 'product-1', variantRef: 'variant-1' },
    occurrenceId,
    quantity: { amount: world.amount, unitRef: 'piece' },
  })),
  purchasingSubject: { _tag: 'RETAIL_CUSTOMER', purchasingSubjectRef: world.profileResourceId },
  sellingLegalEntityRef: world.scope.sellingLegalEntityId,
  tenantId: world.tenantId,
  traceabilityContext: { channel: 'B2C', storefrontRef: world.scope.storefrontId },
});

/** The foreign evidence TAX is told besides the Pricing terms: opaque to the Cart, which only forwards it. */
const taxInputOf = (world: OwnerWorld) =>
  Schema.decodeUnknownSync(PurchasePurposeTaxInputSchema)({
    buyerVatStatus: 'NOT_ESTABLISHED',
    catalog: world.ids.map((occurrenceId) => ({
      classificationInput: {
        catalogSelection: { productRef: 'product-1', variantRef: 'variant-1' },
        evidencePurpose: 'TAX',
        materialCatalogEvidence: [
          {
            _tag: 'CURRENT',
            catalogFactRef: `${occurrenceId}:tax-category`,
            catalogFactRevisionRef: 'r1',
            factKind: 'TAX_CATEGORY',
            factValue: 'cz-standard-goods',
            ownerEvidenceRef: `catalog-evidence:${occurrenceId}:r1`,
          },
        ],
        materialEvidenceCompleteness: { _tag: 'OWNER_VERIFIED_COMPLETE', ownerEvidenceRef: 'catalog-completeness-1' },
      },
      occurrenceId,
    })),
    decompositionNeed: 'NOT_NEEDED',
    eligibility: {
      _tag: 'CURRENT',
      authorityContractRef: 'fixture:purchase-tax-scope-authority',
      contract: 'TAX_LAUNCH_ELIGIBILITY_V1',
      evidencePurpose: 'TAX',
      materialEvidenceCompleteness: { _tag: 'OWNER_QUALIFIED_COMPLETE', ownerEvidenceRef: 'fixture:scope-complete-1' },
      ownerEvidenceRef: 'fixture:purchase-tax-scope-1',
      ownerEvidenceRevisionRef: 'r1',
      purchase: taxPurchaseOf(world),
      requiredTaxRegimes: ['ORDINARY_DOMESTIC'],
      requiredTaxTreatments: ['TAXABLE'],
      sourceOwner: 'commerce.order',
      taxRelevantTime: NOW,
    },
    places: {
      deliveryDestination: { _tag: 'OWNER_RESOLVED', countryCode: 'CZ', ownerEvidenceRef: 'delivery-evidence-1' },
      invoiceRecipient: { _tag: 'NOT_MATERIAL' },
      sellingLegalEntity: { _tag: 'OWNER_RESOLVED', countryCode: 'CZ', ownerEvidenceRef: 'seller-place-evidence-1' },
    },
    purchase: taxPurchaseOf(world),
    taxRelevantTime: NOW,
  });

/** The references and requests the edge presents for this candidate; the Cart takes no verdict from any of them. */
export const ownerEvidenceOf = (
  world: OwnerWorld,
  claims: EvidenceClaims = {},
): VerifyChangeCandidateRequest['ownerEvidence'] => {
  const pricing = pricingRequestOf(world, claims);
  return {
    assortment: [{ evidenceRef: `assortment:purchase:${uuid(1)}` }],
    availability: [{ evidenceRef: `availability:cart:${uuid(2)}` }],
    pricing,
    quantity: { evidenceRef: `ccc:quantity:${uuid(3)}` },
    tax: { evidenceRef: TAX_EVIDENCE_REF, pricing, tax: taxInputOf(world) },
  };
};

const holderOf = (world: OwnerWorld, mode: OwnerMode) =>
  mode === 'WRONG_HOLDER' ? strangerPrincipalId : world.principalId;
const stranger = (world: OwnerWorld, mode: OwnerMode) =>
  mode === 'WRONG_HOLDER' ? `${world.profileResourceId}-other` : world.profileResourceId;

const decodeAssortment = Schema.decodeUnknownSync(VerifyPurchaseEvidenceResponseSchema);
const decodeAvailability = Schema.decodeUnknownSync(VerifyCartAvailabilityEvidenceResponseSchema);
const decodeQuantity = Schema.decodeUnknownSync(VerifyQuantityEvidenceResponseSchema);
const decodePricing = Schema.decodeUnknownSync(PurchasePurposePricingVerificationResponseSchema);
const decodeTax = Schema.decodeUnknownSync(PurchasePurposeTaxVerificationResponseSchema);

const notCurrent = (mode: OwnerMode) =>
  mode === 'STALE' ? ({ status: 'STALE' } as const) : ({ reason: 'CANDIDATE', status: 'MISMATCH' } as const);

/** Every owner current, bound to this candidate and to the holder of the claimed scope, unless a mode says otherwise. */
/**
 * What Pricing prices the candidate to now, for the verification of the terms it issued: another amount is another
 * `termsRef`. It states its own comparison with the previous terms it is asked about, as the owner does.
 */
type ComparedCurrent = Extract<PurchasePurposePricingVerificationResponse, { status: 'CURRENT' }>;

export interface PricingNow {
  readonly amount: string;
  /** Every request Pricing was asked, to show which previous terms the Cart stated. */
  readonly asked?: PurchasePurposePricingVerificationRequest[];
  /** A classification of the change that is about other snapshots than the ones asked. */
  readonly misbound?: boolean;
  readonly termsRef: string;
}

export const scriptedOwners = (
  world: OwnerWorld,
  modes: OwnerModes = {},
  pricingNow?: PricingNow,
): CandidateOwnerCalls => {
  const mode = (owner: keyof OwnerModes): OwnerMode => modes[owner] ?? 'CURRENT';
  const terms =
    pricingNow === undefined
      ? { ...pricedTermsOf(world.ids, '100'), materialSnapshotId: TERMS_REF, termsRef: TERMS_REF }
      : {
          ...pricedTermsOf(world.ids, pricingNow.amount),
          materialSnapshotId: pricingNow.termsRef,
          termsRef: pricingNow.termsRef,
        };
  return {
    assortment: () => {
      const how = mode('assortment');
      if (how === 'UNAVAILABLE') {
        return outage();
      }
      if (how === 'STALE' || how === 'MISMATCH') {
        return ok(decodeAssortment(notCurrent(how)));
      }
      const { productRef, variantRef } = world.selection;
      return ok(
        decodeAssortment({
          candidateDigest: world.candidateDigest,
          decidedAt: NOW,
          evidenceRef: `assortment:purchase:${uuid(1)}`,
          issuedTo: { kind: 'PRINCIPAL', principalId: holderOf(world, how) },
          outcome: how === 'REFUSED' ? 'INELIGIBLE' : 'ELIGIBLE',
          purpose: 'PURCHASE',
          selection: {
            configuration: { kind: 'NONE' },
            productRef,
            variantKind: 'ATOMIC',
            variantRef,
          },
          sourceRevisionRefs: ['rule:1'],
          status: 'CURRENT',
          subject: { kind: 'RETAIL_PROFILE', profileRef: stranger(world, how) },
          validUntil: FAR,
        }),
      );
    },
    availability: () => {
      const how = mode('availability');
      if (how === 'UNAVAILABLE') {
        return outage();
      }
      if (how === 'STALE' || how === 'MISMATCH') {
        return ok(decodeAvailability(notCurrent(how)));
      }
      return ok(
        decodeAvailability({
          candidateDigest: world.candidateDigest,
          evidenceRef: `availability:cart:${uuid(2)}`,
          issuedTo: { kind: 'RETAIL_PROFILE', principalId: holderOf(world, how), profileRef: world.profileResourceId },
          operation: world.operation ?? 'PREPARE',
          outcome: how === 'REFUSED' ? 'UNAVAILABLE' : 'AVAILABLE',
          quantity: { amount: world.amount, unitRef: world.unitRef },
          selection: world.selection,
          status: 'CURRENT',
          validUntil: FAR,
        }),
      );
    },
    catalog: ({ items }) =>
      ok({ items: items.map(({ amount, purpose, selection }) => makeHandoff(world, selection, amount, purpose)) }),
    context: (verifyRequest) => {
      const how = mode('context');
      if (how === 'UNAVAILABLE') {
        return outage();
      }
      if (how === 'MISMATCH' || how === 'STALE') {
        return ok({ _tag: 'PURCHASE_CONTEXT_MISMATCH', reason: 'ACTOR_MISMATCH' } as const);
      }
      return ok({
        _tag: 'PURCHASE_CONTEXT_VERIFIED',
        evidence: {
          candidateDigest: verifyRequest.request.candidateDigest,
          contextRef: verifyRequest.contextRef,
          contextRevision: 'purchase-purpose.v1',
          currentness: { evaluatedAt: NOW, validFrom: NOW, validTo: FAR },
          operation: verifyRequest.request.operation,
          purpose: 'PURCHASE',
          scope: verifyRequest.request.scope,
          subjectAuthority: {
            kind: 'PROFILE',
            permission: 'retail.cart.read',
            principalId: holderOf(world, how),
            subjectResourceId: world.profileResourceId,
          },
        },
      } as const);
    },
    currency: outage,
    paymentTerms: outage,
    pricing: (request) => {
      pricingNow?.asked?.push(request);
      const how = mode('pricing');
      if (how === 'UNAVAILABLE') {
        return outage();
      }
      if (how === 'STALE' || how === 'MISMATCH') {
        return ok(
          decodePricing(
            how === 'STALE'
              ? {
                  candidateDigest: world.candidateDigest,
                  currentTermsRef: `pricing:terms:${'d'.repeat(64)}`,
                  status: 'STALE',
                }
              : {
                  candidateDigest: world.candidateDigest,
                  outcome: 'NO_APPLICABLE_PRICE',
                  retryable: false,
                  status: 'NOT_PRICED',
                },
          ),
        );
      }
      if (request.termsRef !== terms.termsRef) {
        return ok(
          decodePricing({ candidateDigest: world.candidateDigest, currentTermsRef: terms.termsRef, status: 'STALE' }),
        );
      }
      const { previousTerms } = request;
      let change: Pick<ComparedCurrent, 'materialChange' | 'termsChange'> | undefined;
      if (previousTerms !== undefined) {
        const unchanged = previousTerms.termsRef === terms.termsRef;
        const base = { currentSnapshotId: terms.termsRef, previousSnapshotId: previousTerms.termsRef };
        const materialChange = unchanged
          ? ({ ...base, _tag: 'NON_MATERIAL', reason: 'EXACT_MATERIAL_STATE' } as const)
          : ({ ...base, _tag: 'MATERIAL_CHANGED', reasons: ['PRICE_SCHEDULE_BOUNDARY_CROSSED'] } as const);
        const termsChange = comparePricingProposedTerms({
          assessedAt: NOW,
          current: terms,
          materialChange,
          previous: {
            authority: { kind: 'ORDINARY_CURRENT' },
            materialSnapshotId: previousTerms.termsRef,
            result: previousTerms.result,
            termsRef: previousTerms.termsRef,
          },
        });
        // The same terms state no classification: it needs two distinct snapshots, as Pricing's own does.
        change = unchanged
          ? { termsChange }
          : {
              materialChange:
                pricingNow?.misbound === true
                  ? { ...materialChange, previousSnapshotId: `${previousTerms.termsRef}:other` }
                  : materialChange,
              termsChange,
            };
      }
      return ok(
        decodePricing({
          candidateDigest: world.candidateDigest,
          evaluatedAt: NOW,
          operation: world.operation ?? 'PREPARE',
          purpose: 'PURCHASE',
          status: 'CURRENT',
          subject: { kind: 'PROFILE', principalId: holderOf(world, how), subjectResourceId: stranger(world, how) },
          terms: { ...terms, contributions: [], promotion: { kind: 'PROMOTION_NOT_ASKED' } },
          validUntil: FAR,
          ...change,
        }),
      );
    },
    quantity: () => {
      const how = mode('quantity');
      if (how === 'UNAVAILABLE') {
        return outage();
      }
      if (how === 'STALE' || how === 'MISMATCH') {
        return ok(decodeQuantity(notCurrent(how)));
      }
      return ok(
        decodeQuantity({
          candidateDigest: world.candidateDigest,
          evidenceRef: `ccc:quantity:${uuid(3)}`,
          issuedTo: { kind: 'RETAIL_PROFILE', principalId: holderOf(world, how), profileRef: world.profileResourceId },
          kind: 'QUANTITY',
          operation: world.operation ?? 'PREPARE',
          outcome:
            how === 'REFUSED'
              ? {
                  _tag: 'REFUSED',
                  actualQuantity: world.amount,
                  limit: '1',
                  occurrences: world.ids,
                  reason: 'ABOVE_MAXIMUM',
                }
              : { _tag: 'PERMITTED', lines: [{ normalizedQuantity: world.amount, occurrences: world.ids }] },
          status: 'CURRENT',
          validUntil: FAR,
        }),
      );
    },
    tax: () => {
      const how = mode('tax');
      if (how === 'UNAVAILABLE') {
        return outage();
      }
      if (how === 'STALE' || how === 'MISMATCH') {
        return ok(
          decodeTax({
            candidateDigest: world.candidateDigest,
            currentEvidenceRef: `tax:merchandise:${'e'.repeat(64)}`,
            pricingTermsRef: terms.termsRef,
            status: 'STALE',
          }),
        );
      }
      return ok(
        decodeTax({
          candidateDigest: world.candidateDigest,
          displayMode: 'GROSS',
          evidenceOrigins: {
            catalog: 'OWNER_VERIFIED',
            eligibility: 'OWNER_VERIFIED',
            pricing: 'OWNER_VERIFIED',
            sellerPlace: 'OWNER_VERIFIED',
          },
          evidenceRef: TAX_EVIDENCE_REF,
          pricingTermsRef: terms.termsRef,
          status: 'CURRENT',
          subject: { kind: 'PROFILE', principalId: holderOf(world, how), subjectResourceId: stranger(world, how) },
          tax: { _tag: 'TAX_AMOUNT', contractVersion: 2, purchaseTaxTotal: { amount: '21.00', currency: 'CZK' } },
          verifiedForReadiness: true,
          verifiedZero: false,
        }),
      );
    },
  };
};
