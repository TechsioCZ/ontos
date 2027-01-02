import type {
  PublicationAvailabilityRequest,
  PublicationAvailabilityResponse,
} from '@app/availability-contracts/publication-availability';
import type { CatalogPublicationSelectionMeaning } from '@app/catalog-selection-contracts/catalog-publication-source';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { ResolveCommerceMarketRequestSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type {
  ResolveCommerceMarketRequest,
  ResolveCommerceMarketResponse,
} from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { OperationalScope } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { CatalogStockDemandSchema } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import { DateTime, Effect, Match, Option, Predicate, Schema } from 'effect';

import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import { qualifyAvailabilityPositions } from '../domain/availability-reusable-quantity.ts';
import { availableAmount, coverageOf } from '../domain/availability-set-item.ts';
import { validateAvailabilitySourceAuthority } from '../domain/availability-source-authority.ts';
import { decideAvailabilityStock } from '../domain/availability-stock-decision.ts';
import { availabilityInventoryEvidenceService } from './availability-inventory-evidence.service.ts';
import type { AvailabilityInventoryReads } from './availability-inventory-evidence.service.ts';
import { availabilityCatalogOffer, availabilityPublicPurchase } from './availability-public-evidence.service.ts';
import type {
  AvailabilityDisclosureRead,
  AvailabilityPublicationSourceRead,
} from './availability-public-evidence.service.ts';

/*
 * Whether anyone may get one exact public offer now (D27). Each owner is asked in turn and the first that rules the
 * offer out, or cannot say, ends the question: nothing is concluded from the facts of the others.
 */

export type AvailabilityMarketRead = (
  request: ResolveCommerceMarketRequest,
) => Effect.Effect<CallOutcome<ResolveCommerceMarketResponse>>;

export interface PublicationAvailabilityExecution {
  readonly catalog: AvailabilityPublicationSourceRead;
  /** The Inventory Customer Configuration of the trusted Tenant, from deployment settings. */
  readonly customerConfigurationId: Option.Option<string>;
  readonly disclosure: AvailabilityDisclosureRead;
  readonly inventory: AvailabilityInventoryReads;
  readonly market: AvailabilityMarketRead;
  readonly scope: OperationalScope;
}

type Outcome = PublicationAvailabilityResponse['outcome'];
type Reason = PublicationAvailabilityResponse['reason'];

interface Conclusion {
  /** The stock a determinate outcome proved, in the Unit of the offer. */
  readonly available?: NonNullable<PublicationAvailabilityResponse['available']>;
  /** The owners' next clock boundaries of the facts this conclusion rests on. */
  readonly boundaries?: readonly (DateTime.Utc | undefined)[];
  readonly outcome: Outcome;
  readonly reason: Reason;
}

const notOffered = (reason: Reason, ...boundaries: readonly (DateTime.Utc | undefined)[]): Conclusion => ({
  boundaries,
  outcome: 'NOT_OFFERED',
  reason,
});
const cannotTell = (reason: Reason = 'OWNER_INDETERMINATE'): Conclusion => ({ outcome: 'INDETERMINATE', reason });

const boundaryOf = (value: string | undefined): DateTime.Utc | undefined =>
  value === undefined ? undefined : DateTime.makeUnsafe(value);

const marketRefs = ({ channel, marketId }: PublicationAvailabilityRequest, seller: string, tenantId: string) => ({
  channel,
  marketRef: {
    moduleId: 'commerce.market-catalog' as const,
    resourceId: marketId,
    resourceType: 'commerce.market-catalog.market' as const,
    tenantId,
  },
  sellingLegalEntityRef: {
    moduleId: 'core.identity' as const,
    resourceId: seller,
    resourceType: 'core.identity.legal-entity' as const,
    tenantId,
  },
});

type ServedMarket =
  | { readonly conclusion: Conclusion; readonly served: false }
  | {
      readonly evidenceRef: string;
      readonly observedAt: DateTime.Utc;
      readonly served: true;
      readonly validUntil: DateTime.Utc | undefined;
    };

const notServed = () => ({ conclusion: notOffered('NOT_SERVED'), served: false as const });
const unsure = () => ({ conclusion: cannotTell(), served: false as const });

/** Whether that Storefront and Channel serve this Market of this seller to anyone, without a purchasing subject. */
const servedMarket = Effect.fnUntraced(function* servedMarket(
  request: PublicationAvailabilityRequest,
  seller: string,
  { market, scope }: PublicationAvailabilityExecution,
  at: DateTime.Utc,
): Effect.fn.Return<ServedMarket> {
  const refs = marketRefs(request, seller, scope.tenantId);
  const question = yield* Schema.decodeUnknownEffect(ResolveCommerceMarketRequestSchema)({
    channel: refs.channel,
    effectiveAt: DateTime.formatIso(at),
    explicitSelection: { marketRef: refs.marketRef, sellingLegalEntityRef: refs.sellingLegalEntityRef },
    sellingLegalEntityRestriction: refs.sellingLegalEntityRef,
    storefrontRef: { appId: request.storefrontAppId, tenantId: scope.tenantId },
  }).pipe(Effect.option);
  if (Option.isNone(question)) {
    return { conclusion: cannotTell(), served: false };
  }
  const outcome = yield* market(question.value);
  const answered = callAnswer(outcome);
  if (Option.isNone(answered)) {
    return { conclusion: cannotTell('OWNER_UNAVAILABLE'), served: false };
  }
  return Match.value(answered.value).pipe(
    Match.discriminatorsExhaustive('outcome')({
      MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT: unsure,
      MARKET_ELIGIBILITY_UNAVAILABLE: () => ({ conclusion: cannotTell('OWNER_UNAVAILABLE'), served: false as const }),
      MARKET_NOT_ACTIVE: notServed,
      MARKET_NOT_ALLOWED_FOR_STOREFRONT: notServed,
      MARKET_NOT_ALLOWED_FOR_SUBJECT_OR_CHANNEL: notServed,
      MARKET_RESOLVED: ({ nextApplicabilityBoundary, selectedTuple }): ServedMarket =>
        selectedTuple.marketRef.resourceId === request.marketId &&
        selectedTuple.sellingLegalEntityRef.resourceId === seller &&
        selectedTuple.channel === request.channel
          ? {
              evidenceRef: `commerce.market-catalog.storefront-association:${selectedTuple.associationRef.resourceId}:r${selectedTuple.associationRevision}`,
              observedAt: at,
              served: true,
              validUntil: nextApplicabilityBoundary,
            }
          : unsure(),
      MARKET_SELECTION_REQUIRED: unsure,
    }),
  );
});

const stockReasons = {
  AVAILABLE: 'STOCK_COVERS_QUANTITY',
  INDETERMINATE: 'OWNER_INDETERMINATE',
  UNAVAILABLE: 'STOCK_INSUFFICIENT',
} as const;

const stockConclusion = Effect.fnUntraced(function* stockConclusion(
  request: PublicationAvailabilityRequest,
  execution: PublicationAvailabilityExecution,
  offer: {
    readonly meaning: CatalogPublicationSelectionMeaning;
    readonly unitId: string;
  },
  market: Extract<ServedMarket, { readonly served: true }>,
  seller: string,
) {
  const { customerConfigurationId, inventory, scope } = execution;
  if (Option.isNone(customerConfigurationId)) {
    return cannotTell('OWNER_UNAVAILABLE');
  }
  const { tenantId } = scope;
  const catalogRef = (resourceType: string, resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType,
    tenantId,
  });
  const { packageContent, ...meaning } = offer.meaning;
  const loose = {
    productRef: catalogRef('commerce.catalog.product', request.selection.productId),
    variantRef: catalogRef('commerce.catalog.variant', request.selection.variantId),
  };
  // A pack is asked about as that exact pack and content revision, never as its pieces.
  const packOf = ({ packageDefinitionId, revision }: NonNullable<typeof packageContent>) => {
    const optionRef = catalogRef('commerce.catalog.package-definition', packageDefinitionId);
    return { contentRevision: { resourceRef: optionRef, revision }, optionRef };
  };
  const selection = yield* Schema.decodeUnknownEffect(CatalogSelectionSchema)(
    packageContent === undefined ? loose : { ...loose, packageOption: packOf(packageContent) },
  ).pipe(Effect.orDie);
  const unitRef = yield* Schema.decodeUnknownEffect(ProductUnitRefSchema)(
    catalogRef('commerce.catalog.product-unit', offer.unitId),
  ).pipe(Effect.orDie);
  const quantity = { amount: request.quantity.amount, unitRef };
  const exactSelectionMeaning = yield* Schema.decodeUnknownEffect(
    CatalogStockDemandSchema.fields.exactSelectionMeaning,
  )(meaning).pipe(Effect.orDie);
  const refs = marketRefs(request, seller, tenantId);
  const snapshot = yield* availabilityInventoryEvidenceService(inventory, {
    customerConfigurationId: customerConfigurationId.value,
    demandOccurrenceId: `availability:${scope.correlationId}`.slice(0, 300),
    exactSelectionMeaning,
    // The publication context: what Market serves to anyone, with no purchasing subject.
    sharingContext: {
      channel: request.channel,
      commerceMarketRef: refs.marketRef,
      customerConfigurationId: customerConfigurationId.value,
      evidenceRef: market.evidenceRef,
      observedAt: DateTime.formatIso(market.observedAt),
      sellingLegalEntityRef: refs.sellingLegalEntityRef,
      status: 'CURRENT_OWNER_VERIFIED',
      storefrontRef: { appId: request.storefrontAppId, tenantId },
      tenantId,
    },
    subject: { quantity, selection },
  });
  const { configuration, positions, set } = snapshot;
  const stock = yield* validateAvailabilitySourceAuthority(
    {
      authorityPath: 'INVENTORY_PUBLIC_BOUNDARY',
      fallbackApplied: false,
      positions: positions.map(({ evidence }) => evidence),
      selectedBackendConfiguration: configuration,
    },
    { configuration, subject: { quantity, selection } },
  ).pipe(Effect.option);
  if (Option.isNone(stock)) {
    return cannotTell();
  }
  const qualified = qualifyAvailabilityPositions(positions, quantity.amount);
  const { outcome } = decideAvailabilityStock({
    positions: stock.value.positions,
    qualification: {
      positions: qualified,
      set:
        set === undefined
          ? { _tag: 'UNPROVEN' }
          : { _tag: 'COMPLETE', evidence: set.completeness, predicateRef: set.completeness.scope.predicateRef },
    },
    requested: quantity,
  });
  const conclusion: Conclusion = {
    boundaries: [set?.completeness.nextApplicabilityBoundary],
    outcome,
    reason: stockReasons[outcome],
  };
  return outcome === 'INDETERMINATE'
    ? conclusion
    : { ...conclusion, available: { amount: availableAmount(qualified), unitRef } };
});

const conclude = Effect.fnUntraced(function* conclude(
  request: PublicationAvailabilityRequest,
  execution: PublicationAvailabilityExecution,
  at: DateTime.Utc,
): Effect.fn.Return<Conclusion, AvailabilityOwnerFailure> {
  const seller = execution.scope.legalEntityId;
  if (seller === undefined) {
    return cannotTell();
  }
  const market = yield* servedMarket(request, seller, execution, at);
  if (!market.served) {
    return market.conclusion;
  }
  const offer = yield* availabilityCatalogOffer(execution.catalog, request.selection);
  if (offer.kind !== 'quantified') {
    if (offer.kind === 'meaning_not_stated') {
      return cannotTell('SELECTION_MEANING_NOT_STATED');
    }
    return notOffered(offer.kind === 'not_found' ? 'NOT_FOUND' : 'NOT_SELLABLE');
  }
  const askedUnit =
    'unit' in request.quantity
      ? offer.selection.quantity.unit === request.quantity.unit
      : offer.quantityBasis.unitId === request.quantity.unitId;
  if (!askedUnit) {
    return notOffered('NOT_SELLABLE');
  }
  const catalogBoundary = boundaryOf(offer.validUntil);
  const { kind, packageContent } = offer.exactSelectionMeaning;
  // A pack stated without its content cannot be told from its pieces.
  if (kind === 'PACKAGE_OPTION' && packageContent === undefined) {
    return cannotTell('SELECTION_MEANING_NOT_STATED');
  }
  const purchase = yield* availabilityPublicPurchase(execution.disclosure, {
    channel: request.channel,
    marketId: request.marketId,
    packageOptionId: packageContent?.packageDefinitionId,
    productId: request.selection.productId,
    sellingLegalEntityId: seller,
    storefrontApplicationId: request.storefrontApplicationId,
    variantId: request.selection.variantId,
  });
  if (purchase.outcome === 'INDETERMINATE') {
    return cannotTell();
  }
  const offerBoundaries = [market.validUntil, catalogBoundary, purchase.position.validUntil];
  if (purchase.outcome === 'NOT_ELIGIBLE') {
    return notOffered('NOT_ELIGIBLE', ...offerBoundaries);
  }
  const stock = yield* stockConclusion(
    request,
    execution,
    { meaning: offer.exactSelectionMeaning, unitId: offer.quantityBasis.unitId },
    market,
    seller,
  );
  return { ...stock, boundaries: [...offerBoundaries, ...(stock.boundaries ?? [])] };
});

/** What the stock says about the whole asked amount, as the set read states it; an offer nobody may get has none. */
const coverageAnswer = ({ available, outcome }: Conclusion, requiredAmount: string) => {
  if (outcome === 'NOT_OFFERED') {
    return {};
  }
  return outcome === 'INDETERMINATE' || available === undefined
    ? { coverage: 'UNVERIFIABLE' as const, requiredAmount }
    : { available, coverage: coverageOf(outcome, available.amount), requiredAmount };
};

export const publicationAvailabilityService = Effect.fn('publicationAvailabilityService')(
  function* publicationAvailabilityService(
    request: PublicationAvailabilityRequest,
    execution: PublicationAvailabilityExecution,
  ): Effect.fn.Return<PublicationAvailabilityResponse> {
    const observedAt = yield* trustedNow.pipe(Effect.orDie);
    const conclusion = yield* conclude(request, execution, observedAt).pipe(
      Effect.catchTags({
        AvailabilityOwnerEvidenceUnavailable: () => Effect.succeed(cannotTell('OWNER_UNAVAILABLE')),
        AvailabilityOwnerEvidenceUnverifiable: () => Effect.succeed(cannotTell()),
      }),
    );
    const { boundaries = [], outcome, reason } = conclusion;
    const [validUntil] = boundaries.filter(Predicate.isNotUndefined).toSorted(DateTime.Order);
    const answer = { ...coverageAnswer(conclusion, request.quantity.amount), observedAt, outcome, reason };
    return validUntil === undefined || outcome === 'INDETERMINATE' ? answer : { ...answer, validUntil };
  },
);
