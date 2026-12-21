import type {
  RETAIL_PRICING_TOO_MANY,
  RetailListingPricing,
} from '@app/commerce-search-contracts/storefront-product-search';
import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { releaseCurrent } from './release.ts';
import type {
  CatalogStockRosterAnswer,
  CatalogStockRosterRead,
  StockRosterProducts,
} from '../services/stock-roster.ts';
import type { CoreSearchCompleteSetReadService } from '@app/core-runtime/search/retrieval/complete-set-read';
import {
  RetrievalMergedHitSchema,
  RetrievalRequestSchema,
  CODE_PREFIX,
  CURRENT_EXACT_CODE,
  EXACT_PUBLIC_TITLE,
  HISTORICAL_CODE,
} from '@app/core-runtime/search/retrieval/contracts';
import { coreSearchStableDigest, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredHit } from '@app/core-runtime/search/structured/contracts';
import { STRUCTURED_MAX_ADJUSTMENT } from '@app/core-runtime/search/structured/model';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import assert from 'node:assert/strict';

import {
  DiscoveryProductHitSchema,
  discoveryExactTarget,
} from '@app/commerce-search-contracts/domain/discovery-result';
import { CommerceSearchCatalogTargetSchema } from '@app/commerce-search-contracts/domain/target-hint';
import type { SearchOptions } from '../configuration/policy/schema.ts';
import { MatchReasonSchema } from '@app/commerce-search-contracts/domain/match-reasons';
import type { MatchReason } from '@app/commerce-search-contracts/domain/match-reasons';
import { facetKeyOf, facetTermOf } from '../facets/model.ts';
import { withDeferredAdmission } from './context.ts';
import { withStorefrontFastPath } from './fast-path.ts';
import { buildCoreQuery, facetSelection } from './core-query.ts';
import {
  CompleteListingPlanner,
  readVerifiedDiscoveryPage,
  resolveServingDiscoveryBinding,
  runBoundDiscoveryQuery,
  withPublicationRestart,
} from './discovery-pipeline.ts';
import type { DiscoveryQueryInput, runDiscoveryQuery } from './discovery-pipeline.ts';
import {
  discoveryRefKey,
  structuredHitObservations,
  structuredMatchEvidence,
  toPublicMatchEvidence,
} from './j-consumer/evidence.ts';
import type { PublicMatchGrant, StructuredMatchObservation } from './j-consumer/evidence.ts';
import { commerceCompleteSetRead } from './j-consumer/complete-read.ts';
import type { SealedCompleteListing } from './j-consumer/complete-read.ts';
import { commerceDiscoveryOperation } from './j-consumer/plan.ts';
import { traverseCommerceClassification } from './j-consumer/relations.ts';
import type { SealedClassificationIndex } from './j-consumer/relations.ts';
import { RELEVANCE, unavailableCoreQuery } from './order.ts';
import { logProductSearchFailure } from '../services/guest-admission.ts';
import { mapDiscoveryOutcome } from './outcome.ts';
import { QUERY_PARSE_OPTIONS, decodeListing } from './request.ts';
import { memberPolicy } from './variant-policy.ts';
import { discoveryMemberKey } from '../projection/document/evidence.ts';
import type { DiscoveryIntent } from './request.ts';
import { isStorefrontPriceSort, isStorefrontSortKey } from '@app/commerce-search-contracts/domain/storefront-search';
import type {
  StorefrontListingRequestSchema,
  StorefrontMetricFacet,
  StorefrontMetricFacetProduct,
  StorefrontSortKey,
  StorefrontStockRoster,
} from '@app/commerce-search-contracts/domain/storefront-search';
import type { FacetHypothesis } from './metric-facet-hypotheses.ts';

export const productGroup = 'PRODUCTS';
const DIRECT = 'direct';
const BOOST = 'boost';
const BURY = 'bury';
const PIN = 'pin';
const decodeReason = Schema.decodeUnknownOption(MatchReasonSchema, QUERY_PARSE_OPTIONS);
const decodeHit = Schema.decodeUnknownEffect(DiscoveryProductHitSchema, QUERY_PARSE_OPTIONS);

type Observation = ReturnType<typeof readVerifiedDiscoveryPage>;
// Projects the released target out of a public explanation entry; the entry's other keys are its own.
const decodeReleasedTarget = Schema.decodeUnknownOption(Schema.Struct({ target: CommerceSearchCatalogTargetSchema }), {
  onExcessProperty: 'ignore',
});
const decodeRevision = Schema.decodeUnknownOption(RetrievalMergedHitSchema.fields.revision, QUERY_PARSE_OPTIONS);

/**
 * The public mechanism of a text reason. Core ranks a word-prefix match as `direct`; its slot
 * evidence names the roles that needed the prefix, and the reason of such a role says `prefix`.
 */
const publicMechanism = (
  hit: CoreSearchStructuredHit,
  { match }: StructuredMatchObservation['witness'],
  reason: string,
) => {
  if (reason === EXACT_PUBLIC_TITLE) {
    return 'exact_title';
  }
  const wordPrefix =
    reason === DIRECT && match.kind !== 'code' && hit.slots?.[match.slot]?.prefixRoles?.includes(match.role) === true;
  return wordPrefix ? 'prefix' : reason;
};

/** The public reason of one displayable match, if its evidence may be disclosed at all. */
const publicReason = (
  hit: CoreSearchStructuredHit,
  { binding, locus, witness }: StructuredMatchObservation,
  slots: readonly string[],
) => {
  const evidence = structuredMatchEvidence(hit, witness, slots);
  const revision = decodeRevision(witness.documentRevision);
  if (evidence === undefined || Option.isNone(revision)) {
    return Option.none();
  }
  const grant: PublicMatchGrant = {
    evidence,
    productRef: witness.productRef,
    productRevision: witness.documentRevision,
  };
  const { target } = binding ?? {};
  const disclosedGrant = binding?.display === true && target !== undefined ? { ...grant, target } : grant;
  const membership = evidence.kind;
  const explanation = toPublicMatchEvidence(
    {
      codeTargets: binding === undefined ? [] : [{ display: binding.display, evidence, target: binding.target }],
      evidence: [evidence],
      membership,
      paths: [{ coherentSubject: witness.coherentSubject, evidence: [evidence], membership, satisfiedPredicates: [] }],
      ref: witness.productRef,
      revision: revision.value,
    },
    [disclosedGrant],
  );
  if (explanation.kind !== 'explained') {
    return Option.none();
  }
  const [entry] = explanation.entries;
  const releasedTarget = Option.getOrUndefined(decodeReleasedTarget(entry))?.target;
  if (entry.reason === CURRENT_EXACT_CODE && evidence.kind === CURRENT_EXACT_CODE) {
    const reason = { codeKind: evidence.codeKind, kind: 'current_code' };
    return decodeReason(releasedTarget === undefined ? reason : { ...reason, target: releasedTarget });
  }
  if (entry.reason === HISTORICAL_CODE) {
    return decodeReason({ codeKind: 'sku', kind: 'historical_code', originalTarget: releasedTarget });
  }
  // A code the query only starts is a match, not a disclosed reason.
  if (entry.reason === CODE_PREFIX) {
    return Option.none();
  }
  return decodeReason({
    ...locus,
    field: witness.basis.field,
    kind: 'text',
    mechanism: publicMechanism(hit, witness, entry.reason),
  });
};

/**
 * The public reason of each match Core decided for one page row, with the query slot of a text match.
 * `none` is a match that is never disclosed.
 */
const publicReasonChoices = (hit: CoreSearchStructuredHit, slots: readonly string[]) =>
  structuredHitObservations(hit).map((observation) => {
    if (Option.isNone(observation) || !observation.value.display) {
      return Option.none();
    }
    const { match } = observation.value.witness;
    const slot = match.kind === 'code' ? undefined : match.slot;
    return publicReason(hit, observation.value, slots).pipe(Option.map((reason) => ({ reason, slot })));
  });

/** Public reasons of one page row from the occurrence evidence Core decided for it. */
export const publicReasons = (hit: CoreSearchStructuredHit, slots: readonly string[]) => {
  const choices = publicReasonChoices(hit, slots);
  return {
    reasons: [
      ...new Map(
        choices.flatMap((choice) =>
          Option.isSome(choice) ? [[coreSearchStableJson(choice.value.reason), choice.value.reason] as const] : [],
        ),
      ).values(),
    ],
    undisclosed: choices.some(Option.isNone),
  };
};

type ProductRef = (typeof DiscoveryProductHitSchema.Type)['identity']['productRef'];

type AdjustmentRules = Option.Option.Value<Observation['adjustmentRules']>;
type MerchandisingRuleId = AdjustmentRules[number]['ruleId'];

/**
 * The boost and bury rules Core applied to one hit (`CoreSearchStructuredHit.adjustments`), each resolved by index to
 * the rule of this page's own order, and whether their amounts summed beyond the limit Core clamps a hit's adjustment
 * to. A hit without attribution, or an index the order does not hold as a boost or bury, is refused, never skipped.
 */
const appliedMerchandising = Effect.fnUntraced(function* appliedMerchandising(
  { adjustments }: CoreSearchStructuredHit,
  rules: AdjustmentRules,
) {
  if (adjustments === undefined) {
    return yield* unavailableCoreQuery();
  }
  const boosts: MerchandisingRuleId[] = [];
  const buries: MerchandisingRuleId[] = [];
  let sum = 0;
  for (const index of adjustments) {
    const rule = rules[index];
    if (rule === undefined || rule.adjustment.kind === PIN) {
      return yield* unavailableCoreQuery();
    }
    const { amount, kind } = rule.adjustment;
    (kind === BOOST ? boosts : buries).push(rule.ruleId);
    sum += kind === BURY ? -amount : amount;
  }
  return { boosts, buries, clamped: Math.abs(sum) > STRUCTURED_MAX_ADJUSTMENT };
});

/**
 * Where one Product stands in a released page, which of its public reasons matched which query words and, when the
 * page was read with attribution, which merchandising rules applied to it, read from the same Core evidence as the
 * page's match reasons and from the order the page was ranked with. It reads nothing; a Product absent from the page is
 * `not_in_answer` whatever the reason. `query` is the text the page was asked for: a text reason names its slot's
 * words, a code reason the whole input it was probed by.
 */
export const explainProduct = Effect.fnUntraced(function* explainProduct(
  hits: readonly CoreSearchStructuredHit[],
  {
    adjustmentRules,
    query,
    slots,
  }: {
    readonly adjustmentRules: Observation['adjustmentRules'];
    readonly query: string;
    readonly slots: Observation['slots'];
  },
  productRefs: readonly ProductRef[],
  target: ProductRef,
) {
  const key = discoveryRefKey(target);
  const index = productRefs.findIndex((ref) => discoveryRefKey(ref) === key);
  const hit = hits.find(({ document }) => discoveryRefKey(document.ref) === key);
  if (index === -1 || hit === undefined) {
    return { kind: 'not_in_answer' } as const;
  }
  const merchandising = Option.isSome(adjustmentRules)
    ? Option.some(yield* appliedMerchandising(hit, adjustmentRules.value))
    : Option.none();
  const words = slots.map(({ alternatives }) => alternatives.map(({ text }) => text));
  // Core matches a code against the whole trimmed input (`detectCodes`), never against one word of it.
  const codeInput = [query.trim()];
  const matches = new Map<string, { readonly queryTerms: readonly string[]; readonly reason: MatchReason }>();
  for (const choice of publicReasonChoices(
    hit,
    slots.map(({ id }) => id),
  )) {
    if (Option.isSome(choice)) {
      const { reason, slot } = choice.value;
      const reasonKey = coreSearchStableJson(reason);
      const terms = slot === undefined ? codeInput : (words[slot] ?? []);
      matches.set(reasonKey, { queryTerms: [...(matches.get(reasonKey)?.queryTerms ?? []), ...terms], reason });
    }
  }
  const explained = {
    kind: 'in_answer',
    matches: [...matches.values()].map(({ queryTerms, reason }) => ({ queryTerms: [...new Set(queryTerms)], reason })),
    pinned: hit.pinned,
    position: index + 1,
  } as const;
  // Without attribution the answer carries no merchandising at all, never an empty list that reads as none applied.
  return Option.isSome(merchandising) ? { ...explained, merchandising: merchandising.value } : explained;
});

/**
 * The exact target a page row releases: the one its disclosed reasons name, unless some evidence stays undisclosed or a
 * sibling competes. Broad code matching admits code-only siblings, and a sibling with its own text can compete even
 * when a Product field won the displayed lexical path on the exact-code member.
 */
const releasedExactTarget = (
  hit: CoreSearchStructuredHit,
  { reasons, undisclosed }: ReturnType<typeof publicReasons>,
  hasAttributeFilters: boolean,
) => {
  const competingMember =
    hasAttributeFilters && hit.codeMatches.some(({ member }) => hit.matchedMembers.some((key) => key !== member));
  return undisclosed || competingMember || hit.hasCompetingMemberText === true
    ? undefined
    : discoveryExactTarget(reasons);
};

export const assembleProducts: (
  observation: Observation,
) => Effect.Effect<readonly (typeof DiscoveryProductHitSchema.Type)[], Unavailable> = Effect.fnUntraced(
  function* assembleProducts(
    observation: Observation,
  ): Effect.fn.Return<readonly (typeof DiscoveryProductHitSchema.Type)[], Unavailable> {
    const slots = observation.slots.map(({ id }) => id);
    const products = yield* Effect.forEach(
      observation.page.hits,
      (hit) => {
        const disclosed = publicReasons(hit, slots);
        const { reasons } = disclosed;
        const exactTarget = releasedExactTarget(hit, disclosed, observation.hasAttributeFilters);
        const product = {
          identity: { kind: 'product', productRef: hit.document.ref },
          matchReasons: reasons,
          title: hit.document.title,
        };
        return decodeHit(exactTarget === undefined ? product : { ...product, exactTarget }).pipe(
          Effect.mapError(unavailableCoreQuery),
        );
      },
      { concurrency: 1 },
    );
    return [
      ...new Map(products.toReversed().map((hit) => [discoveryRefKey(hit.identity.productRef), hit])).values(),
    ].toReversed();
  },
);

export const ensureGroupRelease: (observation: Observation) => Effect.Effect<void, Unavailable> = Effect.fnUntraced(
  function* checkRelease(observation: Observation) {
    const at = yield* DateTime.now;
    if (!releaseCurrent(observation.proof, at, observation.retailPricing)) {
      return yield* unavailableCoreQuery();
    }
    return yield* Effect.void;
  },
);

type VerifiedPage = Parameters<typeof readVerifiedDiscoveryPage>[0];

// Only the complete listing operation mints a root page for the internal composition.
const completeListingPageMint = Symbol('complete listing page mint');

class CompleteListingPage {
  readonly #page: VerifiedPage;

  constructor(mint: typeof completeListingPageMint, page: VerifiedPage) {
    assert.ok(mint === completeListingPageMint);
    this.#page = page;
  }

  get verifiedPage(): VerifiedPage {
    return this.#page;
  }

  static readonly read = (page: CompleteListingPage | VerifiedPage): Observation =>
    readVerifiedDiscoveryPage(#page in page ? page.#page : page);
}

const readCompleteListingPage = CompleteListingPage.read;

type CompleteInput = Parameters<CoreSearchCompleteSetReadService['read']>[1];
type TraversalResult = ReturnType<typeof traverseCommerceClassification>;

interface ListingClassificationInput extends Pick<
  SealedCompleteListing,
  'authority' | 'coreScopeId' | 'members' | 'scope'
> {
  readonly allowsCategory: SealedClassificationIndex['allowsCategory'];
  readonly budget: Parameters<typeof traverseCommerceClassification>[3];
  /** Trusted complete planner input for this exact listing execution. Never accepted from the wire. */
  readonly complete: CompleteInput;
  readonly roots: Parameters<typeof traverseCommerceClassification>[2];
}

const noClassification = { kind: 'unavailable' } as const;

interface ListingClassificationRoot {
  readonly kind: 'ready';
  readonly request: Parameters<typeof traverseCommerceClassification>[0];
  readonly result: Extract<SealedClassificationIndex['result'], { kind: 'ready' }>;
}

/** Bind the internal reader and its original ready result to the already released listing. */
export const readListingClassificationRoot: (
  page: CompleteListingPage | VerifiedPage,
  input: ListingClassificationInput,
) => Effect.Effect<ListingClassificationRoot | typeof noClassification> = Effect.fnUntraced(
  function* readRoot(page, input) {
    const observation = readCompleteListingPage(page);
    const { authority, coreScopeId, members, scope } = input;
    const complete = observation.completeInput;
    const { guest } = observation.evidence;
    if (
      !observation.isAdmittedScope(scope) ||
      guest.tenantId !== scope.tenantId ||
      guest.sellingLegalEntityId !== scope.legalEntityId ||
      guest.storefrontAppId !== scope.trustedStorefrontId ||
      complete === undefined ||
      coreSearchStableJson(complete) !== coreSearchStableJson(input.complete) ||
      observation.continuation ||
      observation.page.next !== undefined ||
      observation.page.total !== observation.page.hits.length ||
      new Set(observation.page.hits.map(({ document }) => discoveryRefKey(document.ref))).size !==
        observation.page.total ||
      complete.ownerSort.kind !== 'none' ||
      complete.request.mode !== 'RANK_ONLY'
    ) {
      return noClassification;
    }
    const witnesses = observation.page.hits.map((hit) =>
      structuredHitObservations(hit).flatMap((source) => (Option.isNone(source) ? [] : [source.value.witness])),
    );
    const reader = yield* commerceCompleteSetRead(
      {
        read: (readScope, request) =>
          readScope === scope && coreSearchStableJson(request) === coreSearchStableJson(complete)
            ? Effect.succeed({ authority, coreScopeId, members, observation, scope, witnesses })
            : Effect.fail(noClassification),
      },
      scope,
    );
    const result = yield* reader.read(scope, complete).pipe(Effect.orElseSucceed(() => noClassification));
    if (result.kind !== 'ready') {
      return noClassification;
    }
    return { kind: 'ready', request: { reader, scope, sliceBinding: observation.evidence.seal.sliceBasisKey }, result };
  },
);

/** Internal composition over the already released listing; never issues another owner or page read. */
export const readListingClassification: (
  page: CompleteListingPage | VerifiedPage,
  input: ListingClassificationInput,
) => TraversalResult = Effect.fnUntraced(function* classify(verifiedPage, input) {
  const root = yield* readListingClassificationRoot(verifiedPage, input);
  if (root.kind !== 'ready') {
    return root;
  }
  return yield* traverseCommerceClassification(
    root.request,
    { allowsCategory: input.allowsCategory, result: root.result },
    input.roots,
    input.budget,
  );
});

export type GroupQueryContext = Parameters<typeof runDiscoveryQuery>[1];
type Unavailable = ReturnType<typeof unavailableCoreQuery>;
export type GroupResponse = Effect.Success<ReturnType<typeof mapDiscoveryOutcome>>;
export type GroupReaderError = Effect.Error<ReturnType<typeof mapDiscoveryOutcome>>;
export type BindingError = Effect.Error<ReturnType<typeof resolveServingDiscoveryBinding>>;
export type GroupReaderEnv = Effect.Services<ReturnType<typeof runDiscoveryQuery<never, never>>>;
export type ProductQueryOptions<E, R> = Pick<DiscoveryQueryInput<E, R>, 'requestedMarketId' | 'resolveTerms'>;
export type PagedProductOptions<E, R> = ProductQueryOptions<E, R> & {
  readonly stockRoster?: CatalogStockRosterRead;
  readonly total?: boolean;
};

type RawProductPage = Extract<Effect.Success<ReturnType<typeof runDiscoveryQuery>>, { kind: 'page' }>['page'];
interface PublicProductPage {
  readonly hits: Effect.Success<ReturnType<typeof assembleProducts>>;
  next?: string;
  total?: { readonly kind: 'exact'; readonly value: number };
}

export const publicProductPage = (page: RawProductPage, hits: Effect.Success<ReturnType<typeof assembleProducts>>) => {
  const result: PublicProductPage = { hits };
  if (page.next !== undefined) {
    result.next = page.next;
  }
  if (page.total !== undefined) {
    result.total = { kind: 'exact', value: page.total };
  }
  return result;
};

export const productQueryInput = <E, R>(
  intent: DiscoveryIntent,
  options: ProductQueryOptions<E, R>,
  pageSize: number,
  total: boolean,
): DiscoveryQueryInput<E, R> => {
  const base: DiscoveryQueryInput<E, R> = {
    group: productGroup,
    include: { matchedMembers: 50, total },
    intent,
    pageSize,
    resolveTerms: options.resolveTerms,
  };
  const input =
    intent.kind === 'listing' && intent.metricFacets === 'evaluate' ? { ...base, metricFacets: true as const } : base;
  const { requestedMarketId } = options;
  return requestedMarketId === undefined ? input : { ...input, requestedMarketId };
};

const compileCompleteListing: Effect.Services<typeof CompleteListingPlanner>['compile'] = Effect.fnUntraced(
  function* compile(listingPlan, scope) {
    // This planner can attest only lexical membership. A semantic-enabled policy has no paired mapping here.
    if (listingPlan.policy.options.semanticEnabled) {
      return Option.none();
    }
    const core = yield* buildCoreQuery(listingPlan).pipe(Effect.mapError(unavailableCoreQuery));
    const { filters, lexical, unit } = core;
    if (
      listingPlan.group !== productGroup ||
      unit.tenantId !== scope.tenantId ||
      lexical === undefined ||
      core.after !== undefined ||
      core.order.kind !== 'relevance'
    ) {
      return Option.none();
    }
    const categoryKind = 'category';
    const termsKind = 'terms';
    const categories =
      listingPlan.listingTerms?.filters.flatMap((filter) =>
        filter.kind === termsKind && filter.key.kind === categoryKind
          ? filter.values.flatMap((value) => (value.kind === categoryKind ? [value] : []))
          : [],
      ) ?? [];
    const [category] = categories;
    const expectedFilters =
      category === undefined
        ? []
        : [{ facet: facetKeyOf({ kind: categoryKind }), kind: termsKind, values: [facetTermOf(category)] }];
    if (categories.length > 1 || coreSearchStableJson(filters) !== coreSearchStableJson(expectedFilters)) {
      return Option.none();
    }
    const request = yield* Schema.decodeUnknownEffect(RetrievalRequestSchema)({
      consumer: commerceDiscoveryOperation,
      groups: [productGroup],
      hardPredicates:
        category === undefined
          ? []
          : [
              {
                id: 'public-category',
                kind: 'owner-rule',
                ownerModuleId: category.categoryRef.moduleId,
                rule: category.categoryRef.resourceId,
                ruleRevision: '1',
              },
            ],
      mode: 'RANK_ONLY',
      paths: ['lexical'],
      requestBinding: coreSearchStableDigest(core),
      requiredTextSlots: lexical.request.slots.map(({ id }) => id),
      tenantId: scope.tenantId,
    }).pipe(Effect.mapError(unavailableCoreQuery));
    return Option.some({
      completeInput: { group: request.groups[0], ownerSort: { kind: 'none' } as const, request },
      listingPlan,
    });
  },
);

type CompleteListingPageError<E> = E | GroupReaderError | BindingError;
export const commerceCompleteListingPlannerLayer: Layer.Layer<Effect.Services<typeof CompleteListingPlanner>> =
  Layer.succeed(CompleteListingPlanner, {
    compile: compileCompleteListing,
  });

type CompleteListingPageEnv<R> = R | GroupReaderEnv | Effect.Services<typeof CompleteListingPlanner>;

/** Internal root read. The installed complete planner sees the same admitted Core plan before queryPage. */
export const runCompleteListingPage: <E, R>(
  request: typeof StorefrontListingRequestSchema.Encoded,
  options: ProductQueryOptions<E, R>,
  context: GroupQueryContext,
) => Effect.Effect<CompleteListingPage, CompleteListingPageError<E>, CompleteListingPageEnv<R>> = Effect.fnUntraced(
  function* runCompleteListingPage(request, options, context) {
    yield* CompleteListingPlanner;
    const intent = yield* decodeListing(request);
    if (intent.cursor !== null && intent.cursor !== undefined) {
      return yield* unavailableCoreQuery();
    }
    const input = productQueryInput(intent, options, 24, true);
    const page = Effect.fnUntraced(function* completeListingPage(runContext: typeof context) {
      const binding = yield* resolveServingDiscoveryBinding(input, runContext);
      if ('kind' in binding) {
        return yield* unavailableCoreQuery();
      }
      const result = yield* runBoundDiscoveryQuery(input, { ...binding, emitContinuation: false }, runContext).pipe(
        Effect.catchTag('RestartRequired', unavailableCoreQuery),
      );
      const observation = readVerifiedDiscoveryPage(result.verifiedPage);
      if (observation.completeInput === undefined) {
        return yield* unavailableCoreQuery();
      }
      return new CompleteListingPage(completeListingPageMint, result.verifiedPage);
    });
    return yield* withDeferredAdmission(intent.languageTag, context, options.requestedMarketId, page);
  },
);

type ProductListingResponse = GroupResponse & {
  readonly metricFacets?: readonly StorefrontMetricFacet[];
  readonly retailPricing?: RetailListingPricing;
  readonly retailPricingDeclined?: typeof RETAIL_PRICING_TOO_MANY;
};
type Ref = Parameters<typeof catalogSearchRefKey>[0];
interface PricedSelection {
  readonly packageOption?: { readonly optionRef: Ref };
  readonly variantRef: Ref;
}
interface ExactSelection {
  readonly packageDefinitionRef?: Ref;
  readonly variantRef: Ref;
}

/**
 * Whether Core matched this Variant. Core returns its stored member keys, which carry whether the Variant's identity
 * may be shown; either kind is a matching member.
 */
const matchedVariant = (members: ReadonlySet<string>, variantRef: Ref) =>
  members.has(discoveryMemberKey(variantRef, ['DISPLAY'])) || members.has(discoveryMemberKey(variantRef, []));

/** Whether a Catalog selection is the exact target a code match released: the Variant itself, or that package. */
const isExactSelection = ({ packageOption, variantRef }: PricedSelection, exact: ExactSelection) =>
  catalogSearchRefKey(variantRef) === catalogSearchRefKey(exact.variantRef) &&
  (packageOption === undefined
    ? exact.packageDefinitionRef === undefined
    : exact.packageDefinitionRef !== undefined &&
      catalogSearchRefKey(packageOption.optionRef) === catalogSearchRefKey(exact.packageDefinitionRef));

/**
 * The Catalog selections whose prices make each Product's price metric (E-PRICE-BASIS/A, I4-PRICE #1767). Under
 * MATCHING_SELECTIONS only the Variants Core matched after every other condition count, and under
 * STRICT_COMPATIBILITY an exact code match narrows them to that one target; PRODUCT_LEVEL keeps every selection.
 * A Product whose relevant selections cannot be named gets none, so its metric stays unknown. Products are keyed by
 * id: the listing contract binds every roster Product to a hit of the one admitted Tenant.
 */
export const retailPriceCohorts = <Product extends Ref, Selection extends PricedSelection>(
  options: Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'>,
  pageHits: readonly {
    readonly document: { readonly ref: { readonly resourceId: string } };
    readonly matchedMembers: readonly string[];
  }[],
  hits: readonly {
    readonly exactTarget?: ExactSelection;
    readonly identity: { readonly productRef: Ref };
  }[],
  roster: readonly {
    readonly productRef: Product;
    readonly selections: readonly { readonly selection: Selection }[];
  }[],
) => {
  const { compatibility, members } = memberPolicy(options);
  const matched = new Map<string, ReadonlySet<string>>(
    pageHits.map(({ document, matchedMembers }) => [document.ref.resourceId, new Set(matchedMembers)]),
  );
  const exact = new Map<string, ExactSelection | undefined>(
    hits.map(({ exactTarget, identity }) => [identity.productRef.resourceId, exactTarget]),
  );
  return roster.map(({ productRef, selections }) => {
    const variants = matched.get(productRef.resourceId);
    const exactTarget = exact.get(productRef.resourceId);
    const relevant = selections.flatMap(({ selection }) =>
      (members === 'all' || (variants !== undefined && matchedVariant(variants, selection.variantRef))) &&
      (compatibility === 'broad' || exactTarget === undefined || isExactSelection(selection, exactTarget))
        ? [selection]
        : [],
    );
    return { productRef, selections: relevant };
  });
};

const isProductUnitRef = Schema.is(ProductUnitRefSchema);

/**
 * The Variants whose stock each listed Product shows (#1767): the Variants among the same relevant selections that make
 * its price metric (`retailPriceCohorts`), each in the Unit Catalog states for that Variant. A package is no stocked
 * Variant, so package selections are left out, and an exact package target names no Variant.
 */
export const listingStockRoster = (
  options: Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'>,
  pageHits: Parameters<typeof retailPriceCohorts>[1],
  hits: Parameters<typeof retailPriceCohorts>[2],
  roster: StockRosterProducts,
) => {
  // Catalog prices in inventory order. Stock belongs to the public page, in Core hit order.
  const positions = new Map(hits.map(({ identity }, index) => [catalogSearchRefKey(identity.productRef), index]));
  const position = ({ productRef }: StockRosterProducts[number]) =>
    positions.get(catalogSearchRefKey(productRef)) ?? hits.length;
  return retailPriceCohorts(
    options,
    pageHits,
    hits,
    roster
      .toSorted((left, right) => position(left) - position(right))
      .map(({ productRef, selections }) => ({
        productRef,
        selections: selections.flatMap(({ quantityBasis: { unitRef }, selection: { packageOption, variantRef } }) =>
          packageOption === undefined && isProductUnitRef(unitRef) ? [{ selection: { unitRef, variantRef } }] : [],
        ),
      })),
  ).map(({ productRef, selections }) => ({ productRef, variants: selections }));
};

type AssembledHits = Effect.Success<ReturnType<typeof assembleProducts>>;

/**
 * Catalog's roster of a released page's Products, read now and in hit order. A page without hits names an empty roster
 * without asking Catalog; a read that supplies no Catalog roster reader cannot name one.
 */
const catalogStockAnswer = (
  read: CatalogStockRosterRead | undefined,
  hits: AssembledHits,
  catalogBasis: CatalogSearchBasis,
): Effect.Effect<CatalogStockRosterAnswer> => {
  if (read === undefined) {
    return Effect.succeed({ kind: 'unavailable' });
  }
  if (hits.length === 0) {
    return Effect.succeed({ kind: 'named', products: [] });
  }
  return read(
    hits.map(({ identity }) => identity.productRef),
    catalogBasis,
  );
};

const stockRosterOf = (
  answer: CatalogStockRosterAnswer,
  options: Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'>,
  pageHits: Parameters<typeof listingStockRoster>[1],
  hits: AssembledHits,
): StorefrontStockRoster =>
  answer.kind === 'named'
    ? { products: listingStockRoster(options, pageHits, hits, answer.products), state: 'named' }
    : { state: answer.kind };

/**
 * The stock roster of a released page (#1767): Catalog's Variants and Units of each hit, read now and in hit order.
 * Search reads and keeps no stock.
 */
export const pageStockRoster = Effect.fnUntraced(function* pageStockRoster(
  read: CatalogStockRosterRead | undefined,
  options: Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'>,
  pageHits: Parameters<typeof listingStockRoster>[1],
  hits: AssembledHits,
  catalogBasis: CatalogSearchBasis,
): Effect.fn.Return<StorefrontStockRoster> {
  return stockRosterOf(yield* catalogStockAnswer(read, hits, catalogBasis), options, pageHits, hits);
});

/**
 * Whether a priced listing tells the edge to state the Price facet range: exactly when facets were asked and this
 * storefront offers the Price facet, as a price order or range alone never needs the facet.
 */
export const offersPriceFacet = (
  intent: { readonly facets?: 'include' | 'omit' | undefined },
  { facetSelections }: Pick<SearchOptions, 'facetSelections'>,
) => intent.facets === 'include' && facetSelection(facetSelections, { kind: 'PRICE' })?.enabled === true;

/** A stocked page's roster, and the Catalog roster of every selection it was named from. */
interface ListingStock {
  readonly catalog?: StockRosterProducts;
  readonly roster: StorefrontStockRoster;
}

/**
 * The stock roster of a stocked page (#1767): beside Retail pricing, the Variants of the same Catalog roster the prices
 * are of, named by the same policy, so Catalog is asked once; otherwise Catalog's roster, read now.
 */
const listingStock = Effect.fnUntraced(function* listingStock(
  read: CatalogStockRosterRead | undefined,
  options: Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'>,
  { identity, page, retailPricing }: Observation,
  hits: AssembledHits,
): Effect.fn.Return<ListingStock> {
  const answer: CatalogStockRosterAnswer =
    retailPricing === undefined
      ? yield* catalogStockAnswer(read, hits, identity.catalogBasis)
      : { kind: 'named', products: retailPricing.catalog.selections.products };
  const roster = stockRosterOf(answer, options, page.hits, hits);
  return answer.kind === 'named' ? { catalog: answer.products, roster } : { roster };
});

type PricedRoster = NonNullable<Observation['retailPricing']>['catalog']['selections']['products'];

/** The roster entry of one Product. */
const ownEntries = <Entry extends { readonly productRef: Ref }>(roster: readonly Entry[], productRef: Ref) =>
  roster.filter((entry) => catalogSearchRefKey(entry.productRef) === catalogSearchRefKey(productRef));

/** What names the Products of a facet hypothesis: the answer's own hits, rosters and policies. */
interface HypothesisContext {
  readonly hasAttributeFilters: boolean;
  readonly hits: AssembledHits;
  readonly options: Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'>;
  /** The priced Catalog roster of a priced answer. */
  readonly priced?: PricedRoster;
  readonly slots: readonly string[];
  /** The Catalog roster of a stocked answer, and the Variants whose stock the edge reads. */
  readonly stocked?: { readonly catalog: StockRosterProducts; readonly named: StorefrontStockRoster };
}

const sameVariant = (
  left: { readonly unitRef: Ref; readonly variantRef: Ref },
  right: { readonly unitRef: Ref; readonly variantRef: Ref },
) =>
  catalogSearchRefKey(left.variantRef) === catalogSearchRefKey(right.variantRef) &&
  catalogSearchRefKey(left.unitRef) === catalogSearchRefKey(right.unitRef);

/**
 * One Product of a hypothetical answer with its relevant selections, named by the same functions as the answer's own
 * (`retailPriceCohorts`, `listingStockRoster`) from its hypothetical matched members. None when it would release another
 * exact target than the answer does, or name a stocked Variant whose stock the answer does not read: the answer alone
 * cannot state it then.
 */
const hypotheticalProduct = (
  hit: CoreSearchStructuredHit,
  attribute: boolean,
  { hasAttributeFilters, hits, options, priced, slots, stocked }: HypothesisContext,
): StorefrontMetricFacetProduct | undefined => {
  const answered = hits.find(
    ({ identity }) => discoveryRefKey(identity.productRef) === discoveryRefKey(hit.document.ref),
  );
  const exactTarget = releasedExactTarget(hit, publicReasons(hit, slots), hasAttributeFilters || attribute);
  if (
    answered === undefined ||
    coreSearchStableJson(exactTarget ?? null) !== coreSearchStableJson(answered.exactTarget ?? null)
  ) {
    return undefined;
  }
  const { productRef } = answered.identity;
  const product: StorefrontMetricFacetProduct =
    priced === undefined
      ? { productRef }
      : {
          productRef,
          selections: retailPriceCohorts(options, [hit], [answered], ownEntries(priced, productRef)).flatMap(
            ({ selections }) => selections,
          ),
        };
  if (stocked === undefined) {
    return product;
  }
  const variants = listingStockRoster(options, [hit], [answered], ownEntries(stocked.catalog, productRef)).flatMap(
    ({ variants: named }) => named,
  );
  const read =
    stocked.named.state === 'named'
      ? ownEntries(stocked.named.products, productRef).flatMap(({ variants: own }) => own)
      : [];
  return variants.every((variant) => read.some((known) => sameVariant(known, variant)))
    ? { ...product, variants }
    : undefined;
};

/** One counted group as the edge counts it, or uncounted when one of its hypothetical Products cannot be named. */
const metricFacetOf = (group: FacetHypothesis, context: HypothesisContext): StorefrontMetricFacet => {
  const { key } = group;
  const listed = group.values?.map(({ value }) => ({ value }));
  const asUncounted: StorefrontMetricFacet =
    listed === undefined ? { key, state: 'uncounted' } : { key, state: 'uncounted', values: listed };
  if (group.kind === 'uncounted') {
    return asUncounted;
  }
  const values = [];
  for (const { hits: named, value } of group.values) {
    const products = named?.map((hit) => hypotheticalProduct(hit, key.kind === 'attribute', context));
    if (products?.includes(undefined) === true) {
      return asUncounted;
    }
    values.push(
      products === undefined
        ? ({ selected: true, value } as const)
        : { products: products.filter((product) => product !== undefined), value },
    );
  }
  return { key, state: 'evaluated', values };
};

/** The answer with the facet hypotheses its read named, each Product with its relevant selections. */
const withMetricFacets = <Page extends object>(
  page: Page,
  { hasAttributeFilters, metricFacets, retailPricing, slots }: Observation,
  hits: AssembledHits,
  options: Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'>,
  stock: ListingStock | undefined,
) => {
  if (metricFacets === undefined) {
    return page;
  }
  const context: HypothesisContext = {
    hasAttributeFilters,
    hits,
    options,
    ...(retailPricing === undefined ? undefined : { priced: retailPricing.catalog.selections.products }),
    slots: slots.map(({ id }) => id),
    ...(stock?.catalog === undefined ? undefined : { stocked: { catalog: stock.catalog, named: stock.roster } }),
  };
  return { ...page, metricFacets: metricFacets.map((group) => metricFacetOf(group, context)) };
};

/**
 * A released page with what Search's Retail publication released for its prices: Catalog's statement that it has too
 * many selections to price, or the priced roster with each Product's price domain, the relevant selections that it
 * shows and that order, range and bound it, and whether the Price facet is offered.
 */
const pricedListing = <Page extends object>(
  page: Page,
  { page: { hits: pageHits }, retailPricing, retailPricingDeclined }: Observation,
  hits: Effect.Success<ReturnType<typeof assembleProducts>>,
  priceFacet: boolean,
  options: Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'>,
) => {
  if (retailPricingDeclined !== undefined) {
    return { ...page, retailPricingDeclined };
  }
  if (retailPricing === undefined) {
    return page;
  }
  const priceCohorts = retailPriceCohorts(options, pageHits, hits, retailPricing.catalog.selections.products);
  return {
    ...page,
    retailPricing: { ...retailPricing, priceCohorts, ...(priceFacet ? ({ priceFacet: true } as const) : undefined) },
  };
};

/**
 * The orders a storefront may ask this question for (#1687 E5-F16, #1768 I5-F09): every allowed order the public listing
 * knows, in configured order. A price order needs the customer's own released prices, so only a priced Retail question
 * is offered one; an order without an installed owner never reaches the allowed orders of an active configuration.
 */
const offeredSorts = (
  { allowedSorts }: Pick<SearchOptions, 'allowedSorts'>,
  priced: boolean,
): readonly StorefrontSortKey[] =>
  allowedSorts.filter(
    (sort): sort is StorefrontSortKey => isStorefrontSortKey(sort) && (priced || !isStorefrontPriceSort(sort)),
  );

export const runProductListing: <E, R>(
  request: typeof StorefrontListingRequestSchema.Encoded,
  options: PagedProductOptions<E, R>,
  context: GroupQueryContext,
) => Effect.Effect<ProductListingResponse, E | GroupReaderError | BindingError, R | GroupReaderEnv> = Effect.fnUntraced(
  function* executeListing<E, R>(
    request: typeof StorefrontListingRequestSchema.Encoded,
    options: PagedProductOptions<E, R>,
    context: GroupQueryContext,
  ): Effect.fn.Return<ProductListingResponse, E | GroupReaderError | BindingError, R | GroupReaderEnv> {
    const intent = yield* decodeListing(request);
    const input = productQueryInput(intent, options, 24, options.total === true);
    const listing = Effect.fnUntraced(function* listing(runContext: typeof context) {
      const binding = yield* resolveServingDiscoveryBinding(input, runContext);
      if ('kind' in binding) {
        return yield* mapDiscoveryOutcome(intent, binding);
      }
      const result = yield* runBoundDiscoveryQuery(input, binding, runContext).pipe(
        Effect.catchTag('RestartRequired', (error) => Effect.succeed(error)),
      );
      if (!('kind' in result)) {
        return yield* mapDiscoveryOutcome(intent, result);
      }
      const observation = readVerifiedDiscoveryPage(result.verifiedPage);
      const hits = yield* assembleProducts(observation);
      const searchOptions = binding.configuration.options;
      const outcome = {
        appliedSort: intent.sort ?? searchOptions.defaultSort ?? RELEVANCE,
        kind: intent.kind,
        metricScope: searchOptions.priceAvailabilityPolicy,
        products: publicProductPage(result.page, hits),
        sorts: offeredSorts(searchOptions, observation.retailPricing !== undefined),
      };
      const response = yield* mapDiscoveryOutcome(
        intent,
        intent.facets === 'include' ? { ...outcome, facets: result.page.facets } : outcome,
      ).pipe(Effect.tapError(() => logProductSearchFailure(runContext.scope, 'ListingOutcomeUnavailable')));
      yield* ensureGroupRelease(observation);
      if (response.state !== 'results') {
        return response;
      }
      const stock =
        intent.stock === 'current'
          ? yield* listingStock(options.stockRoster, searchOptions, observation, hits)
          : undefined;
      const stocked =
        stock === undefined ? response : { ...response, products: { ...response.products, stock: stock.roster } };
      const priced = pricedListing(stocked, observation, hits, offersPriceFacet(intent, searchOptions), searchOptions);
      return withMetricFacets(priced, observation, hits, searchOptions, stock);
    });
    if (context.retail !== undefined) {
      // Neither anonymous memoization nor speculative Guest admission may run for an identified question.
      return yield* listing(context);
    }
    return yield* withStorefrontFastPath(
      intent.languageTag,
      context,
      options.requestedMarketId,
      listing,
      withDeferredAdmission(intent.languageTag, context, options.requestedMarketId, (runContext) =>
        withPublicationRestart(runContext, listing),
      ),
    );
  },
);
