import { PricingMaterialChangeClassificationSchema } from '@app/pricing-contracts/domain/material-change';
import { PricingProposedTermsSnapshotSchema } from '@app/pricing-contracts/domain/price-reconfirmation';
import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import { CartOwnerVerdictSchema } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartOwnerVerdict } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { CartAdditionSchema, CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Effect, Schema } from 'effect';
import type {
  CandidateRequest,
  CartOwnerPortSet,
  CatalogPreparationAnswer,
  OccurrenceVerdictsAnswer,
} from '../../src/services/cart-owner-ports.ts';

export const tenantId = '10000000-0000-4000-8000-000000000001';
export const legalEntityId = '30000000-0000-4000-8000-000000000001';
export const marketId = '60000000-0000-4000-8000-000000000001';
export const storefrontId = '70000000-0000-4000-8000-000000000001';
export const productId = '55555555-5555-4555-8555-555555555555';
export const unitId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const guestSessionRef = 'ccc:guest-session:11111111-1111-4111-8111-111111111111';
export const guestEvidenceRef = 'ccc:guest-evidence:22222222-2222-4222-8222-222222222222';
export const contextRef = 'ccc:purchase:abcdefghijklmnopqrstuvwxyz';

const ref = (resourceType: string, resourceId: string, owningTenantId: string = tenantId) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId: owningTenantId,
});
export const variantId = (n: number) => `66666666-6666-4666-8666-${n.toString().padStart(12, '0')}`;
export const occurrenceId = (n: number) => `99999999-9999-4999-8999-${n.toString().padStart(12, '0')}`;
const decodeSelection = Schema.decodeUnknownSync(CatalogSelectionSchema);
export const selectionOf = (n: number) =>
  decodeSelection({
    productRef: ref('commerce.catalog.product', productId),
    variantRef: ref('commerce.catalog.variant', variantId(n)),
  });
/** A packaged Set selection that pins one package content revision and one Set composition revision. */
export const packagedSetSelection = (packageRevision: number, compositionRevision: number) =>
  decodeSelection({
    packageOption: {
      contentRevision: {
        resourceRef: ref('commerce.catalog.package-definition', occurrenceId(40)),
        revision: packageRevision,
      },
      optionRef: ref('commerce.catalog.package-definition', occurrenceId(40)),
    },
    productRef: ref('commerce.catalog.product', productId),
    setComposition: {
      resourceRef: ref('commerce.catalog.set-composition', occurrenceId(41)),
      revision: compositionRevision,
    },
    variantRef: ref('commerce.catalog.variant', variantId(9)),
  });
export const unitRef = Schema.decodeUnknownSync(ProductUnitRefSchema)(ref('commerce.catalog.product-unit', unitId));
export const additionOf = (n: number, amount: string, intent?: 'INDEPENDENT') => {
  const addition = { quantity: { amount, unitRef }, selection: selectionOf(n) };
  return Schema.decodeUnknownSync(CartAdditionSchema)(intent === undefined ? addition : { ...addition, intent });
};
export const guestScope: CartScope = Schema.decodeUnknownSync(CartScopeSchema)({
  channelId: 'B2C',
  holder: { continuity: { guestEvidenceRef, guestSessionRef }, kind: 'GUEST' },
  marketId,
  sellingLegalEntityId: legalEntityId,
  storefrontId,
  tenantId,
});

/** A Catalog READY answer for exactly the selection and amount asked about, with an optional owner rule. */
export const readyAnswer = (
  selection: CatalogSelection,
  requested: string,
  resulting = requested,
  extra: { readonly packageRevision?: Extract<CatalogPreparationAnswer, { status: 'READY' }>['packageRevision'] } = {},
): CatalogPreparationAnswer => {
  const ready = {
    equivalentSelectionKey: `eq:${selection.variantRef.resourceId}`,
    ownerRevision: 'owner-rev-1',
    quantity: {
      changed: requested !== resulting,
      notice: requested === resulting ? null : 'ROUNDED',
      requested,
      resulting,
      rounding: 'UP',
      step: '0.01',
      tenantId: selection.productRef.tenantId,
      unitRuleRevision: 3,
    },
    selection,
    status: 'READY',
    unitRef: ref('commerce.catalog.product-unit', unitId, selection.productRef.tenantId),
  } as const;
  return extra.packageRevision === undefined ? ready : { ...ready, packageRevision: extra.packageRevision };
};

const decodeVerdict = Schema.decodeUnknownSync(CartOwnerVerdictSchema);
export const verdict = (
  owner: CartOwnerVerdict['owner'],
  id: string,
  outcome: 'CURRENT' | 'REJECTED' | 'UNVERIFIABLE',
  reason?: string,
): CartOwnerVerdict => {
  const base = { occurrenceId: id, outcome, owner };
  return decodeVerdict(reason === undefined ? base : { ...base, reason });
};

export const answered = (verdicts: readonly CartOwnerVerdict[]): OccurrenceVerdictsAnswer => ({
  status: 'ANSWERED',
  verdicts,
});
export const unavailableAnswer = () => Effect.succeed({ status: 'UNAVAILABLE' } as const);

const approve =
  (owner: 'ASSORTMENT' | 'AVAILABILITY' | 'QUANTITY_RESOLUTION') =>
  (request: CandidateRequest): Effect.Effect<OccurrenceVerdictsAnswer> =>
    Effect.succeed(
      answered(request.occurrences.map(({ occurrenceId: id }) => ({ occurrenceId: id, outcome: 'CURRENT', owner }))),
    );

const decodeChange = Schema.decodeUnknownSync(PricingMaterialChangeClassificationSchema);

/** Owner-issued terms of one candidate at one price per occurrence, as every approving Pricing proposes them. */
export const pricedTermsOf = (ids: readonly string[], amount = '100', currencyCode = 'CZK', snapshot?: string) =>
  Schema.decodeUnknownSync(PricingProposedTermsSnapshotSchema)({
    authority: { kind: 'ORDINARY_CURRENT' },
    materialSnapshotId: snapshot ?? `snapshot:${ids.length}:${amount}`,
    result: {
      candidateRef: 'candidate',
      currencyCode,
      lines: ids.map((id) => ({ occurrenceId: id, publishedLineValue: { amount, currencyCode } })),
      monetaryBoundary: 'PRE_TAX',
      pricingNetCommercialTotal: { amount: String(Number(amount) * ids.length), currencyCode },
    },
    termsRef: `terms:${amount}:${ids.length}:${currencyCode}`,
  });

export type PortOverrides = Partial<CartOwnerPortSet>;

/** Ports that approve every occurrence of the candidate they are asked about; tests override single ports. */
export const approvingPorts = (overrides: PortOverrides = {}): CartOwnerPortSet => ({
  assortment: overrides.assortment ?? { decide: approve('ASSORTMENT') },
  availability: overrides.availability ?? { assess: approve('AVAILABILITY') },
  catalog: overrides.catalog ?? {
    prepare: ({ amount, selection }) => Effect.succeed(readyAnswer(selection, amount)),
  },
  paymentTerms: overrides.paymentTerms ?? {
    verify: () => Effect.succeed({ status: 'ANSWERED', verdict: { outcome: 'CURRENT', owner: 'PAYMENT_TERMS' } }),
  },
  pricing: overrides.pricing ?? {
    evaluate: (request) => {
      const { previousTerms } = request;
      const ids = request.occurrences.map(({ occurrenceId: id }) => id);
      const issued = pricedTermsOf(ids);
      // Every proposal is a fresh material snapshot, as Pricing issues it.
      const terms =
        previousTerms?.materialSnapshotId === issued.materialSnapshotId
          ? pricedTermsOf(ids, '100', 'CZK', `${issued.materialSnapshotId}:fresh`)
          : issued;
      const proposal = {
        coveredOccurrenceIds: ids,
        currencyCode: 'CZK',
        merchandiseTax: 'VERIFIED',
        status: 'PRICED',
        terms,
      } as const;
      const priced =
        request.choices?.vouchers?.cartVoucherId === undefined
          ? proposal
          : { ...proposal, voucher: { kind: 'NOT_APPLIED' as const } };
      if (previousTerms === undefined) {
        return Effect.succeed(priced);
      }
      return Effect.succeed({
        ...priced,
        materialChange: decodeChange({
          _tag: 'NON_MATERIAL',
          currentSnapshotId: terms.materialSnapshotId,
          previousSnapshotId: previousTerms.materialSnapshotId,
          reason: 'EXACT_MATERIAL_STATE',
        }),
      });
    },
  },
  purchaseCurrency: overrides.purchaseCurrency ?? {
    verify: () =>
      Effect.succeed({
        currencyCode: 'CZK',
        status: 'ANSWERED',
        verdict: { outcome: 'CURRENT', owner: 'PURCHASE_CURRENCY' },
      }),
  },
  purchasingContext: overrides.purchasingContext ?? {
    verify: () => Effect.succeed({ disclosure: 'CONTENT', status: 'VERIFIED' }),
  },
  quantityResolution: overrides.quantityResolution ?? { resolve: approve('QUANTITY_RESOLUTION') },
});
