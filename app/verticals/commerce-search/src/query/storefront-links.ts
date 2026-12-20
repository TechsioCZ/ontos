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
  linkTargetOfContent,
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
import { canonicalLanguage } from './context.ts';
import { timeGuestPhase } from './guest-timing.ts';
import type { DiscoveryResponse, QueryUnavailable } from './outcome.ts';
import { unavailableCoreQuery } from './order.ts';
import { StorefrontReleaseGuard } from './release.ts';
import type { ReleaseGuard } from './release.ts';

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

const productTarget = (tenantId: string, { exactTarget, identity }: DiscoveryProductHit): Option.Option<LinkTarget> => {
  if (exactTarget === undefined) {
    return linkTargetOfProduct(tenantId, identity.productRef);
  }
  // Registry can preserve an exact Variant, but a Package Option is only a best-effort hint there.
  return exactTarget.kind === 'variant'
    ? linkTargetOfVariant(tenantId, identity.productRef, exactTarget.variantRef)
    : Option.map(linkTargetOfProduct(tenantId, identity.productRef), (target) => ({
        ...target,
        hint: exactTarget.packageDefinitionRef.resourceId,
      }));
};
const categoryTarget = (tenantId: string, hit: CommerceSearchCategoryHit): Option.Option<LinkTarget> =>
  linkTargetOfCategory(tenantId, hit.identity.categoryRef);

const linkOf = (links: Links, target: Option.Option<LinkTarget>): StorefrontSearchLink =>
  Option.match(target, {
    onNone: () => TEMPORARILY_UNAVAILABLE,
    onSome: ({ reference }) => links.get(reference) ?? TEMPORARILY_UNAVAILABLE,
  });

/** The three kinds of hit of an answered page, each as the contract types it. */
interface PageHits {
  readonly categories: readonly CommerceSearchCategoryHit[];
  readonly content: readonly CommerceSearchContentHit[];
  readonly products: readonly DiscoveryProductHit[];
}

const suggestedHits = ({ groups }: Suggestions): PageHits => ({
  categories: groups.flatMap((group) => (group.group === 'CATEGORIES' ? group.hits : [])),
  content: groups.flatMap((group) => (group.group === 'CONTENT' ? group.hits : [])),
  products: groups.flatMap((group) => (group.group === 'PRODUCTS' ? group.hits : [])),
});

const resultHits = (response: Results): PageHits => ({
  categories: 'categories' in response && response.categories.state === 'ready' ? response.categories.hits : [],
  content: 'content' in response && response.content.state === 'ready' ? response.content.hits : [],
  products: response.products.hits,
});

const pageHitsOf = (response: DiscoveryResponse): PageHits =>
  Match.value(response).pipe(
    Match.when({ state: 'suggestions' }, suggestedHits),
    Match.when({ state: 'results' }, resultHits),
    Match.orElse(() => ({ categories: [], content: [], products: [] })),
  );

const linkedGroupHit = <Hit extends CommerceSearchCategoryHit | CommerceSearchContentHit>(
  hit: Hit,
  link: StorefrontSearchLink,
) => (link.state === 'unavailable' && link.reason === 'NO_ROUTE' ? [] : [{ ...hit, link }]);

interface Linkers {
  readonly category: (hit: CommerceSearchCategoryHit) => readonly CommerceSearchCategoryHit[];
  readonly content: (hit: CommerceSearchContentHit) => readonly CommerceSearchContentHit[];
  readonly product: (hit: DiscoveryProductHit) => DiscoveryProductHit;
}

const linkersOf = (tenantId: string, language: string | undefined, links: Links): Linkers => ({
  category: (hit) => linkedGroupHit(hit, linkOf(links, categoryTarget(tenantId, hit))),
  content: (hit) => linkedGroupHit(hit, linkOf(links, linkTargetOfContent(tenantId, language, hit))),
  product: (hit) => ({ ...hit, link: linkOf(links, productTarget(tenantId, hit)) }),
});

const linkedSuggestions = (linkers: Linkers, response: Suggestions): Suggestions => ({
  ...response,
  groups: response.groups.map((group) =>
    Match.value(group).pipe(
      Match.discriminatorsExhaustive('group')({
        CATEGORIES: (categories) => ({
          ...categories,
          hits: categories.hits.flatMap(linkers.category),
        }),
        CONTENT: (content) => ({ ...content, hits: content.hits.flatMap(linkers.content) }),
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
        ? { ...response.categories, hits: response.categories.hits.flatMap(linkers.category) }
        : response.categories,
    content:
      response.content.state === 'ready'
        ? { ...response.content, hits: response.content.hits.flatMap(linkers.content) }
        : response.content,
    products: linkedProducts(linkers, response.products),
  };
};

const linkedResponse = (
  tenantId: string,
  language: string | undefined,
  links: Links,
  response: DiscoveryResponse,
): DiscoveryResponse => {
  const linkers = linkersOf(tenantId, language, links);
  return Match.value(response).pipe(
    Match.when({ state: 'suggestions' }, (suggestions) => linkedSuggestions(linkers, suggestions)),
    Match.when({ state: 'results' }, (results) => linkedResults(linkers, results)),
    Match.orElse((other) => other),
  );
};

const confirmPage = <E>(
  page: StorefrontLinkPage,
  guards: { readonly afterLookup: Effect.Effect<void, E>; readonly local: Effect.Effect<void, E> },
) =>
  Effect.fn('StorefrontLinks.confirmPage')(function* confirmed(response: DiscoveryResponse) {
    // Registry requires the canonical spelling used to select the admitted lane, not the visitor's casing.
    const language = canonicalLanguage(page.languageTag);
    const { categories, content, products } = pageHitsOf(response);
    const targets = [
      ...products.flatMap((hit) => Option.toArray(productTarget(page.tenantId, hit))),
      ...categories.flatMap((hit) => Option.toArray(categoryTarget(page.tenantId, hit))),
      ...content.flatMap((hit) => Option.toArray(linkTargetOfContent(page.tenantId, language, hit))),
    ];
    if (targets.length === 0) {
      return linkedResponse(page.tenantId, language, new Map(), response);
    }
    const service = yield* Effect.serviceOption(StorefrontAddressesLookupService);
    if (Option.isNone(service)) {
      return linkedResponse(page.tenantId, language, new Map(), response);
    }
    if (language === undefined) {
      yield* guards.local;
      return linkedResponse(page.tenantId, language, new Map(), response);
    }
    const request = {
      deadline: page.deadline,
      language,
      market: page.market,
      storefrontAppId: page.storefrontAppId,
      storefrontApplicationId: page.storefrontApplicationId,
      targets,
      tenantId: page.tenantId,
    };
    if (service.value.isLocal?.(request, yield* StorefrontLinkComposition, yield* StorefrontLinkCorrelation) === true) {
      yield* guards.local;
      return linkedResponse(page.tenantId, language, new Map(), response);
    }
    const links = yield* service.value.confirm(request).pipe(timeGuestPhase('links'));
    yield* guards.afterLookup.pipe(timeGuestPhase('recheck'));
    return linkedResponse(page.tenantId, language, links, response);
  });

/**
 * Gives each eligible hit of an answered page the public address of the application that owns it, or the typed
 * reason there is none, confirmed now with one call for the page. Search keeps and composes no address: a hit whose address
 * could not be confirmed (no service installed, a foreign Tenant, a refusal, the deadline) says so and carries no earlier link.
 * Only a confirmed absence of a route removes a Category or Content hit.
 */
export const withStorefrontLinks =
  (page: StorefrontLinkPage) =>
  <E, R>(query: Effect.Effect<DiscoveryResponse, E, R>): Effect.Effect<DiscoveryResponse, E, R> =>
    query.pipe(Effect.flatMap(confirmPage(page, { afterLookup: Effect.void, local: Effect.void })));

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
  const unavailable: ReleaseGuard = Effect.fail(unavailableCoreQuery());
  const guard = yield* Ref.make({ afterLookup: unavailable, local: unavailable });
  const response = yield* run({ ...context, servedMarket }).pipe(
    Effect.updateService(StorefrontReleaseGuard, () => (afterLookup, local) => Ref.set(guard, { afterLookup, local })),
  );
  if (relay === undefined) {
    return response;
  }
  // CURRENT coverage can admit the page without a separate Guest read. Only Shell's
  // signed registration may select a storefront for the subsequent Registry read.
  if (scope.trustedStorefrontResourceId === undefined) {
    return linkedResponse(scope.tenantId, undefined, new Map(), response);
  }
  const marketId = Option.getOrUndefined(yield* Ref.get(servedMarket));
  return yield* confirmPage(
    {
      deadline,
      languageTag,
      market: marketId === undefined ? undefined : { marketId, sellingLegalEntityId: relay.legalEntityId },
      storefrontAppId: relay.storefrontAppId,
      storefrontApplicationId: scope.trustedStorefrontResourceId,
      tenantId: scope.tenantId,
    },
    yield* Ref.get(guard),
  )(response).pipe(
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
  ): Effect.Effect<DiscoveryResponse, E | InstanceType<typeof QueryUnavailable>, R> =>
    linkedRead(context, languageTag, deadline, run);
