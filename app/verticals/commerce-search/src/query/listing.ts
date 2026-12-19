import type {
  RETAIL_PRICING_TOO_MANY,
  RetailListingPricing,
} from '@app/commerce-search-contracts/storefront-product-search';
import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { releaseCurrent } from './release.ts';
import type { CatalogStockRosterRead, StockRosterProducts } from '../services/stock-roster.ts';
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
import { mapDiscoveryOutcome } from './outcome.ts';
import { QUERY_PARSE_OPTIONS, decodeListing } from './request.ts';
import { memberPolicy } from './variant-policy.ts';
import { discoveryMemberKey } from '../projection/document/evidence.ts';
import type { DiscoveryIntent } from './request.ts';
import type {
  StorefrontListingRequestSchema,
  StorefrontStockRoster,
} from '@app/commerce-search-contracts/domain/storefront-search';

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
        const { reasons, undisclosed } = publicReasons(hit, slots);
        // Broad code matching admits code-only siblings. A sibling with its own text can compete
        // even when a Product field won the displayed lexical path on the exact-code member.
        const competingMember =
          observation.hasAttributeFilters &&
          hit.codeMatches.some(({ member }) => hit.matchedMembers.some((key) => key !== member));
        const exactTarget =
          undisclosed || competingMember || hit.hasCompetingMemberText === true
            ? undefined
            : discoveryExactTarget(reasons);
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
  const input: DiscoveryQueryInput<E, R> = {
    group: productGroup,
    include: { matchedMembers: 50, total },
    intent,
    pageSize,
    resolveTerms: options.resolveTerms,
  };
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
    readonly identity: { readonly productRef: { readonly resourceId: string } };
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
) =>
  retailPriceCohorts(
    options,
    pageHits,
    hits,
    roster.map(({ productRef, selections }) => ({
      productRef,
      selections: selections.flatMap(({ quantityBasis: { unitRef }, selection: { packageOption, variantRef } }) =>
        packageOption === undefined && isProductUnitRef(unitRef) ? [{ selection: { unitRef, variantRef } }] : [],
      ),
    })),
  ).map(({ productRef, selections }) => ({ productRef, variants: selections }));

/**
 * The stock roster of a released page (#1767): Catalog's Variants and Units of each hit, read now and in hit order.
 * Search reads and keeps no stock. A page without hits names an empty roster without asking Catalog; a read that
 * supplies no Catalog roster reader cannot name one.
 */
export const pageStockRoster = Effect.fnUntraced(function* pageStockRoster(
  read: CatalogStockRosterRead | undefined,
  options: Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'>,
  pageHits: Parameters<typeof listingStockRoster>[1],
  hits: Effect.Success<ReturnType<typeof assembleProducts>>,
  catalogBasis: CatalogSearchBasis,
): Effect.fn.Return<StorefrontStockRoster> {
  if (read === undefined) {
    return { state: 'unavailable' };
  }
  if (hits.length === 0) {
    return { products: [], state: 'named' };
  }
  const answer = yield* read(
    hits.map(({ identity }) => identity.productRef),
    catalogBasis,
  );
  return answer.kind === 'named'
    ? { products: listingStockRoster(options, pageHits, hits, answer.products), state: 'named' }
    : { state: answer.kind };
});

/**
 * Whether a priced listing tells the edge to state the Price facet range: exactly when facets were asked and this
 * storefront offers the Price facet, as a price order or range alone never needs the facet.
 */
export const offersPriceFacet = (
  intent: { readonly facets?: 'include' | 'omit' | undefined },
  { facetSelections }: Pick<SearchOptions, 'facetSelections'>,
) => intent.facets === 'include' && facetSelection(facetSelections, { kind: 'PRICE' })?.enabled === true;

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
      const outcome = {
        appliedSort: intent.sort ?? binding.configuration.options.defaultSort ?? RELEVANCE,
        kind: intent.kind,
        products: publicProductPage(result.page, hits),
      };
      const response = yield* mapDiscoveryOutcome(
        intent,
        intent.facets === 'include' ? { ...outcome, facets: result.page.facets } : outcome,
      );
      yield* ensureGroupRelease(observation);
      if (intent.stock === 'current' && response.state === 'results') {
        // The request contract never asks stock beside Retail pricing, so this page carries no prices.
        const stock = yield* pageStockRoster(
          options.stockRoster,
          binding.configuration.options,
          observation.page.hits,
          hits,
          observation.identity.catalogBasis,
        );
        return { ...response, products: { ...response.products, stock } };
      }
      const { retailPricing, retailPricingDeclined } = observation;
      if (retailPricingDeclined !== undefined && response.state === 'results') {
        return { ...response, retailPricingDeclined };
      }
      if (retailPricing === undefined || response.state !== 'results') {
        return response;
      }
      // The relevant selections are the price domain of each Product: what it shows, and what orders, ranges and
      // bounds it.
      return {
        ...response,
        retailPricing: {
          ...retailPricing,
          priceCohorts: retailPriceCohorts(
            binding.configuration.options,
            observation.page.hits,
            hits,
            retailPricing.catalog.selections.products,
          ),
          ...(offersPriceFacet(intent, binding.configuration.options) ? ({ priceFacet: true } as const) : undefined),
        },
      };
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
