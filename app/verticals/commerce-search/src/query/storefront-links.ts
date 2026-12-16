import { readVerifiedGatewayCompositionRevision } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { DiscoveryProductHit } from '@app/commerce-search-contracts/domain/discovery-result';
import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import type { StorefrontSearchLink } from '@app/commerce-search-contracts/domain/storefront-link';
import { Duration, Effect, Match, Option, Ref } from 'effect';

import {
  linkTargetOfCategory,
  linkTargetOfProduct,
  linkTargetOfVariant,
  TEMPORARILY_UNAVAILABLE,
} from '../integrations/storefront-addresses/link-mapping.ts';
import type { LinkTarget } from '../integrations/storefront-addresses/link-mapping.ts';
import {
  StorefrontAddressesLookupService,
  StorefrontLinkCorrelation,
  StorefrontLinkComposition,
} from '../integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import { storefrontEdgeRelay } from '../services/guest-admission.ts';
import type { DiscoveryResponse } from './outcome.ts';

/** What the page of one read is confirmed for. The visitor's text, cursor and filters take no part in it. */
export interface StorefrontLinkPage {
  /** The whole confirmation is bounded by this; past it what has not been confirmed is "temporarily unavailable". */
  readonly deadline: Duration.Duration;
  readonly languageTag: string;
  /**
   * The Market and selling legal entity the page was verified for, both or neither. The application is asked for exactly
   * this Market, so one with several Markets does not answer "selection required" for every result.
   */
  readonly market?:
    | {
        readonly marketId: string;
        readonly sellingLegalEntityId: string;
      }
    | undefined;
  readonly storefrontAppId: string;
  readonly storefrontApplicationId: string;
  readonly tenantId: string;
}

type Links = ReadonlyMap<string, StorefrontSearchLink>;
type Suggestions = Extract<DiscoveryResponse, { readonly state: 'suggestions' }>;
type Results = Extract<DiscoveryResponse, { readonly state: 'results' }>;

/**
 * What a Product hit is asked as: the Product with the hint its match justifies, and, when the match names one Variant,
 * that exact Variant as a second ask. The two are different things (a hint may not be applied, an exact link keeps the
 * Variant or is refused) and the second never replaces the first.
 */
interface ProductAsks {
  readonly exact: Option.Option<LinkTarget>;
  readonly product: Option.Option<LinkTarget>;
}

const productAsks = (tenantId: string, hit: DiscoveryProductHit): ProductAsks => {
  const { productRef } = hit.identity;
  return {
    exact:
      hit.targetHint?.kind === 'variant'
        ? linkTargetOfVariant(tenantId, productRef, hit.targetHint.variantRef)
        : Option.none(),
    product: linkTargetOfProduct(tenantId, productRef, hit.targetHint),
  };
};
const categoryTarget = (tenantId: string, hit: CommerceSearchCategoryHit): Option.Option<LinkTarget> =>
  linkTargetOfCategory(tenantId, hit.identity.categoryRef);

const linkOf = (links: Links, target: Option.Option<LinkTarget>): StorefrontSearchLink =>
  Option.match(target, {
    onNone: () => TEMPORARILY_UNAVAILABLE,
    onSome: ({ reference }) => links.get(reference) ?? TEMPORARILY_UNAVAILABLE,
  });

/**
 * The exact Variant link when the application kept the Variant, otherwise the Product's own link (which says by its
 * hint whether the match's Variant was preselected). A refused or unanswered exact ask is never a link of its own.
 */
const productLinkOf = (links: Links, { exact, product }: ProductAsks): StorefrontSearchLink =>
  Option.flatMapNullishOr(exact, ({ reference }) => links.get(reference)).pipe(
    Option.filter(({ state }) => state === 'available'),
    Option.getOrElse(() => linkOf(links, product)),
  );

/** The three kinds of hit of an answered page, each as the contract types it. */
interface PageHits {
  readonly categories: readonly CommerceSearchCategoryHit[];
  readonly products: readonly DiscoveryProductHit[];
}

const suggestedHits = ({ groups }: Suggestions): PageHits => ({
  categories: groups.flatMap((group) => (group.group === 'CATEGORIES' ? group.hits : [])),
  products: groups.flatMap((group) => (group.group === 'PRODUCTS' ? group.hits : [])),
});

const resultHits = (response: Results): PageHits => ({
  categories: 'categories' in response && response.categories.state === 'ready' ? response.categories.hits : [],
  products: response.products.hits,
});

const pageHitsOf = (response: DiscoveryResponse): PageHits =>
  Match.value(response).pipe(
    Match.when({ state: 'suggestions' }, suggestedHits),
    Match.when({ state: 'results' }, resultHits),
    Match.orElse(() => ({ categories: [], products: [] })),
  );

/** How each hit of a page takes its link. Content is never asked: its hit does not name the page use and scope. */
interface Linkers {
  readonly category: (hit: CommerceSearchCategoryHit) => CommerceSearchCategoryHit;
  readonly content: (hit: CommerceSearchContentHit) => CommerceSearchContentHit;
  readonly product: (hit: DiscoveryProductHit) => DiscoveryProductHit;
}

// A Content address is kept per page use and Content scope, and a Content hit carries neither, so no address target can
// be formed and none is asked (#2233 R3-11): a Tenant text never stands in for a Storefront or Channel use.
const linkersOf = (tenantId: string, links: Links): Linkers => ({
  category: (hit) => ({ ...hit, link: linkOf(links, categoryTarget(tenantId, hit)) }),
  content: (hit) => ({ ...hit, link: TEMPORARILY_UNAVAILABLE }),
  product: (hit) => ({ ...hit, link: productLinkOf(links, productAsks(tenantId, hit)) }),
});

const linkedSuggestions = (linkers: Linkers, response: Suggestions): Suggestions => ({
  ...response,
  groups: response.groups.map((group) =>
    Match.value(group).pipe(
      Match.discriminatorsExhaustive('group')({
        CATEGORIES: (categories) => ({ ...categories, hits: categories.hits.map(linkers.category) }),
        CONTENT: (content) => ({ ...content, hits: content.hits.map(linkers.content) }),
        PRODUCTS: (products) => ({ ...products, hits: products.hits.map(linkers.product) }),
      }),
    ),
  ),
});

const linkedProducts = <Page extends { readonly hits: readonly DiscoveryProductHit[] }>(
  linkers: Linkers,
  page: Page,
): Page => ({ ...page, hits: page.hits.map(linkers.product) });

const linkedResults = (linkers: Linkers, response: Results): Results => {
  if (!('categories' in response)) {
    return { ...response, products: linkedProducts(linkers, response.products) };
  }
  return {
    ...response,
    categories:
      response.categories.state === 'ready'
        ? { ...response.categories, hits: response.categories.hits.map(linkers.category) }
        : response.categories,
    content:
      response.content.state === 'ready'
        ? { ...response.content, hits: response.content.hits.map(linkers.content) }
        : response.content,
    products: linkedProducts(linkers, response.products),
  };
};

const linkedResponse = (tenantId: string, links: Links, response: DiscoveryResponse): DiscoveryResponse => {
  const linkers = linkersOf(tenantId, links);
  return Match.value(response).pipe(
    Match.when({ state: 'suggestions' }, (suggestions) => linkedSuggestions(linkers, suggestions)),
    Match.when({ state: 'results' }, (results) => linkedResults(linkers, results)),
    Match.orElse((other) => other),
  );
};

const confirmPage = (page: StorefrontLinkPage) =>
  Effect.fn('StorefrontLinks.confirmPage')(function* confirmed(response: DiscoveryResponse) {
    const { categories, products } = pageHitsOf(response);
    const targets = [
      ...products.flatMap((hit) => {
        const { exact, product } = productAsks(page.tenantId, hit);
        // an exact ask of a Product that is not asked at all is never sent: it has nothing to be a Variant of
        return Option.isSome(product) ? [product.value, ...Option.toArray(exact)] : [];
      }),
      ...categories.flatMap((hit) => Option.toArray(categoryTarget(page.tenantId, hit))),
    ];
    if (targets.length === 0) {
      return linkedResponse(page.tenantId, new Map(), response);
    }
    const service = yield* Effect.serviceOption(StorefrontAddressesLookupService);
    const links = Option.isNone(service)
      ? new Map<string, StorefrontSearchLink>()
      : yield* service.value.confirm({
          deadline: page.deadline,
          language: page.languageTag,
          market: page.market,
          storefrontAppId: page.storefrontAppId,
          storefrontApplicationId: page.storefrontApplicationId,
          targets,
          tenantId: page.tenantId,
        });
    return linkedResponse(page.tenantId, links, response);
  });

/**
 * Gives each Product and Category hit of an answered page the public address of the application that owns it, or the typed
 * reason there is none, confirmed now with one call for the page. Search keeps and composes no address: a hit whose address
 * could not be confirmed (no service installed, a foreign Tenant, a refusal, the deadline) says so and carries no earlier link.
 * Nothing here decides which hits are served: the page is already the verified one.
 */
export const withStorefrontLinks =
  (page: StorefrontLinkPage) =>
  <E, R>(query: Effect.Effect<DiscoveryResponse, E, R>): Effect.Effect<DiscoveryResponse, E, R> =>
    query.pipe(Effect.flatMap(confirmPage(page)));

/** How long the confirmation of a page may take; past it the page is served with every link "temporarily unavailable". */
export const LINK_DEADLINES = {
  fullSearch: Duration.millis(250),
  listing: Duration.millis(250),
  suggestions: Duration.millis(120),
} as const;

type ServedMarket = Ref.Ref<Option.Option<string>>;

const linkedRead = Effect.fn('StorefrontLinks.withRelayedStorefrontLinks')(function* linkedRead<
  Context extends { readonly scope: OperationalScope },
  E,
  R,
>(
  context: Context,
  languageTag: string,
  deadline: Duration.Duration,
  run: (served: Context & { readonly servedMarket: ServedMarket }) => Effect.Effect<DiscoveryResponse, E, R>,
) {
  const { scope } = context;
  const relay = storefrontEdgeRelay(scope);
  const servedMarket = yield* Ref.make(Option.none<string>());
  const response = yield* run({ ...context, servedMarket });
  if (relay === undefined) {
    return response;
  }
  // CURRENT coverage can admit the page without a separate Guest read. Only Shell's
  // signed registration may select a storefront for the subsequent Registry read.
  if (scope.trustedStorefrontResourceId === undefined) {
    return linkedResponse(scope.tenantId, new Map(), response);
  }
  const marketId = Option.getOrUndefined(yield* Ref.get(servedMarket));
  return yield* withStorefrontLinks({
    deadline,
    languageTag,
    market: marketId === undefined ? undefined : { marketId, sellingLegalEntityId: relay.legalEntityId },
    storefrontAppId: relay.storefrontAppId,
    storefrontApplicationId: scope.trustedStorefrontResourceId,
    tenantId: scope.tenantId,
  })(Effect.succeed(response)).pipe(
    Effect.updateService(StorefrontLinkComposition, () =>
      Option.fromNullishOr(readVerifiedGatewayCompositionRevision(scope)),
    ),
    Effect.updateService(StorefrontLinkCorrelation, () => Option.fromNullishOr(scope.correlationId)),
  );
});

/**
 * The confirmation of the page of the storefront the edge relays, in the visitor's language and for the Market the page
 * was served from. A caller without a relayed storefront is refused by the admission and reaches no hit, so it has nothing
 * to confirm either. `run` is the verified page's own query: it is given the means to say which Market it was served
 * from, and the links are then asked for that Market and the seller the edge relayed.
 */
export const withRelayedStorefrontLinks =
  <Context extends { readonly scope: OperationalScope }>(
    context: Context,
    languageTag: string,
    deadline: Duration.Duration,
  ) =>
  <E, R>(
    run: (served: Context & { readonly servedMarket: ServedMarket }) => Effect.Effect<DiscoveryResponse, E, R>,
  ): Effect.Effect<DiscoveryResponse, E, R> =>
    linkedRead(context, languageTag, deadline, run);
