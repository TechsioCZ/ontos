import { CurrentSupportedCurrenciesSuccessSchema } from '@app/pricing-contracts/current-supported-currencies';
import type {
  ExactPriceLookupAbsent,
  ExactPriceLookupFound,
  ExactPriceLookupRequest,
} from '@app/pricing-contracts/domain/exact-price-lookup';
import type { ExactPriceResolution } from '@app/pricing-contracts/domain/exact-price-resolution';
import type { PriceGroupFallbackResolutionInput } from '@app/pricing-contracts/domain/price-group-fallback';
import type {
  PriceGroupInterpretation,
  PriceGroupInterpretationBasis,
} from '@app/pricing-contracts/domain/price-group-interpretation';
import { compareQuantityTierDecimalValues } from '@app/pricing-contracts/domain/quantity-tier';
import { PriceRefSchema } from '@app/pricing-contracts/resources/price';
import { DateTime, Effect, Match, Predicate, Schema } from 'effect';

import { CATALOG_PAGE_VARIANTS } from '@app/pricing-contracts/catalog-page-prices';
import type {
  CatalogPageBaseState,
  CatalogPageCustomer,
  CatalogPageEndedPrice,
  CatalogPagePrice,
  CatalogPagePriceItem,
  CatalogPagePricesRequest,
} from '@app/pricing-contracts/catalog-page-prices';
import { resolveCurrentSupportedCurrencies } from '../api/current-supported-currencies.read.ts';
import type { CurrencySupportPersistence } from '../persistence/currency-support-persistence.ts';
import type {
  ExactPriceResolutionService,
  ExactPriceResolutionTrustedContext,
} from './exact-price-resolution.service.ts';
import { resolveCatalogPageAssignment } from './price-group-interpretation.service.ts';
import type { CommercePriceGroupResolutionPort } from './price-group-interpretation.service.ts';
import type { QuantityTierPersistence } from './quantity-tier-persistence.service.ts';

/** The owner reads a catalogue page is resolved from, all inside the one scoped transaction of the Read. */
export interface CatalogPagePricesOwnerReads {
  readonly loadCurrencySupport: CurrencySupportPersistence['loadCurrent'];
  /** Absent for a caller that drops the Tiers: they are answered as unavailable, never as an empty Current set. */
  readonly readCurrentQuantityTierSet?: QuantityTierPersistence['readCurrentSet'];
  /** The one-item exact resolution itself: every variant of the page is resolved by it, never by a copy. */
  readonly resolveExactPrice: ExactPriceResolutionService['resolve'];
}

type CatalogPageQuantityTiers = Extract<CatalogPagePrice, { readonly _tag: 'PRICE_FOUND' }>['quantityTiers'];

const samePriceRef = Schema.toEquivalence(PriceRefSchema);
const tiersUnavailable: CatalogPageQuantityTiers = { _tag: 'QUANTITY_TIERS_UNAVAILABLE', retryable: true };

/** The owner-proven Current Tier set of the used Price, bound to that exact Price, lowest threshold first. */
const quantityTiersOf = (
  readCurrentSet: QuantityTierPersistence['readCurrentSet'],
  usedPrice: ExactPriceLookupFound,
): Effect.Effect<CatalogPageQuantityTiers> =>
  readCurrentSet({ effectiveAt: usedPrice.request.effectiveAt, priceRef: usedPrice.priceRef }).pipe(
    Effect.map((outcome): CatalogPageQuantityTiers => {
      if (
        outcome.outcome !== 'QUANTITY_TIER_SET_CURRENT' ||
        !samePriceRef(outcome.tierSet.priceRef, usedPrice.priceRef) ||
        !outcome.tierSet.currentTiers.every(({ definition }) =>
          samePriceRef(definition.identityKey.priceRef, usedPrice.priceRef),
        )
      ) {
        return tiersUnavailable;
      }
      return {
        _tag: 'QUANTITY_TIERS_CURRENT',
        tiers: outcome.tierSet.currentTiers
          .map(({ definition }) => ({
            monetaryBoundary: definition.revision.monetaryBoundary,
            thresholdQuantity: definition.identityKey.thresholdQuantity,
            unitPrice: definition.revision.resultingUnitPrice,
          }))
          .toSorted((left, right) => compareQuantityTierDecimalValues(left.thresholdQuantity, right.thresholdQuantity)),
      };
    }),
    Effect.catchTag('QuantityTierPersistenceUnavailable', () => Effect.succeed(tiersUnavailable)),
  );

/**
 * The public outcome of one variant, read from the exact resolution's own path. Owner evidence, conflict claimants
 * and absence proofs stay private; a variant with no applicable Price is reported as such, never priced.
 */
const catalogPagePriceOf = (
  item: CatalogPagePriceItem,
  resolution: ExactPriceResolution,
  readCurrentSet: CatalogPagePricesOwnerReads['readCurrentQuantityTierSet'],
): Effect.Effect<CatalogPagePrice> => {
  const found = ({ usedPrice }: { readonly usedPrice: ExactPriceLookupFound }) =>
    (readCurrentSet === undefined ? Effect.succeed(tiersUnavailable) : quantityTiersOf(readCurrentSet, usedPrice)).pipe(
      Effect.map((quantityTiers): CatalogPagePrice => ({
        _tag: 'PRICE_FOUND',
        catalogSelection: item.catalogSelection,
        channelId: usedPrice.request.exactKey.commercialScope.channelId,
        priceGroupSelector: usedPrice.request.exactKey.priceGroupSelector,
        priceRef: usedPrice.priceRef,
        priceRevision: usedPrice.priceRevision,
        quantityTiers,
        unitBasis: item.unitBasis,
      })),
    );
  return Match.value(resolution.path).pipe(
    Match.tag('GROUP_PRICE', found),
    Match.tag('NO_GROUP_AFTER_PROVEN_GROUP_ABSENCE', found),
    Match.tag('NO_GROUP_GUEST', found),
    Match.tag('NO_GROUP_NONE', found),
    Match.tag('NO_APPLICABLE_PRICE', () =>
      Effect.succeed<CatalogPagePrice>({ _tag: 'NO_APPLICABLE_PRICE', ...item, retryable: false }),
    ),
    Match.tag('CONFLICT', ({ reason }) =>
      Effect.succeed<CatalogPagePrice>({ _tag: 'PRICING_CONFLICT', ...item, reason, retryable: false }),
    ),
    Match.tag('CONFIGURATION_ERROR', ({ reason }) =>
      Effect.succeed<CatalogPagePrice>({ _tag: 'PRICING_CONFIGURATION_ERROR', ...item, reason, retryable: false }),
    ),
    Match.tag('INDETERMINATE', ({ reason }) =>
      Effect.succeed<CatalogPagePrice>({ _tag: 'PRICING_INDETERMINATE', ...item, reason, retryable: true }),
    ),
    Match.exhaustive,
  );
};

/** One variant of the page with the exact Price resolution input it is priced by. */
export interface CatalogPageVariant {
  readonly item: CatalogPagePriceItem;
  readonly resolutionInput: PriceGroupFallbackResolutionInput;
}

const basisOf = (
  request: CatalogPagePricesRequest,
  item: CatalogPagePriceItem,
  trusted: ExactPriceResolutionTrustedContext,
): PriceGroupInterpretationBasis => ({
  catalogSelection: item.catalogSelection,
  commercialScope: {
    channelId: request.channelId,
    marketId: request.marketId,
    sellingLegalEntityId: trusted.legalEntityId,
  },
  currencyCode: request.currencyCode,
  unitBasis: item.unitBasis,
});

/** An anonymous visitor's page: each variant is the owner's Guest input, the exact no-group Price key. */
export const guestCatalogPageVariants = (
  request: CatalogPagePricesRequest,
  trusted: ExactPriceResolutionTrustedContext,
): readonly CatalogPageVariant[] =>
  request.items.map((item) => ({
    item,
    resolutionInput: {
      _tag: 'GUEST',
      basis: basisOf(request, item, trusted),
      effectiveAt: DateTime.formatIso(trusted.trustedOperationAt),
    },
  }));

/** The resolution input of an interpreted variant, exactly as the whole-candidate decision builds it. */
const customerResolutionInput = (
  interpretation: PriceGroupInterpretation,
  effectiveAt: string,
  profile: CatalogPageCustomer['profile'],
): PriceGroupFallbackResolutionInput =>
  Match.value(interpretation).pipe(
    Match.tag('ASSIGNED', (assigned) => ({ _tag: 'ASSIGNED' as const, effectiveAt, interpretation: assigned })),
    Match.tag('NONE', (none) => ({
      _tag: 'OWNER_NONE' as const,
      effectiveAt,
      interpretation: none,
      ownerResolution: { effectiveAt, profile, resolution: none.assignmentResolution },
    })),
    Match.orElse((blocked) => ({ _tag: 'BLOCKED' as const, effectiveAt, interpretation: blocked })),
  );

/**
 * The signed-in customer's page: Commerce's own answer for the customer's profile at the trusted instant, interpreted
 * for each variant. An assigned group prices with its own Group key first and with the no-group key only once the
 * Group key is proven absent; Commerce's NONE prices with the no-group key; an assignment Commerce or the Price Group
 * Catalog cannot prove blocks the variant instead of pricing it as a guest. It calls other owners, so it runs before
 * the Read's transaction.
 */
export const customerCatalogPageVariants = Effect.fn('CatalogPagePrices.customerVariants')(function* customerVariants(
  request: CatalogPagePricesRequest,
  customer: CatalogPageCustomer,
  trusted: ExactPriceResolutionTrustedContext,
  commerce: CommercePriceGroupResolutionPort,
) {
  const effectiveAt = DateTime.formatIso(trusted.trustedOperationAt);
  const assignmentRequest = {
    authorizationSubject: customer.authorizationSubject,
    effectiveAt,
    profile: customer.profile,
  };
  const interpret = yield* resolveCatalogPageAssignment(commerce, {
    request: assignmentRequest,
    sellingLegalEntityId: trusted.legalEntityId,
  });
  return yield* Effect.forEach(
    request.items,
    (item) =>
      interpret(basisOf(request, item, trusted)).pipe(
        Effect.map((interpretation): CatalogPageVariant => ({
          item,
          resolutionInput: customerResolutionInput(interpretation, effectiveAt, customer.profile),
        })),
      ),
    { concurrency: 1 },
  );
});

/** Which of the exact keys, none of which has a Current Price, had one before the instant: by Catalog Variant id. */
export type EndedPricesRead<Failure> = (
  absent: readonly ExactPriceLookupRequest[],
) => Effect.Effect<ReadonlyMap<string, CatalogPageEndedPrice>, Failure>;

/** The base states of the variants whose no-group key is proven to have a Current Price, or proven to have none. */
const baseStatesOf = Effect.fnUntraced(function* baseStates<Failure>(
  resolutions: readonly ExactPriceResolution[],
  readEnded: EndedPricesRead<Failure>,
) {
  const proven = resolutions.flatMap(({ path }): readonly (ExactPriceLookupAbsent | ExactPriceLookupFound)[] => {
    if (Predicate.isTagged(path, 'NO_APPLICABLE_PRICE')) {
      return [path.noGroupAbsence];
    }
    return Predicate.isTagged(path, 'NO_GROUP_GUEST') ? [path.usedPrice] : [];
  });
  const absent = proven.flatMap((lookup) => (Predicate.isTagged(lookup, 'ABSENT') ? [lookup.request] : []));
  const ended = absent.length === 0 ? new Map<string, CatalogPageEndedPrice>() : yield* readEnded(absent);
  return proven.map(({ evidence, request }): CatalogPageBaseState => {
    const variantId = request.exactKey.catalogSelection.variantRef.resourceId;
    const endedPrice = ended.get(variantId);
    const state = endedPrice === undefined ? { variantId } : { ended: endedPrice, variantId };
    return evidence.nextApplicabilityBoundary === undefined
      ? state
      : { ...state, nextChangeAt: evidence.nextApplicabilityBoundary };
  });
});

/**
 * Prices a catalogue page in the owner's own terms: each variant through the exact Price resolution with its own
 * resolution input at the trusted instant, with the same Current Tenant Currency Support proof the whole-candidate
 * decision uses. With `readEnded` it also answers the base states of the page.
 */
export const readCatalogPagePrices = Effect.fn('CatalogPagePrices.read')(function* read<Failure = never>(
  trusted: ExactPriceResolutionTrustedContext,
  owner: CatalogPagePricesOwnerReads,
  variants: readonly CatalogPageVariant[],
  readEnded?: EndedPricesRead<Failure>,
) {
  const effectiveAt = DateTime.formatIso(trusted.trustedOperationAt);
  const currencySupport = yield* resolveCurrentSupportedCurrencies(
    { effectiveAt, tenantId: trusted.tenantId },
    { tenantId: trusted.tenantId },
    owner.loadCurrencySupport,
  );
  if (!Schema.is(CurrentSupportedCurrenciesSuccessSchema)(currencySupport)) {
    return { _tag: 'CURRENCY_SUPPORT_NOT_CURRENT' as const, currencySupport, effectiveAt };
  }
  // Variants ask together, so the owner answers each question of the page (the group Price, the no-group Price where the
  // group has none, the Tiers) in one statement. All Prices come first: the one transaction never runs two statements.
  const resolved = yield* Effect.forEach(
    variants,
    ({ item, resolutionInput }) =>
      owner
        .resolveExactPrice({ currencySupport, resolutionInput }, trusted)
        .pipe(Effect.map((resolution) => ({ item, resolution }))),
    { concurrency: CATALOG_PAGE_VARIANTS },
  );
  const prices = yield* Effect.forEach(
    resolved,
    ({ item, resolution }) => catalogPagePriceOf(item, resolution, owner.readCurrentQuantityTierSet),
    { concurrency: CATALOG_PAGE_VARIANTS },
  );
  const priced = { _tag: 'CATALOG_PAGE_PRICED' as const, effectiveAt, prices };
  if (readEnded === undefined) {
    return priced;
  }
  const baseStates = yield* baseStatesOf(
    resolved.map(({ resolution }) => resolution),
    readEnded,
  );
  return { ...priced, baseStates };
});
