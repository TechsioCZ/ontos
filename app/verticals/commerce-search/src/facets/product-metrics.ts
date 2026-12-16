import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import {
  CoreSearchDecimalSchema,
  canonicalCoreSearchDecimal,
  compareCoreSearchDecimal,
  compareCoreSearchText,
} from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Schema } from 'effect';

import { memberPolicy } from '../query/variant-policy.ts';
import { toCoreDecimal } from './decimal.ts';
import {
  beforeBoundary,
  currentMetricScope,
  currentRoster,
  decodeMetricInput,
  indexCatalogTargets,
  sameMetricContext,
  selectionKey,
} from './metric-evidence.ts';
import type { MetricRequest, ProductMetricInput, SelectionTarget } from './metric-evidence.ts';
import { DiscoveryFacetInvalid } from './model.ts';

export type { ProductMetricInput } from './metric-evidence.ts';

const unknown = { kind: 'unknown' } as const;
const unavailable = () => new DiscoveryFacetInvalid({ code: 'invalid_facet_owner_facts' });
const invalid = () => new DiscoveryFacetInvalid({ code: 'invalid_facet_filter' });
type Evidence = Extract<MetricRequest['evidence'], { readonly kind: 'complete' }>;
type Price = NonNullable<Evidence['prices']>[number];
type Availability = NonNullable<Evidence['availability']>[number];
type PriceSort = NonNullable<MetricRequest['priceSort']>;

/** Only Current, customer-safe decisions from the admitted basis can witness a selection. */
const decisionsBySelection = <Decision extends Price | Availability>(
  context: MetricRequest['context'],
  decisions: readonly Decision[] | undefined,
  now: DateTime.Utc,
) => {
  const index = new Map<string, Decision | undefined>();
  for (const decision of decisions ?? []) {
    if (
      sameMetricContext(context, decision.context) &&
      !DateTime.isGreaterThan(DateTime.makeUnsafe(decision.observedAt), now) &&
      beforeBoundary(now, decision.nextApplicabilityBoundary)
    ) {
      const key = selectionKey(decision);
      // Two decisions for one selection do not prove which is Current.
      index.set(key, index.has(key) ? undefined : decision);
    }
  }
  return index;
};

/** Matching keys come from the same authorized facet members, after all non-commercial conditions. */
const matchingSelections = (
  { exactTargets = [], matchingVariantKeys, options }: MetricRequest,
  { options: selectable, variants }: ReturnType<typeof indexCatalogTargets>,
) => {
  const matched = new Set(matchingVariantKeys ?? variants.keys());
  const exact = new Set<string>();
  const exactMembers = new Set<string>();
  for (const target of exactTargets) {
    const key = catalogSearchRefKey(target.variantRef);
    if (!variants.has(key)) {
      return null;
    }
    if (target.kind === 'package_option') {
      const optionKey = catalogSearchRefKey(target.packageDefinitionRef);
      if (selectable.get(optionKey)?.variant !== key) {
        return null;
      }
      exact.add(optionKey);
    } else {
      exact.add(key);
    }
    exactMembers.add(key);
  }
  const { compatibility, members } = memberPolicy(options);
  const strict = compatibility === 'strict' && exact.size > 0;
  if ([...matched].some((key) => !variants.has(key))) {
    return null;
  }
  const matches = strict
    ? [...matched].some((key) => exactMembers.has(key))
    : matchingVariantKeys === undefined || matched.size > 0;
  return {
    accepts: ({ selection }: SelectionTarget) =>
      members === 'all' ||
      (matched.has(catalogSearchRefKey(selection.variantRef)) &&
        (!strict || exact.has(catalogSearchRefKey(selection.packageOption?.optionRef ?? selection.variantRef)))),
    matches,
    matching: members === 'matching',
  };
};

const witnessOf = ({
  evidenceRef,
  packageRoleRevision,
  quantityBasis,
  selection,
  variantRevision,
}: Price | Availability): SelectionTarget & { readonly evidenceRef: string } => {
  const witness = { evidenceRef, quantityBasis, selection, variantRevision };
  return packageRoleRevision === undefined ? witness : { ...witness, packageRoleRevision };
};

const availabilityOf = (decisions: readonly (Availability | undefined)[]) => {
  const witness = decisions.find((decision) => decision?.outcome === 'AVAILABLE');
  if (witness !== undefined) {
    return { ...witnessOf(witness), kind: 'available' } as const;
  }
  // An informational shortage cannot establish unavailability for an exact purchase.
  return unknown;
};

const isCoreDecimal = Schema.is(CoreSearchDecimalSchema);
const minimumPrice = (
  selections: readonly SelectionTarget[],
  prices: ReadonlyMap<string, Price | undefined>,
  requiredAvailability: ReadonlyMap<string, Availability | undefined> | undefined,
) => {
  let best: { readonly decision: Price; readonly value: string } | undefined;
  for (const target of selections) {
    const key = selectionKey(target);
    if (requiredAvailability !== undefined) {
      const outcome = requiredAvailability.get(key)?.outcome;
      if (outcome === 'UNAVAILABLE') {
        continue;
      }
      if (outcome !== 'AVAILABLE') {
        return unknown;
      }
    }
    const decision = prices.get(key);
    if (decision === undefined) {
      return unknown;
    }
    const value = canonicalCoreSearchDecimal(decision.amount);
    if (!isCoreDecimal(value) || value.startsWith('-')) {
      return unknown;
    }
    if (best === undefined || compareCoreSearchDecimal(value, best.value) < 0) {
      best = { decision, value };
    }
  }
  return best === undefined ? unknown : ({ ...witnessOf(best.decision), kind: 'known', value: best.value } as const);
};

const pricePredicate = Effect.fn('CommerceSearch.pricePredicate')(function* pricePredicate(
  range: MetricRequest['priceRange'],
) {
  if (range === undefined) {
    return { inRange: () => true, max: null, min: null };
  }
  const min =
    range.min === undefined
      ? undefined
      : yield* toCoreDecimal(range.min).pipe(Effect.catchTag('FacetDecimalInvalid', invalid));
  const max =
    range.max === undefined
      ? undefined
      : yield* toCoreDecimal(range.max).pipe(Effect.catchTag('FacetDecimalInvalid', invalid));
  if (
    (min === undefined && max === undefined) ||
    (min !== undefined && max !== undefined && compareCoreSearchDecimal(min, max) > 0)
  ) {
    return yield* invalid();
  }
  const inRange = (price: ReturnType<typeof minimumPrice>) =>
    price.kind === 'known' &&
    (min === undefined || compareCoreSearchDecimal(price.value, min) >= 0) &&
    (max === undefined || compareCoreSearchDecimal(price.value, max) <= 0);
  return { inRange, max, min };
});

const requiredOwnerMissing = ({ evidence, priceRange, priceSort, requireAvailable }: MetricRequest) => {
  const needsPrice = priceRange !== undefined || priceSort !== undefined;
  if (evidence.kind !== 'complete') {
    return evidence.kind === 'unavailable' && (needsPrice || requireAvailable);
  }
  return (needsPrice && evidence.prices === undefined) || (requireAvailable && evidence.availability === undefined);
};

const resolveAt = Effect.fnUntraced(function* resolveAt(
  request: MetricRequest,
  now: DateTime.Utc,
  inRange: (price: ReturnType<typeof minimumPrice>) => boolean,
) {
  const {
    candidate: { productRef },
    context,
    evidence,
    priceRange,
    requireAvailable,
  } = request;
  const targets = indexCatalogTargets(request.candidate);
  const cohort = matchingSelections(request, targets);
  if (
    cohort === null ||
    productRef.tenantId !== context.claims.tenantId ||
    !currentMetricScope(context, now) ||
    requiredOwnerMissing(request)
  ) {
    return yield* unavailable();
  }
  if (!cohort.matches || evidence.kind !== 'complete' || !currentRoster(request, evidence, targets, now)) {
    return {
      availability: unknown,
      matches: cohort.matches && !requireAvailable && priceRange === undefined,
      price: unknown,
      productRef,
    };
  }
  const selections = evidence.selections.filter(cohort.accepts);
  const available = decisionsBySelection(context, evidence.availability, now);
  const outcomes = selections.map((target) => available.get(selectionKey(target)));
  const availability = availabilityOf(outcomes);
  // Product-level availability is existential: it does not narrow the Product-level minimum.
  const price = minimumPrice(
    selections,
    decisionsBySelection(context, evidence.prices, now),
    requireAvailable && cohort.matching ? available : undefined,
  );
  return {
    availability,
    matches: inRange(price) && (!requireAvailable || availability.kind === 'available'),
    price,
    productRef,
  };
});

const decodeRequest = (input: ProductMetricInput) =>
  decodeMetricInput(input).pipe(Effect.catchTag('SchemaError', unavailable));

/**
 * A per-Product consumer, never a permission check or Price read. The caller supplies the complete
 * authorized non-price matches and the effective policy. Missing required families fail the request.
 */
export const resolveProductMetrics = Effect.fn('CommerceSearch.resolveProductMetrics')(function* resolveProductMetrics(
  input: ProductMetricInput,
) {
  const request = yield* decodeRequest(input);
  return yield* resolveAt(request, yield* DateTime.now, (yield* pricePredicate(request.priceRange)).inRange);
});

export type ProductMetrics = Effect.Success<ReturnType<typeof resolveProductMetrics>>;

/** Within one admitted query only. Unknown is last and the public tie-break ascending in either direction. */
const compareProductPrice = (left: ProductMetrics, right: ProductMetrics, sort: PriceSort) => {
  if (left.price.kind !== right.price.kind) {
    return left.price.kind === 'known' ? -1 : 1;
  }
  if (left.price.kind === 'known' && right.price.kind === 'known') {
    const order = compareCoreSearchDecimal(left.price.value, right.price.value);
    if (order !== 0) {
      return sort === 'PRICE_ASC' ? order : -order;
    }
  }
  return compareCoreSearchText(catalogSearchRefKey(left.productRef), catalogSearchRefKey(right.productRef));
};

/** Compare the full admitted cohort at one instant. Never expose a bare comparator for unrelated prices. */
export const orderProductPrices = Effect.fn('CommerceSearch.orderProductPrices')(function* orderProductPrices(
  inputs: readonly ProductMetricInput[],
) {
  const requests = yield* Effect.forEach(
    inputs,
    Effect.fnUntraced(function* decodeProduct(input: ProductMetricInput) {
      const request = yield* decodeRequest(input);
      return { range: yield* pricePredicate(request.priceRange), request };
    }),
    { concurrency: 1 },
  );
  const [first] = requests;
  if (first === undefined) {
    return [];
  }
  const {
    range,
    request: { context, options, priceSort, requireAvailable },
  } = first;
  if (priceSort === undefined) {
    return yield* unavailable();
  }
  const seen = new Set<string>();
  for (const { range: current, request } of requests) {
    const key = catalogSearchRefKey(request.candidate.productRef);
    if (
      seen.has(key) ||
      current.min !== range.min ||
      current.max !== range.max ||
      !sameMetricContext(context, request.context) ||
      request.options.priceAvailabilityPolicy !== options.priceAvailabilityPolicy ||
      request.options.variantPolicy !== options.variantPolicy ||
      request.requireAvailable !== requireAvailable ||
      request.priceSort !== priceSort
    ) {
      return yield* unavailable();
    }
    seen.add(key);
  }
  const now = yield* DateTime.now;
  const products = yield* Effect.forEach(requests, ({ request }) => resolveAt(request, now, range.inRange), {
    concurrency: 1,
  });
  return products
    .filter(({ matches }) => matches)
    .toSorted((left, right) => compareProductPrice(left, right, priceSort));
});
