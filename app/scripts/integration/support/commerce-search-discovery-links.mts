import { randomUUID } from 'node:crypto';

import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import type { ActionProposalAccepted } from '@app/core-runtime/http/action-proposal';
import { DateTime, Effect, Predicate, Redacted, Schedule, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchResponseSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import type {
  StorefrontSearchExactTarget,
  StorefrontSearchLink,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontRouteTarget } from '../../../packages/storefront-url-contracts/src/target.ts';
import {
  executeChangeStorefrontAddressWithAuthorization,
  executeChangeStorefrontLanguageWithAuthorization,
  executeClaimStorefrontHostWithAuthorization,
  executeManageStorefrontReaderWithAuthorization,
  executeReviseStorefrontApplicationWithAuthorization,
} from '../../../verticals/storefront-registry/src/api/storefront-registry-client.ts';
import { ChangeStorefrontAddressPayloadSchema } from '../../../verticals/storefront-registry/shared/actions/change-storefront-address.ts';
import { ChangeStorefrontLanguagePayloadSchema } from '../../../verticals/storefront-registry/shared/actions/change-storefront-language.ts';
import { ClaimStorefrontHostPayloadSchema } from '../../../verticals/storefront-registry/shared/actions/claim-storefront-host.ts';
import { ManageStorefrontReaderPayloadSchema } from '../../../verticals/storefront-registry/shared/actions/manage-storefront-reader.ts';
import { ReviseStorefrontApplicationPayloadSchema } from '../../../verticals/storefront-registry/shared/actions/revise-storefront-application.ts';
import {
  seedDiscoveryCatalog,
  seedDiscoveryCategories,
  seedDiscoveryDeniedProduct,
  seedDiscoveryLimitProducts,
  seedDiscoveryMaximumProducts,
  seedDiscoveryPrivateDefinition,
  seedDiscoveryRankingProducts,
} from './commerce-search-discovery-catalog.mts';
import { LocalizedArticleResponseSchema } from '../../../packages/commerce-storefront-api-contracts/src/host-bindings.ts';
import { StorefrontForbiddenProblemSchema } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { seedDiscoveryContent, seedDiscoveryScopedPages } from './commerce-search-discovery-content.mts';
import { isDiscoveryContentDetail } from './commerce-search-discovery-content-detail.mts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import { mintDiscoveryGuestClient } from './commerce-search-discovery-guest.mts';
import {
  initializePopulation,
  publishSlice,
  registerStorefront,
  startDiscoveryHost,
} from './commerce-search-discovery-host.spec.mts';
import type { Host } from './commerce-search-discovery-host.spec.mts';
import { seedDiscoveryPolicy, seedDiscoverySecondPolicy } from './commerce-search-discovery-policy.mts';

const REGISTRY = 'storefront-registry';
const EDGE = 'commerce-storefront-api';
const HOST = 'links.example.com';
const WEST = 'west.example.com';
const LANGUAGE = 'cs-CZ' as const;
const ORIGIN = `https://${HOST}`;
const REASON = 'D26 F5 Storefront link proof';
const PRODUCT_PATH = '/produkt/horni-hrnek';
const MOVED_PRODUCT_PATH = '/produkt/horni-hrnek-novy';
const CATEGORY_PATH = '/kategorie/porcelanove-hrnky';
const MOVED_CATEGORY_PATH = '/kategorie/kuchynske-hrnky';
const { 1: FACTS } = discoveryExpectedFacts['guest-czech-mug'];

const fail = (message: string) => Effect.fail(new Error(`Discovery links: ${message}`));

type RegistryInvocation = readonly [
  credential: string,
  requestCorrelation: string,
  options: {
    readonly baseUrl: string;
    readonly compositionRevision: string;
    readonly idempotencyKey: string;
  },
];

interface RevisionReceipt {
  readonly changed: boolean;
  readonly revision: number;
}

const expectRevision = (receipt: RevisionReceipt, revision: number, message: string) =>
  receipt.changed && receipt.revision === revision ? Effect.void : fail(message);

const callRegistry = <A extends object, E, R>(
  host: Host,
  run: (authorization: RegistryInvocation) => Effect.Effect<A | ActionProposalAccepted, E, R>,
): Effect.Effect<A, E | Error, R> =>
  Effect.gen(function* call() {
    const bearer = yield* host.signBuyer(REGISTRY, false);
    const result = yield* run([
      Redacted.value(bearer),
      randomUUID(),
      {
        baseUrl: host.ownerBaseUrl(REGISTRY),
        compositionRevision: host.compositionRevision,
        idempotencyKey: randomUUID(),
      },
    ]);
    if (Schema.is(ActionProposalAcceptedSchema)(result)) {
      return yield* fail('a Registry command was parked as a proposal awaiting approval');
    }
    return result;
  });

const describeLink = (link: StorefrontSearchLink) =>
  link.state === 'available' ? `available ${link.url}` : `${link.state} ${link.reason}`;

const describeExactTarget = (target: StorefrontSearchExactTarget | undefined) => {
  if (target === undefined) {
    return 'none';
  }
  if (target.kind === 'variant') {
    return `variant ${target.variantId}`;
  }
  return `package ${target.packageId} of variant ${target.variantId}`;
};

const expectLink = (label: string, link: StorefrontSearchLink, url: string) =>
  link.state === 'available' && link.url === url ? Effect.void : fail(`${label} was ${describeLink(link)}`);

const seedLinkTargets = Effect.fn('Discovery.seedLinkTargets')(function* seedLinkTargets(host: Host) {
  const { compositionRevision, legalEntityId, ownerBaseUrl, signBuyer, tenantId } = host;
  const addressReader = host.searchAddressReader;
  if (addressReader === undefined) {
    return yield* fail('missing Search address reader credential');
  }
  const access = { compositionRevision, ownerBaseUrl, signBuyer, tenantId };
  const { storefrontAppId, storefrontRegistrationId } = yield* registerStorefront(host, randomUUID());
  const population = yield* initializePopulation(host);
  const { catalog } = yield* seedDiscoveryCatalog(access);
  const { deniedProductId } = yield* seedDiscoveryDeniedProduct(access);
  const definitionRef = yield* seedDiscoveryPrivateDefinition(access);
  const { limitProductIds } = yield* seedDiscoveryLimitProducts(access, definitionRef, population.generation);
  const { rankingProductIds } = yield* seedDiscoveryRankingProducts(access);
  const { maximumProductIds } = yield* seedDiscoveryMaximumProducts(access);
  const categories = yield* seedDiscoveryCategories(access, catalog);
  const content = yield* seedDiscoveryContent(access);
  const regional = yield* seedDiscoveryScopedPages(access, storefrontAppId);
  const { marketId } = yield* seedDiscoveryPolicy({
    ...access,
    deniedProductId,
    hiddenProductId: catalog.hidden,
    legalEntityId,
    limitProductIds,
    maximumProductIds,
    permittedProductId: catalog.permitted,
    rankingProductIds,
    retailProfileId: host.retail.profileId,
    storefrontAppId,
    storefrontRegistrationId,
    tenantId,
  });
  return {
    addressReader,
    catalog,
    categories,
    content,
    limitProductIds,
    marketId,
    regional,
    storefrontAppId,
    storefrontRegistrationId,
    tenantId,
  };
});
type LinkTargets = Effect.Success<ReturnType<typeof seedLinkTargets>>;

/** Claims one Current host, enables the language serving Categories and Tenant and scoped Content, and sets the Variant parameter. */
const openRegistryRoute = Effect.fnUntraced(function* openRegistryRoute(
  host: Host,
  seeded: Pick<LinkTargets, 'storefrontAppId' | 'storefrontRegistrationId' | 'tenantId'>,
  hostname: string,
) {
  const { storefrontAppId, storefrontRegistrationId, tenantId } = seeded;
  const application = {
    storefrontAppId,
    storefrontApplicationId: storefrontRegistrationId,
    tenantId,
  };
  const storefrontApplicationRef = {
    moduleId: 'commerce.storefront-registry',
    resourceId: storefrontRegistrationId,
    resourceType: 'commerce.storefront-registry.storefront-application',
    tenantId,
  } as const;
  const claim = yield* Schema.decodeEffect(ClaimStorefrontHostPayloadSchema)({
    host: hostname,
    reason: REASON,
    storefrontAppId,
    storefrontApplicationId: storefrontRegistrationId,
  });
  const claimed = yield* callRegistry(host, (authorization) =>
    executeClaimStorefrontHostWithAuthorization(claim, ...authorization),
  );
  if (!claimed.changed || claimed.host !== hostname || claimed.revision !== 1) {
    return yield* fail('the Current host was not claimed');
  }
  const route = {
    catalogLocale: LANGUAGE,
    enabled: false,
    language: LANGUAGE,
    namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
    preferredHost: hostname,
    servesProductCategories: true,
    servesScopedContent: true,
    servesTenantContent: true,
  };
  const create = yield* Schema.decodeEffect(ChangeStorefrontLanguagePayloadSchema)({
    defaultLanguage: LANGUAGE,
    expectedRevision: 1,
    language: LANGUAGE,
    languages: [route],
    operation: 'CREATE',
    reason: REASON,
    storefrontApplicationRef,
  });
  const created = yield* callRegistry(host, (authorization) =>
    executeChangeStorefrontLanguageWithAuthorization(create, ...authorization),
  );
  yield* expectRevision(created, 2, 'the language route was not created');
  const enabledRoute = { ...route, enabled: true };
  const enable = yield* Schema.decodeEffect(ChangeStorefrontLanguagePayloadSchema)({
    defaultLanguage: LANGUAGE,
    expectedRevision: 2,
    language: LANGUAGE,
    languages: [enabledRoute],
    operation: 'ENABLE',
    reason: REASON,
    storefrontApplicationRef,
  });
  const enabled = yield* callRegistry(host, (authorization) =>
    executeChangeStorefrontLanguageWithAuthorization(enable, ...authorization),
  );
  yield* expectRevision(enabled, 3, 'the language route was not enabled');
  const effectiveFrom = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { seconds: 1 }));
  const revise = yield* Schema.decodeEffect(ReviseStorefrontApplicationPayloadSchema)({
    allowedChannels: ['B2C'],
    allowedOrigins: [],
    effectiveInterval: { effectiveFrom },
    expectedRevision: 3,
    lifecycle: 'ACTIVE',
    reason: REASON,
    routing: {
      defaultLanguage: LANGUAGE,
      indexable: true,
      languages: [enabledRoute],
      siteScopes: [{ host: hostname, pathPrefix: '/' }],
      variantParameter: 'varianta',
    },
    storefrontApplicationRef,
  });
  const revised = yield* callRegistry(host, (authorization) =>
    executeReviseStorefrontApplicationWithAuthorization(revise, ...authorization),
  );
  yield* expectRevision(revised, 4, 'the routing configuration was not revised');
  return application;
});
type RegistryApplication = Effect.Success<ReturnType<typeof openRegistryRoute>>;

const resourceRefs = (seeded: LinkTargets) => ({
  categoryRef: {
    moduleId: 'commerce.catalog',
    resourceId: seeded.categories.permittedCategory,
    resourceType: 'commerce.catalog.product-category',
    tenantId: seeded.tenantId,
  } as const,
  contentRef: {
    moduleId: 'commerce.content',
    resourceId: seeded.content.page.contentId,
    resourceType: 'commerce.content.content',
    tenantId: seeded.tenantId,
  } as const,
  productRef: {
    moduleId: 'commerce.catalog',
    resourceId: seeded.catalog.permitted,
    resourceType: 'commerce.catalog.product',
    tenantId: seeded.tenantId,
  } as const,
});
interface LinkTargetsOf extends ReturnType<typeof resourceRefs> {
  readonly application: RegistryApplication;
}

const changeCanonicalAddress = (
  host: Host,
  application: RegistryApplication,
  expectedRevision: number,
  path: string,
  target: StorefrontRouteTarget,
  hostname: string = HOST,
) =>
  Effect.gen(function* changeCanonical() {
    const payload = yield* Schema.decodeEffect(ChangeStorefrontAddressPayloadSchema)({
      application,
      disposition: 'CANONICAL',
      expectedRevision,
      host: hostname,
      language: LANGUAGE,
      path,
      reason: REASON,
      target,
    });
    return yield* callRegistry(host, (authorization) =>
      executeChangeStorefrontAddressWithAuthorization(payload, ...authorization),
    );
  });

const assignCanonicalAddresses = Effect.fnUntraced(function* assignCanonicalAddresses(
  host: Host,
  seeded: LinkTargets,
  targets: LinkTargetsOf,
) {
  const { application } = targets;
  const product = yield* changeCanonicalAddress(host, application, 0, PRODUCT_PATH, {
    kind: 'PRODUCT',
    productRef: targets.productRef,
  });
  const category = yield* changeCanonicalAddress(host, application, 1, CATEGORY_PATH, {
    categoryRef: targets.categoryRef,
    kind: 'PRODUCT_CATEGORY',
  });
  const content = yield* changeCanonicalAddress(host, application, 2, `/clanky/${seeded.content.page.useKey}`, {
    contentRef: targets.contentRef,
    kind: 'CONTENT',
    pageUse: { useKey: seeded.content.page.useKey },
    scope: { kind: 'TENANT' },
  });
  yield* expectRevision(product, 1, 'the Product address was not assigned');
  yield* expectRevision(category, 2, 'the Category address was not assigned');
  yield* expectRevision(content, 3, 'the Content address was not assigned');
});

const grantSearchReader = Effect.fnUntraced(function* grantSearchReader(
  host: Host,
  seeded: LinkTargets,
  targets: LinkTargetsOf,
) {
  const grant = yield* Schema.decodeEffect(ManageStorefrontReaderPayloadSchema)({
    application: targets.application,
    expectedRevision: 0,
    operation: 'GRANT',
    purpose: 'SEARCH',
    readerPrincipalId: seeded.addressReader.principalId,
    reason: REASON,
  });
  const granted = yield* callRegistry(host, (authorization) =>
    executeManageStorefrontReaderWithAuthorization(grant, ...authorization),
  );
  yield* expectRevision(granted, 1, 'the Search address reader was not granted');
});

type LinkGuest = Effect.Success<ReturnType<typeof mintDiscoveryGuestClient>>;

const askStorefront = (guest: LinkGuest, path: string, payload: Schema.JsonObject) =>
  HttpBody.json(payload).pipe(
    Effect.flatMap((body) =>
      HttpClient.post(`${guest.d24BaseUrl}${path}`, {
        body,
        headers: {
          authorization: `Bearer ${Redacted.value(guest.bearer)}`,
          'content-type': 'application/json',
          'ontos-channel': 'B2C',
          'x-correlation-id': randomUUID(),
        },
      }),
    ),
    Effect.mapError(() => new Error('Discovery links: transport failure')),
  );

const isConfirmed = ({ link }: { readonly link: StorefrontSearchLink }) =>
  link.state === 'available' || link.reason !== 'TEMPORARILY_UNAVAILABLE';

/**
 * Search gives the Registry a fraction of a second, then serves the page and says its links are "temporarily
 * unavailable", which a busy runner can cause on any page. Ask again only while the answer says so: a wrong address or
 * an absent route is an answer and is judged as it stands.
 */
const untilLinksConfirmed = <A, E, R>(read: Effect.Effect<A, E, R>, linksConfirmed: (answer: A) => boolean) =>
  read.pipe(
    Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: linksConfirmed }),
    Effect.timeoutOrElse({
      duration: '30 seconds',
      orElse: () => fail('the Registry confirmed no address: links stayed TEMPORARILY_UNAVAILABLE'),
    }),
  );

interface ExcludedLinks {
  readonly urls: readonly string[];
  readonly withdrawnId?: string;
}

export const readFullSearch = (guest: LinkGuest, query: string, excluded?: ExcludedLinks) =>
  Effect.gen(function* readFullSearchAnswer() {
    const answer = yield* askStorefront(guest, '/storefront/v1/searches', { locale: LANGUAGE, query });
    if (answer.status !== 200) {
      return yield* fail(`full search ${query} answered HTTP ${answer.status}`);
    }
    const decoded = yield* answer.text.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontSearchResponseSchema), {
          onExcessProperty: 'error',
        }),
      ),
      Effect.mapError(() => new Error('Discovery links: invalid full search answer')),
    );
    if (decoded.state !== 'results') {
      return yield* fail(`full search ${query} answered ${decoded.state}`);
    }
    // Check each response before a temporary sibling can cause the whole page to be retried.
    if (excluded !== undefined) {
      const { categories, content, products } = decoded;
      if (excluded.withdrawnId !== undefined) {
        yield* Effect.logInfo('East Search after withdrawal', content);
      }
      const stale = ({ link }: { readonly link: StorefrontSearchLink }) =>
        link.state === 'available' && excluded.urls.includes(link.url);
      if (
        products.items.some(stale) ||
        (categories.state === 'ready' && categories.items.some(stale)) ||
        (content.state === 'ready' && content.items.some((hit) => stale(hit) || hit.contentId === excluded.withdrawnId))
      ) {
        return yield* fail('stale link or withdrawn article in Search');
      }
    }
    return decoded;
  }).pipe((read) =>
    untilLinksConfirmed(
      read,
      ({ categories, content, products }) =>
        products.items.every(isConfirmed) &&
        (categories.state !== 'ready' || categories.items.every(isConfirmed)) &&
        (content.state !== 'ready' || content.items.every(isConfirmed)),
    ),
  );

const readListing = (guest: LinkGuest, query: string) =>
  Effect.gen(function* readListingAnswer() {
    const answer = yield* askStorefront(guest, '/storefront/v1/product-searches', { locale: LANGUAGE, query });
    if (answer.status !== 200) {
      return yield* fail(`listing ${query} answered HTTP ${answer.status}`);
    }
    const decoded = yield* answer.text.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontProductSearchResponseSchema), {
          onExcessProperty: 'error',
        }),
      ),
      Effect.mapError(() => new Error('Discovery links: invalid listing answer')),
    );
    if (decoded.state !== 'results') {
      return yield* fail(`listing ${query} answered ${decoded.state}`);
    }
    return decoded;
  }).pipe((read) => untilLinksConfirmed(read, ({ items }) => items.every(isConfirmed)));

interface LinkProof {
  readonly fullSearch: (query: string) => ReturnType<typeof readFullSearch>;
  readonly listing: (query: string) => ReturnType<typeof readListing>;
  readonly seeded: LinkTargets;
}

const assertFullSearchLinks = (
  proof: LinkProof,
  stage: 'initial' | 'moved',
  productPath: string,
  categoryPath: string,
): Effect.Effect<void, Error, HttpClient.HttpClient> =>
  Effect.gen(function* checkFullSearch() {
    const productAndContent = yield* proof.fullSearch(FACTS.title.query);
    const product = productAndContent.products.items.find((item) => item.productId === proof.seeded.catalog.permitted);
    if (product === undefined) {
      return yield* fail(`${stage}: Product hit missing`);
    }
    yield* expectLink(`${stage} Product link`, product.link, `${ORIGIN}${productPath}`);
    if (productAndContent.content.state !== 'ready') {
      return yield* fail(`${stage}: Content group was ${productAndContent.content.state}`);
    }
    const guide = productAndContent.content.items.find(
      (item) =>
        item.contentId === proof.seeded.content.page.contentId && item.useKey === proof.seeded.content.page.useKey,
    );
    if (guide === undefined) {
      return yield* fail(`${stage}: Content hit missing`);
    }
    yield* expectLink(`${stage} Content link`, guide.link, `${ORIGIN}/clanky/${proof.seeded.content.page.useKey}`);
    const categoryAnswer = yield* proof.fullSearch('Porcelánové');
    if (categoryAnswer.categories.state !== 'ready') {
      return yield* fail(`${stage}: Category group was ${categoryAnswer.categories.state}`);
    }
    const category = categoryAnswer.categories.items.find(
      (item) => item.categoryId === proof.seeded.categories.permittedCategory,
    );
    if (category === undefined) {
      return yield* fail(`${stage}: Category hit missing`);
    }
    yield* expectLink(`${stage} Category link`, category.link, `${ORIGIN}${categoryPath}`);
    return yield* Effect.void;
  });

const assertExactVariantLink = (
  proof: LinkProof,
  stage: 'initial' | 'moved',
  productPath: string,
): Effect.Effect<void, Error, HttpClient.HttpClient> =>
  Effect.gen(function* checkExactVariant() {
    const exact = yield* proof.listing(FACTS.intent.permittedSku);
    const exactProduct = exact.items.find((item) => item.productId === proof.seeded.catalog.permitted);
    if (
      exactProduct?.exactTarget?.kind !== 'variant' ||
      exactProduct.exactTarget.variantId !== proof.seeded.catalog.permittedVariant
    ) {
      return yield* fail(`${stage}: exact Variant target was ${describeExactTarget(exactProduct?.exactTarget)}`);
    }
    yield* expectLink(
      `${stage} exact Variant link`,
      exactProduct.link,
      `${ORIGIN}${productPath}?varianta=${proof.seeded.catalog.permittedVariant}`,
    );
    return yield* Effect.void;
  });

const assertLinks = (proof: LinkProof, stage: 'initial' | 'moved', productPath: string, categoryPath: string) =>
  assertFullSearchLinks(proof, stage, productPath, categoryPath).pipe(
    Effect.andThen(assertExactVariantLink(proof, stage, productPath)),
  );

const moveCanonicals = Effect.fnUntraced(function* moveCanonicals(host: Host, targets: LinkTargetsOf) {
  const { application } = targets;
  // One command appends one revision; a canonical move writes the new canonical and marks the old path PERMANENT at it.
  const movedProduct = yield* changeCanonicalAddress(host, application, 3, MOVED_PRODUCT_PATH, {
    kind: 'PRODUCT',
    productRef: targets.productRef,
  });
  yield* expectRevision(movedProduct, 4, 'the Product canonical move was not recorded');
  const movedCategory = yield* changeCanonicalAddress(host, application, 4, MOVED_CATEGORY_PATH, {
    categoryRef: targets.categoryRef,
    kind: 'PRODUCT_CATEGORY',
  });
  yield* expectRevision(movedCategory, 5, 'the Category address move was not recorded');
});

const assertOldAddressesNotServed = (proof: LinkProof): Effect.Effect<void, Error, HttpClient.HttpClient> =>
  Effect.gen(function* checkOldAddresses() {
    const oldProduct = yield* proof.fullSearch(FACTS.title.query);
    if (
      oldProduct.products.items.some(
        (item) => item.link.state === 'available' && item.link.url === `${ORIGIN}${PRODUCT_PATH}`,
      )
    ) {
      return yield* fail('the moved Product still linked its old address');
    }
    const oldCategory = yield* proof.fullSearch('Porcelánové');
    if (
      oldCategory.categories.state === 'ready' &&
      oldCategory.categories.items.some(
        (item) => item.link.state === 'available' && item.link.url === `${ORIGIN}${CATEGORY_PATH}`,
      )
    ) {
      return yield* fail('the moved Category still linked its old address');
    }
    return yield* Effect.void;
  });

type RegionalPages = LinkTargets['regional'];
const assignRegional = Effect.fnUntraced(function* assignRegional(
  host: Host,
  targets: LinkTargetsOf,
  pages: RegionalPages,
  hostname: string,
  revision: number,
) {
  for (const [index, { page, path, scope }] of pages.entries()) {
    const changed = yield* changeCanonicalAddress(
      host,
      targets.application,
      revision + index,
      path,
      {
        contentRef: { ...targets.contentRef, resourceId: page.contentId },
        kind: 'CONTENT',
        pageUse: { useKey: page.useKey },
        scope,
      },
      hostname,
    );
    yield* expectRevision(changed, revision + index + 1, 'regional address was not assigned');
  }
});

const prepareWest = Effect.fnUntraced(function* prepareWest(host: Host, seeded: LinkTargets) {
  const storefront = yield* host.extraStorefront;
  const registration = yield* registerStorefront({ ...host, storefront }, randomUUID());
  const { compositionRevision, legalEntityId, ownerBaseUrl, signBuyer, tenantId } = host;
  const [first, second] = seeded.limitProductIds;
  if (first === undefined || second === undefined) {
    return yield* fail('missing West products');
  }
  const { marketId } = yield* seedDiscoverySecondPolicy({
    ...registration,
    compositionRevision,
    legalEntityId,
    ownerBaseUrl,
    productIds: [first, second],
    signBuyer,
    tenantId,
  });
  const application = yield* openRegistryRoute(host, { ...registration, tenantId }, WEST);
  const targets = { application, ...resourceRefs(seeded) };
  yield* grantSearchReader(host, seeded, targets);
  yield* assignRegional(
    host,
    targets,
    seeded.regional.filter(({ scope }) => scope.kind !== 'STOREFRONT'),
    WEST,
    0,
  );
  yield* publishSlice(host, 'ENROLL', {
    languageTag: LANGUAGE,
    marketId,
    storefrontAppId: registration.storefrontAppId,
  });
  return yield* mintDiscoveryGuestClient({
    d24BaseUrl: ownerBaseUrl(EDGE),
    shellBaseUrl: host.environment.ONTOS_SHELL_GATEWAY_BASE_URL,
    storefront,
  });
});

const requestRegional = (guest: LinkGuest, link: string, channel: 'B2C' | 'B2B') => {
  const url = new URL(link);
  // Only the fixture edge receives the bearer. The public host is a routing selector, never the destination.
  return HttpClient.get(
    `${guest.d24BaseUrl}/storefront/v1/contents/${encodeURIComponent(url.pathname)}?host=${encodeURIComponent(url.host)}`,
    {
      headers: {
        authorization: `Bearer ${Redacted.value(guest.bearer)}`,
        'ontos-channel': channel,
        'x-correlation-id': randomUUID(),
      },
    },
  ).pipe(Effect.withTracerEnabled(false));
};

const expectForbidden = Effect.fnUntraced(function* expectForbidden(
  guest: LinkGuest,
  link: string,
  channel: 'B2C' | 'B2B',
) {
  const answer = yield* requestRegional(guest, link, channel);
  const problem = yield* answer.text.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontForbiddenProblemSchema), {
        onExcessProperty: 'error',
      }),
    ),
  );
  const expected = channel === 'B2C' ? 'STOREFRONT_NOT_CURRENT' : 'STOREFRONT_CHANNEL_FORBIDDEN';
  if (answer.status !== 403 || problem.code !== expected) {
    return yield* fail(`expected regional article refusal ${expected}`);
  }
  return yield* Effect.void;
});

const readRegional = Effect.fnUntraced(function* readRegional(guest: LinkGuest, link: string) {
  const answer = yield* requestRegional(guest, link, 'B2C');
  if (answer.status !== 200) {
    return yield* fail(`regional article returned HTTP ${answer.status}`);
  }
  const { page: resolved } = yield* answer.text.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.fromJsonString(LocalizedArticleResponseSchema), {
        onExcessProperty: 'error',
      }),
    ),
  );
  return resolved;
});

const followRegional = Effect.fnUntraced(function* followRegional(
  guest: LinkGuest,
  link: string,
  { page, scope, title }: RegionalPages[number],
  canonicalUrl = link,
) {
  const resolved = yield* readRegional(guest, link);
  if (
    !Predicate.isTagged(resolved, 'FOUND') ||
    resolved.canonicalUrl !== canonicalUrl ||
    resolved.disposition !== (canonicalUrl === link ? 'CANONICAL' : 'PERMANENT') ||
    resolved.target.contentScope !== scope.kind ||
    resolved.language !== LANGUAGE ||
    !isDiscoveryContentDetail(resolved.content, page, 'ARTICLE', title)
  ) {
    return yield* fail(`wrong Current article for ${scope.kind}`);
  }
  return yield* Effect.void;
});

const checkRegional = Effect.fnUntraced(function* checkRegional(
  guest: LinkGuest,
  expected: RegionalPages,
  hostname: string,
  excluded?: ExcludedLinks,
) {
  const { content } = yield* readFullSearch(guest, 'Keramika region', excluded);
  if (content.state !== 'ready' || content.items.length !== expected.length) {
    return yield* fail('unexpected regional Content coverage');
  }
  const hits = new Map<string, (typeof content.items)[number]>(
    content.items.map((item) => [item.contentId, item] as const),
  );
  const links = new Map<string, string>();
  for (const entry of expected) {
    const { page, path, scope, title } = entry;
    const hit = hits.get(page.contentId);
    if (
      hit?.link.state !== 'available' ||
      hit.name !== title ||
      hit.language !== LANGUAGE ||
      hit.useKey !== page.useKey ||
      hit.link.url !== `https://${hostname}${path}`
    ) {
      return yield* fail(`wrong regional hit for ${scope.kind}`);
    }
    const { url } = hit.link;
    yield* followRegional(guest, url, entry);
    links.set(scope.kind, url);
  }
  return links;
});

/** The exact Guest slice that served East, so a rebuild cannot explain the disappearance of a hit. */
const eastContentUnit = Effect.fnUntraced(function* eastContentUnit(host: Host, seeded: LinkTargets) {
  const [unit, extra] = yield* host.admin<{ readonly id: string; readonly position: number }>`
    select u.unit_id as id, u.covered_position::integer as position
    from commerce_search.discovery_slices s
    join commerce_search.discovery_group_units u on u.tenant_id = s.tenant_id and u.unit_id = s.content_unit_id
    where s.tenant_id = ${host.tenantId} and s.selling_legal_entity_id = ${host.legalEntityId}
      and s.storefront_app_id = ${seeded.storefrontAppId} and s.market_id = ${seeded.marketId}
      and s.language_tag = ${LANGUAGE} and s.channel = 'B2C' and s.subject_class = 'GUEST'
      and u.storefront_application_id = ${seeded.storefrontRegistrationId} and s.state = 'ACTIVE' and u.state = 'SERVING'
  `;
  if (unit === undefined || extra !== undefined || !Number.isSafeInteger(unit.position)) {
    return yield* fail('expected one serving East Content unit');
  }
  return unit;
});

/**
 * F5 (#1695): the real Search runtime asks the real Storefront Registry for the Current public address of every hit
 * class. A Product, Category and subjectless Tenant Content hit each carry the Registry's address; an exact Variant
 * keeps the single Product canonical with its owner-configured selection parameter; a Product canonical move, a
 * Category address move and article moves stop advertising the old URLs. Live article aliases still resolve.
 */
const verifyDiscoveryLinks = Effect.fn('Discovery.links')(function* verifyLinks(host: Host) {
  const seeded = yield* seedLinkTargets(host);
  const application = yield* openRegistryRoute(host, seeded, HOST);
  const targets = { application, ...resourceRefs(seeded) };
  yield* assignCanonicalAddresses(host, seeded, targets);
  yield* grantSearchReader(host, seeded, targets);
  // Published after every Registry application write: the slice's basis key carries the application revision,
  // and a slice sealed under an older revision is stale to Search.
  const west = yield* prepareWest(host, seeded);
  yield* publishSlice(host, 'ENROLL', {
    languageTag: LANGUAGE,
    marketId: seeded.marketId,
    storefrontAppId: seeded.storefrontAppId,
  });
  const guest = yield* mintDiscoveryGuestClient({
    d24BaseUrl: host.ownerBaseUrl(EDGE),
    shellBaseUrl: host.environment.ONTOS_SHELL_GATEWAY_BASE_URL,
    storefront: host.storefront,
  });
  const proof: LinkProof = {
    fullSearch: (query) => readFullSearch(guest, query),
    listing: (query) => readListing(guest, query),
    seeded,
  };
  yield* assertLinks(proof, 'initial', PRODUCT_PATH, CATEGORY_PATH);
  yield* moveCanonicals(host, targets);
  yield* assertLinks(proof, 'moved', MOVED_PRODUCT_PATH, MOVED_CATEGORY_PATH);
  yield* assertOldAddressesNotServed(proof);
  // F4 (#1694): all three determinations are already published. Until East has its own address,
  // neither shared URL may be substituted for it. West must still see only the two shared articles.
  const shared = seeded.regional.filter(({ scope }) => scope.kind !== 'STOREFRONT');
  yield* assignRegional(host, targets, shared, HOST, 5);
  yield* checkRegional(guest, shared, HOST);
  yield* assignRegional(
    host,
    targets,
    seeded.regional.filter(({ scope }) => scope.kind === 'STOREFRONT'),
    HOST,
    5 + shared.length,
  );
  const eastLinks = yield* checkRegional(guest, seeded.regional, HOST);
  const westLinks = yield* checkRegional(west, shared, WEST);
  const eastOnly = seeded.regional.find(({ scope }) => scope.kind === 'STOREFRONT');
  const eastArticle = eastLinks.get('STOREFRONT');
  const westArticle = westLinks.get('CHANNEL');
  if (eastOnly === undefined || eastArticle === undefined || westArticle === undefined) {
    return yield* fail('missing scoped links for registration checks');
  }
  yield* expectForbidden(west, eastArticle, 'B2C');
  yield* expectForbidden(guest, westArticle, 'B2C');
  yield* expectForbidden(guest, eastArticle, 'B2B');
  const westPath = yield* readRegional(west, `https://${WEST}${new URL(eastArticle).pathname}`);
  if (!Predicate.isTagged(westPath, 'UNKNOWN')) {
    return yield* fail('West resolved the East-only article path');
  }
  // Move both the shared Tenant article and East's own article on East only. West keeps its own address.
  const tenantArticle = shared.find(({ scope }) => scope.kind === 'TENANT');
  const priorTenantUrl = eastLinks.get('TENANT');
  if (tenantArticle === undefined || priorTenantUrl === undefined) {
    return yield* fail('missing shared East article for address change check');
  }
  const movedTenant = { ...tenantArticle, path: '/clanky/zpravy-centrala-nove' };
  const movedEast = { ...eastOnly, path: '/clanky/zpravy-vychod-nove' };
  yield* assignRegional(host, targets, [movedTenant, movedEast], HOST, 5 + seeded.regional.length);
  const eastShared = shared.map((entry) => (entry === tenantArticle ? movedTenant : entry));
  const prior = [priorTenantUrl, eastArticle];
  const moved = yield* checkRegional(guest, [...eastShared, movedEast], HOST, { urls: prior });
  const currentTenantUrl = moved.get('TENANT');
  const currentEastUrl = moved.get('STOREFRONT');
  if (currentTenantUrl === undefined || currentEastUrl === undefined) {
    return yield* fail('missing moved article links');
  }
  yield* followRegional(guest, priorTenantUrl, movedTenant, currentTenantUrl);
  yield* followRegional(guest, eastArticle, movedEast, currentEastUrl);
  yield* checkRegional(west, shared, WEST);
  // Leave both Registry addresses in place and withdraw the very revision we just opened.
  const before = yield* eastContentUnit(host, seeded);
  const receipt = yield* eastOnly.withdraw;
  yield* checkRegional(guest, eastShared, HOST, { urls: [...prior, currentEastUrl], withdrawnId: receipt.contentId });
  const after = yield* eastContentUnit(host, seeded);
  if (before.id !== after.id || before.position !== after.position || after.position >= receipt.changePosition) {
    return yield* fail('East did not serve the same Content unit from before withdrawal');
  }
  for (const url of [eastArticle, currentEastUrl]) {
    if (!Predicate.isTagged(yield* readRegional(guest, url), 'UNKNOWN')) {
      return yield* fail('withdrawn East article still disclosed by its alias or canonical URL');
    }
  }
  yield* checkRegional(west, shared, WEST);
  yield* Effect.logInfo('East article withdrawn', { after, currentEastUrl, eastArticle, receipt });
  return { storefrontAppId: seeded.storefrontAppId, storefrontRegistrationId: seeded.storefrontRegistrationId };
});

export const runLinksDiscovery = Effect.gen(function* runLinksDiscovery() {
  const host = yield* startDiscoveryHost({ links: true });
  // Owners answer a refusal with a code; its reason is in their own log, printed here on any failure.
  return yield* verifyDiscoveryLinks(host).pipe(Effect.tapCause(() => host.logDiagnostics));
});
