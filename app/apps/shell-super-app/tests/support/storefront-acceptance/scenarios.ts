import { Schema } from 'effect';

import { fixture } from './fixtures.ts';
import { ScenarioDefinitionSchema } from './scenario.ts';
import type {
  Capability,
  EvidenceExpectation,
  ExchangeOrigin,
  Lane,
  ScenarioDefinition,
  ScenarioFamily,
  ScenarioKind,
  UpstreamKey,
} from './scenario.ts';

/*
 * The scenario registry of the D25 acceptance (#1577): every row of E1-01..25, the 2026-12-10 deltas QD1-5, the
 * downstream behaviour scenarios of #1646/#1647/#1689/#1695 and the harness's own proofs. A row says what is observed
 * (route), on which fixtures, which lanes own it, and which running feature it waits for. It holds no status: a status
 * is the result of a run, produced by `runner.ts` and written by `report.ts`.
 *
 * To add a scenario, add a row; to give it a runner, add `runners/<id>.ts` and register it in `runners/index.ts`. A lane never edits another row.
 */

interface Row {
  /** What a PASS of the row has to show; the report verifier checks the cited artifacts against it. */
  readonly evidence: readonly [EvidenceExpectation, ...EvidenceExpectation[]];
  readonly family: ScenarioFamily;
  readonly fixtures: readonly string[];
  readonly id: string;
  readonly issues: readonly [number, ...number[]];
  readonly kind: ScenarioKind;
  readonly owners: readonly [Lane, ...Lane[]];
  readonly requires?: readonly Capability[];
  readonly route: string;
  readonly title: string;
  readonly upstream?: readonly UpstreamKey[];
}

const guard: Capability = 'c1.guard-wired';
const pages: Capability = 'c2.rendered-pages';
const addresses: Capability = 'b1.address-store';
const hosts: Capability = 'a1.host-admission';
const hostsWired: Capability = 'a1.host-binding-wired';
const moves: Capability = 'b2.address-changes';
const outcomes: Capability = 'b3.http-outcomes';
const price: Capability = 'c5.display-price';
const consumer: Capability = 'd1.registry-reader';
const recovery: Capability = 'd2.change-recovery';
const handoff: Capability = 'd3.search-handoff';
const targets: Capability = 'a2.route-targets';
const resolved: Capability = 'c1.resolution-wired';
const consumerMounted: Capability = 'd1.public-lookup';

const exchangeOf =
  (
    origin: ExchangeOrigin,
    request: {
      readonly conditional?: true;
      readonly host?: 'UNAPPROVED';
      readonly injected?: true;
      readonly method?: 'HEAD';
    } = {},
  ) =>
  (path: string, label: string, ...statuses: readonly [number, ...number[]]): EvidenceExpectation => ({
    kind: 'EXCHANGE',
    label,
    method: 'GET',
    origin,
    path,
    statuses,
    ...request,
  });
/** An exchange with a storefront deployment: the page, or its refusal. A PASS of an E1, QD or DS row needs one. */
const page = exchangeOf('DEPLOYMENT');
const head = exchangeOf('DEPLOYMENT', { method: 'HEAD' });
const conditionalGet = exchangeOf('DEPLOYMENT', { conditional: true });
/** The answer of a deployment while an owner was made to fail. */
const underFault = exchangeOf('DEPLOYMENT', { injected: true });
/** The answer of a deployment to a host it does not approve. */
const refusal = exchangeOf('DEPLOYMENT', { host: 'UNAPPROVED' });
/** An exchange with the Storefront API edge the Shell serves: owner-side evidence, never a composed page by itself. */
const edge = exchangeOf('EDGE');
const trace = (label: string): EvidenceExpectation => ({ kind: 'TRACE', label });

/* The paths of the public URL space, with and without a language segment, under the namespaces of the profiles. */
const PREFIX = String.raw`^(?:/(?:cs|en|sk))?`;
const QUERY = String.raw`(?:\?.*)?$`;
const detailOf = (kinds: string, query = QUERY) => String.raw`${PREFIX}/(?:cs|en|sk)-(?:${kinds})/[^/?]+${query}`;
const HOMEPAGE = String.raw`${PREFIX}/?${QUERY}`;
const PRODUCT_PAGE = detailOf('product');
const CONTENT_PAGE = detailOf('content');
/** The page of a Resource: never the homepage, a listing or a file, so a row about a Resource cannot pass on those. */
const RESOURCE_PAGE = detailOf('product|content|category');
const CONTENT_OR_HOMEPAGE = `${CONTENT_PAGE}|${HOMEPAGE}`;
/** Every path that can be a page: not a client file, the health check or the retired consumer API. */
const ANY_PAGE = '^/(?!static/|health$|storefront-addresses/)';
const PRODUCTS = String.raw`^/storefront/v1/products\?`;
const PRODUCT_DETAIL = '^/storefront/v1/products/[^/?]+';
const RETAIL_PRICE = '^/storefront/v1/retail-profiles/[^/]+/products/';
const CONTENTS = String.raw`^/storefront/v1/contents\?`;

const productRoute = 'GET https://{host}/{language}/{product namespace}/{slug}';

const rows: readonly Row[] = [
  {
    evidence: [
      page(detailOf('product', '$'), 'the public Product page of a first Guest', 200),
      page(detailOf('product', String.raw`\?variant=[^&]+$`), 'the selected Variant page of the Guest', 200),
      edge(
        String.raw`^/commerce-storefront-api-api/storefront/v1/products/[^/?]+\?(?:[^&]+&)*variantId=[^&]+`,
        'the selected Variant price and availability from D24',
        200,
      ),
    ],
    family: 'E1',
    // The seeded price is part of the customer fixture. The visitor sends no customer credential.
    fixtures: [
      fixture.depMulti,
      fixture.depPaths,
      fixture.depSingle,
      fixture.productV1V2,
      fixture.assortmentGuestVisible,
      fixture.signedInCustomer,
    ],
    id: 'E1-01',
    issues: [1577, 1573, 1574],
    kind: 'HTTP',
    owners: ['c1', 'c2', 'b1'],
    // Runs whatever the deployment has wired: an approved host that answers no page is the failure of this row itself.
    requires: [guard],
    route: productRoute,
    title: 'A first B2C Guest opens a public Product and sees its selected Variant price and availability outcome',
  },
  {
    evidence: [page('^/static/', 'the built client files the deployment serves', 200)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.tenants],
    id: 'E1-02.bundle',
    issues: [1577, 1573],
    kind: 'HTTP',
    owners: ['c1', 'e1'],
    requires: [guard],
    route: 'GET https://{host}/static/...',
    title:
      'The client files a browser fetches from a deployment hold no credential, token, id or server-only name (the own-BFF path to D24 is E1-02)',
  },
  {
    evidence: [trace('the browser test of the own-BFF path')],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2],
    id: 'E1-02',
    issues: [1577, 1573],
    kind: 'BROWSER',
    owners: ['c1', 'c2'],
    requires: [guard, pages],
    route: 'browser -> own BFF -> D24 /storefront/v1/products/{encoded public path}',
    title: 'Browser to own BFF to native D24, with no client secret or token in browser-visible bytes',
  },
  {
    evidence: [refusal(ANY_PAGE, 'the refusal of a host the deployment does not approve', 404)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.depSingle, fixture.tenants],
    id: 'E1-03.refusal',
    issues: [1577, 1568],
    kind: 'HTTP',
    owners: ['a1', 'c1'],
    requires: [guard],
    route: 'GET https://{unknown host | spoofed forwarding headers | a host of another deployment or Tenant}/',
    title:
      'Refusal side only: an unapproved, spoofed or foreign host gets the same bytes and no identifier, whatever a request claims about Tenant or application (admission by the deployment profile, not the Registry)',
  },
  {
    evidence: [
      refusal(ANY_PAGE, 'a refusal of an unknown or spoofed host', 404, 421),
      page(ANY_PAGE, 'the known host answering', 200),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.depSingle, fixture.tenants, fixture.clientRevoked],
    id: 'E1-03',
    issues: [1577, 1568],
    kind: 'HTTP',
    owners: ['a1', 'c1'],
    requires: [hosts, guard, resolved],
    route: 'GET https://{unknown host | spoofed Host | other deployment host}/',
    title: 'Unknown host, two Storefronts of one Tenant, and a second Tenant: spoofing refused, nothing leaks',
  },
  {
    evidence: [
      page(PRODUCT_PAGE, 'a Product page before the revocation', 200),
      underFault(PRODUCT_PAGE, 'the refusal of that page while the client is revoked', 404, 503),
      underFault(PRODUCT_PAGE, 'the refusal of it while the Permission is revoked', 404, 503),
      head(PRODUCT_PAGE, 'HEAD of a page', 200),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.productV1V2, fixture.tenants, fixture.clientRevoked],
    id: 'E1-03.revoked',
    issues: [1577, 1568, 1573],
    kind: 'FAULT',
    owners: ['a1', 'c1'],
    requires: [hosts, guard, resolved, pages],
    route: 'GET, HEAD and conditional GET of a Product page before, during and after a revocation',
    title:
      'A revoked Storefront Client binding or workload Permission serves nothing it served before; the other deployment goes on',
  },
  {
    evidence: [page(ANY_PAGE, 'a page under its language path, or its absence', 200, 404)],
    family: 'E1',
    fixtures: [fixture.depPaths, fixture.depSingle, fixture.productV1V2],
    id: 'E1-04',
    issues: [1577, 1568, 1570],
    kind: 'HTTP',
    owners: ['a1', 'a2', 'b1'],
    requires: [hosts, addresses, pages],
    route: 'GET https://{host}/cs/... and /en/... and the single-language exception without a prefix',
    title:
      'Language paths and the explicit single-language exception: exact language, no Market, Price or Content fallback',
  },
  {
    evidence: [
      page(PRODUCT_PAGE, 'a Product page under its language', 200),
      page(PRODUCT_PAGE, 'another form of its path', 404),
      page(PRODUCT_PAGE, 'the redundant prefix of a single-language application', 308),
    ],
    family: 'E1',
    fixtures: [fixture.depPaths, fixture.depSingle, fixture.productV1V2, fixture.tenants],
    id: 'E1-04.paths',
    issues: [1577, 1568, 1570],
    kind: 'HTTP',
    owners: ['a1', 'a2', 'b1'],
    requires: [hosts, addresses, pages],
    route: 'GET https://{host}/cs/... and /en/... and the single-language address without a prefix',
    title:
      'Each path answers its exact language, another form answers 404, a redundant single-language prefix moves (no fallback of Market, Price or Content tried)',
  },
  {
    evidence: [page(PRODUCT_PAGE, 'the canonical Product page, or the redirect to it', 200, 301, 308)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.categoriesTwo],
    id: 'E1-05',
    issues: [1577, 1570, 1574],
    kind: 'HTTP',
    owners: ['b1', 'c2'],
    requires: [addresses, pages],
    route: `${productRoute}[?variant={variantRef}]`,
    title: 'Product, Variant and two Product Categories: one canonical, Variant preselect not indexable',
  },
  {
    evidence: [page(detailOf('category'), 'the Category listing page or its declared error', 200, 503)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.categoriesTwo],
    id: 'E1-06.category',
    issues: [1577, 1574, 2373],
    kind: 'HTTP',
    owners: ['c2'],
    requires: [pages],
    route: 'GET https://{host}/{language}/{category namespace}/{slug}',
    title: 'Category listing: Discovery Disclosure, a ProductRef link is no grant, a full page or a declared error',
    upstream: ['category-public-read'],
  },
  {
    evidence: [
      page(HOMEPAGE, 'the homepage that places a collection, or its declared error', 200, 503),
      edge(CONTENTS, 'a page of the Content list, or its declared error', 200, 503),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.contentPublished],
    id: 'E1-06.content',
    issues: [1577, 1574, 1576],
    kind: 'HTTP',
    owners: ['c2', 'c3'],
    requires: [pages],
    route: 'GET https://{host}/{language} of a homepage that places a collection; GET {edge}/storefront/v1/contents',
    title: 'Content collections: a full page or a declared error without items or cursor, no invented total',
  },
  {
    evidence: [
      edge(PRODUCTS, 'a complete Product page of the Storefront API', 200),
      edge(PRODUCTS, 'the declared retryable error of an incomplete scan', 503),
      page(PRODUCT_PAGE, 'the Product page of an omitted Product, which asks its own Current Visibility', 200, 404),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.ownerOutage],
    id: 'E1-06.listing',
    issues: [1577, 1574],
    kind: 'FAULT',
    owners: ['c2'],
    requires: [pages],
    route: 'GET {edge}/storefront/v1/products (the Storefront API half) and the Product page it names',
    title:
      'An incomplete Product scan is no complete page: PRODUCT_DATA_UNAVAILABLE without Products or cursor, no invented total, retry keeps its context',
  },
  {
    evidence: [page(HOMEPAGE, 'a listing of the served application, or its declared error', 200, 503)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.ownerOutage],
    id: 'E1-06.listing-page',
    issues: [1577, 1574, 2373],
    kind: 'FAULT',
    owners: ['c2'],
    requires: [pages],
    route: 'GET https://{host}/... of a Product listing of the served application',
    title: 'The served application shows no partial Product list as complete (E1-F01, E1-F30)',
  },
  {
    evidence: [page(CONTENT_OR_HOMEPAGE, 'the Content page of the Current revision, or its absence', 200, 404)],
    family: 'E1',
    fixtures: [
      fixture.depMulti,
      fixture.contentPublished,
      fixture.contentDraft,
      fixture.contentWithdrawn,
      fixture.contentMissingLanguage,
    ],
    id: 'E1-07',
    issues: [1577, 1574],
    kind: 'HTTP',
    owners: ['c2'],
    requires: [pages, addresses],
    route: 'GET https://{host}/{language}/{content namespace}/{slug} and the homepage',
    title:
      'Content article, homepage and optional block from the explicitly selected Tenant use: Current revision only',
  },
  {
    evidence: [page(CONTENT_PAGE, 'the Content page with its Media reference', 200)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.contentPublished],
    id: 'E1-07.media',
    issues: [1577, 1428, 1422, 2357],
    kind: 'HTTP',
    owners: ['c2'],
    requires: [pages],
    route: 'GET https://{host}/{language}/{content namespace}/{slug} with a Media reference',
    title: 'Content Media reference served with its bytes',
    upstream: ['media-bytes'],
  },
  {
    evidence: [trace('the browser test that reads the first server HTML')],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.contentPublished],
    id: 'E1-08',
    issues: [1577, 1574],
    kind: 'BROWSER',
    owners: ['c2'],
    requires: [guard, pages],
    route: 'browser with JavaScript off: first HTML response of a Product and a Content page',
    title: 'Main text, headings, tables, steps and links are in the first server HTML without browser JavaScript',
  },
  {
    evidence: [page(RESOURCE_PAGE, 'a page with its metadata', 200)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.contentPublished],
    id: 'E1-09',
    issues: [1577, 1574],
    kind: 'HTTP',
    owners: ['c2'],
    requires: [pages],
    route: productRoute,
    title: 'Title, description and SEO/GEO metadata: the exact SEO title wins, else the truthful public name',
  },
  {
    evidence: [page(RESOURCE_PAGE, 'a page with its canonical, hreflang and structured data', 200)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.productV1V2],
    id: 'E1-10',
    issues: [1577, 1570, 1574],
    kind: 'HTTP',
    owners: ['b1', 'c2', 'a1'],
    requires: [pages, addresses, hosts],
    route: productRoute,
    title: 'canonical, hreflang and x-default, JSON-LD and Open Graph: real public URLs only, no invented facts',
  },
  {
    evidence: [
      page(CONTENT_PAGE, 'an article with its structured data', 200),
      page(PRODUCT_PAGE, 'a Product with its structured data', 200),
      page(CONTENT_PAGE, 'the absence of a withdrawn text', 404),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.contentPublished, fixture.contentWithdrawn],
    id: 'E1-10.facts',
    issues: [1577, 1574],
    kind: 'HTTP',
    owners: ['c2'],
    requires: [pages, addresses],
    route: 'GET an article page, a Product page and a withdrawn text, compared with the owner answers read for them',
    title:
      'Article and BreadcrumbList state the facts the owner answered for that page and published addresses, and nothing else',
  },
  {
    evidence: [page(RESOURCE_PAGE, 'a page with its Open Graph image', 200)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.contentPublished],
    id: 'E1-10.media',
    issues: [1577, 1428, 1422, 2369],
    kind: 'HTTP',
    owners: ['c2'],
    requires: [pages],
    route: 'GET https://{host}/... og:image and JSON-LD image',
    title: 'Open Graph and JSON-LD image from a Media reference',
    upstream: ['media-bytes'],
  },
  {
    evidence: [page(RESOURCE_PAGE, 'a page with its resolved links', 200)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.contentPublished, fixture.urlConsumer],
    id: 'E1-11',
    issues: [1577, 1569, 1570],
    kind: 'HTTP',
    owners: ['a2', 'b1', 'c2'],
    requires: [targets, addresses, consumerMounted],
    route: 'ResourceRef -> one primary public URL per language, or a typed failure',
    title: 'A ResourceRef becomes one public link, never derived from a title or the first category',
  },
  {
    evidence: [page(ANY_PAGE, 'a redirect, a refusal or an absence for an old address', 301, 308, 404, 410)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.productV1V2],
    id: 'E1-12',
    issues: [1577, 1571],
    kind: 'HTTP',
    owners: ['b2', 'b1', 'a1'],
    requires: [moves, addresses, hosts, hostsWired],
    route: 'GET {A} -> 308 {B} -> 308 {C}; cross-host; cycle and collision attempts',
    title: 'A to B to C aliases, cross-host moves, cycles and collisions: right status, no loop, no open redirect',
  },
  {
    evidence: [
      page(PRODUCT_PAGE, 'a former address', 301, 308),
      head(PRODUCT_PAGE, 'HEAD of a former address', 301, 308),
      page(PRODUCT_PAGE, 'the current address', 200),
    ],
    family: 'E1',
    fixtures: [fixture.depPaths, fixture.productV1V2],
    id: 'E1-12.alias',
    issues: [1577, 1570, 1571],
    kind: 'HTTP',
    owners: ['b2', 'b1'],
    requires: [addresses, moves, pages],
    route: 'GET and HEAD of the two former addresses of a moved Product',
    title:
      'Each former address redirects permanently to the current one in one hop (same host; no cycle or collision tried)',
  },
  {
    evidence: [
      page(ANY_PAGE, 'the truthful public status of a page', 200, 404, 410),
      page(ANY_PAGE, 'an admissible refusal for a signed-in customer', 403),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.contentWithdrawn, fixture.ownerOutage],
    id: 'E1-13',
    issues: [1577, 1572, 2377],
    kind: 'HTTP',
    owners: ['b3'],
    requires: [outcomes, pages],
    route: 'GET https://{host}/... answering 200, 404, 403, 410 and 503',
    title: 'Truthful public status: no soft 404, 410 only for an explicit retirement',
  },
  {
    evidence: [
      page(PRODUCT_PAGE, 'a published Product page', 200),
      page(PRODUCT_PAGE, 'the absence of an unknown or hidden address', 404),
      page(PRODUCT_PAGE, 'the retired address', 410),
      underFault(PRODUCT_PAGE, 'the unavailability while an owner fails', 503),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.assortmentHiddenProduct, fixture.ownerOutage],
    id: 'E1-13.guest',
    issues: [1577, 1572],
    kind: 'FAULT',
    owners: ['b3'],
    requires: [outcomes, pages],
    route: 'GET https://{host}/{language}/{product namespace}/{slug} answering 200, 404, 410 and 503',
    title: 'What a Guest can produce of E1-13 (no 403): no soft 404, 410 only for an explicit retirement',
  },
  {
    evidence: [page(RESOURCE_PAGE, 'the public-safe answer to an owner failure', 200, 404, 429, 500, 502, 503, 504)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.ownerOutage],
    id: 'E1-14',
    issues: [1577, 1572, 1573],
    kind: 'FAULT',
    owners: ['b3', 'c1'],
    requires: [outcomes, guard],
    route: 'owner answers INDETERMINATE, CONFLICT or UNAVAILABLE while a page is requested',
    title: 'Owner failures keep a typed internal reason and a public-safe answer; not everything becomes 503',
  },
  {
    evidence: [
      page(PRODUCT_PAGE, 'a page that holds no protected price', 200),
      edge(RETAIL_PRICE, 'the protected price the signed-in customer reads', 200),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.signedInCustomer],
    id: 'E1-15',
    issues: [1577, 1573, 2232],
    kind: 'HTTP',
    owners: ['c5', 'c1'],
    requires: [price, guard],
    route: 'GET {product page} with and without a customer session; revoked Principal',
    title: 'Protected price and Principal revocation: no B2B price or profile in HTML, OG, JSON-LD, hydration or cache',
  },
  {
    evidence: [page(PRODUCT_PAGE, 'the public B2B Product page with its Variant price', 200)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2],
    id: 'E1-15.positive',
    issues: [1577, 1562, 2377],
    kind: 'HTTP',
    owners: ['c5'],
    requires: [price],
    route: 'GET {edge}/storefront/v1/b2b-products/{productId} and its Variant price through a B2B storefront',
    title: 'Public B2B Product detail and Variant price, separate from a signed-in buyer’s protected terms',
    upstream: ['b2b-browse'],
  },
  {
    evidence: [page(PRODUCT_PAGE, 'a page with the Display Price proven by a guest purchase', 200)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2],
    id: 'E1-15.guest-purchase',
    issues: [1577, 895, 1419],
    kind: 'HTTP',
    owners: ['c5'],
    requires: [price],
    route: 'GET {product page} price for a Guest purchase',
    title: 'Guest purchase proof of the Display Price',
    upstream: ['guest-purchase-proof'],
  },
  {
    evidence: [page(PRODUCT_PAGE, 'a page without its optional price or availability', 200)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2],
    id: 'E1-16',
    issues: [1577, 2232],
    kind: 'HTTP',
    owners: ['c5', 'c2'],
    requires: [price, pages],
    route: productRoute,
    title: 'Optional price or availability missing: the page stays 200 with no 0 price, Offer or in-stock claim',
  },
  {
    evidence: [page(PRODUCT_PAGE, 'a page with controlled Availability evidence', 200)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2],
    id: 'E1-16.availability',
    issues: [1577, 874, 2354],
    kind: 'HTTP',
    owners: ['c5'],
    requires: [pages],
    route: productRoute,
    title: 'Informational availability for the selected Variant, quantity and unit, without a stock promise',
    upstream: ['availability-evidence'],
  },
  {
    evidence: [page(RESOURCE_PAGE, 'a page after a withdrawal, a revoke or a URL change', 200, 404, 410)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.contentWithdrawn],
    id: 'E1-17',
    issues: [1577, 1576],
    kind: 'RECOVERY',
    owners: ['d2', 'b2', 'c2'],
    requires: [guard, recovery],
    route: 'withdraw Content, revoke VISIBILITY, change a URL, then re-request through a filled cache',
    title: 'Withdrawal, VISIBILITY revoke and URL change: stale cache, delayed or lost signal restore nothing',
  },
  {
    evidence: [page(RESOURCE_PAGE, 'an answer under an injected owner failure', 200, 404, 503)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.ownerOutage, fixture.clientRevoked],
    id: 'E1-18',
    issues: [1577, 1573],
    kind: 'FAULT',
    owners: ['e1', 'c1'],
    requires: [guard, pages],
    route: 'the real composed path with a fault injected, run twice',
    title:
      'Evidence, repeatability and failure injection: builds, environment, scope, expected and observed, sanitized trace',
  },
  {
    evidence: [
      head(RESOURCE_PAGE, 'a HEAD answer', 200),
      conditionalGet(RESOURCE_PAGE, 'a conditional GET answer', 200, 304),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.contentWithdrawn],
    id: 'E1-19',
    issues: [1577, 1572],
    kind: 'HTTP',
    owners: ['b3', 'c2'],
    requires: [outcomes, pages],
    route: 'HEAD and conditional GET of a page after a permission or publication change',
    title: 'HEAD and conditional GET pass the same gate before headers; a no-store derived page is never 304',
  },
  {
    evidence: [
      page(PRODUCT_PAGE, 'a GET', 200, 404, 410, 503),
      head(PRODUCT_PAGE, 'the HEAD of it', 200, 404, 410, 503),
      conditionalGet(PRODUCT_PAGE, 'the conditional GET of it', 200, 404, 410, 503),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.assortmentHiddenProduct, fixture.ownerOutage],
    id: 'E1-19.guest',
    issues: [1577, 1572],
    kind: 'FAULT',
    owners: ['b3', 'c2'],
    requires: [outcomes, pages],
    route: 'HEAD and conditional GET of a shown, hidden, retired and unknown address, and during an owner failure',
    title: 'HEAD and conditional GET are answered as GET is, never 304 (no permission or publication change is made)',
  },
  {
    evidence: [page(RESOURCE_PAGE, 'an answer given only after the mandatory checks', 200, 404, 503)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.ownerOutage],
    id: 'E1-20',
    issues: [1577, 1573, 1574],
    kind: 'FAULT',
    owners: ['c1', 'c2'],
    requires: [guard, pages],
    route: 'GET {page} while a required owner answers slowly; streamed HTML',
    title: 'Mandatory checks finish before the success status, any header, a Location or a protected byte',
  },
  {
    evidence: [page(RESOURCE_PAGE, 'a page rebuilt after a lost signal', 200, 404)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.contentWithdrawn],
    id: 'E1-21',
    issues: [1577, 1576],
    kind: 'RECOVERY',
    owners: ['d2'],
    requires: [guard, recovery],
    route: 'lose an invalidation with a filled cache, then request the page',
    title: 'Lost invalidation: re-read or valid owner evidence, positive recovery without false permanent absence',
  },
  {
    evidence: [page(PRODUCT_PAGE, 'the answer during a concurrent address change', 200, 301, 308, 404)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2],
    id: 'E1-22',
    issues: [1577, 1570, 1571],
    kind: 'CONCURRENCY',
    owners: ['b1', 'b2'],
    requires: [moves, addresses],
    route: 'concurrent canonical and alias changes of one Product while readers request it',
    title:
      'Concurrent canonical and alias changes: one valid result, no reader sees a URL assigned to another Resource',
  },
  {
    evidence: [trace('the browser test that renders untrusted editorial text')],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.contentPublished],
    id: 'E1-23',
    issues: [1577, 1574],
    kind: 'BROWSER',
    owners: ['c2'],
    requires: [pages],
    route: 'untrusted editorial text rendered into HTML, JSON-LD and hydration state',
    title: 'Untrusted editorial text stays data: no script, handler or dangerous URL scheme runs',
  },
  {
    evidence: [
      page(CONTENT_PAGE, 'a page that agrees with its own route target', 200),
      page(CONTENT_PAGE, 'the absence of a use with nothing chosen for it', 404),
      underFault(CONTENT_PAGE, 'the absence of a use whose determinations disagree', 404),
    ],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.contentPublished, fixture.urlConsumer],
    id: 'E1-24',
    issues: [1577, 1569, 1574],
    kind: 'HTTP',
    owners: ['a2', 'c2', 'd1'],
    requires: [targets, pages, addresses, consumerMounted],
    route: 'the same Content as a standalone page and as a footer or embed',
    title:
      'Page use identity: route target, canonical, URL Resolution and alternates agree; never a 200 from another use',
  },
  {
    evidence: [page(RESOURCE_PAGE, 'a page rebuilt from the inventory', 200, 404)],
    family: 'E1',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.contentPublished, fixture.urlConsumer],
    id: 'E1-25',
    issues: [1577, 1575, 1576],
    kind: 'RECOVERY',
    owners: ['d1', 'd2', 'b1'],
    requires: [addresses, 'd1.registry-reader', recovery],
    route: 'cold start of the consumer inventory with a lost first signal and a change between pages',
    title: 'Cold start, lost first signal and a change between inventory pages: rebuilt from the real inventory',
  },
  {
    evidence: [page(ANY_PAGE, 'a page of each Storefront owner', 200, 404)],
    family: 'QD',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.tenants, fixture.urlConsumer],
    id: 'QD1',
    issues: [1577, 1575, 1576, 1568, 2377],
    kind: 'RECOVERY',
    owners: ['a1', 'b1', 'd1', 'd2'],
    requires: [hosts, hostsWired, addresses, consumer, recovery],
    route: 'two Storefront applications with isolated Registry inventories and lookup contracts, concurrent host claim',
    title: 'Two Storefronts read isolated address history, race for one host and audit accepted and denied claims',
  },
  {
    evidence: [trace('the browser test of the shared foundation in a deployment')],
    family: 'QD',
    fixtures: [fixture.depMulti, fixture.depPaths],
    id: 'QD2',
    issues: [1577, 1573],
    kind: 'BROWSER',
    owners: ['c1', 'c2'],
    requires: [guard, pages],
    route: 'two deployments of the shared foundation with different identity, credentials and UX',
    title: 'The shared foundation in two deployments: no browser secret, actual D24 server calls',
  },
  {
    evidence: [page(ANY_PAGE, 'a redirect to the preferred host, or the page', 200, 301, 308)],
    family: 'QD',
    fixtures: [fixture.depMulti, fixture.hostsCsSkEn, fixture.urlConsumer],
    id: 'QD3',
    issues: [1577, 1568, 1571, 1575],
    kind: 'HTTP',
    owners: ['a1', 'b2', 'c2', 'd1'],
    requires: [hosts, hostsWired, moves, pages, consumer],
    route: 'one Storefront with a cs and an sk preferred host: alternate-host redirect, host move, hreflang, inventory',
    title: 'Two preferred hosts of one Storefront: safe alternate redirect, host move keeps the reservation, hreflang',
  },
  {
    evidence: [page(CONTENT_OR_HOMEPAGE, 'a page of an exactly scoped Content read, or its denial', 200, 404)],
    family: 'QD',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.contentPublished, fixture.tenants],
    id: 'QD4',
    issues: [1577, 2230, 2231],
    kind: 'HTTP',
    owners: ['c3', 'c4', 'c2'],
    requires: [pages],
    route: 'two apps of one Tenant read the same useKey and language with different explicit Content selections',
    title: 'Scoped Content: exact Tenant/Channel/Storefront reads, no scope fallback, denial and revocation',
    upstream: ['scoped-content-read'],
  },
  {
    evidence: [page(PRODUCT_PAGE, 'a Variant deep link and its canonical page', 200, 301, 308, 404)],
    family: 'QD',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.productV1V2, fixture.productRetiredVariant],
    id: 'QD5',
    issues: [1577, 1570, 1574, 2232],
    kind: 'HTTP',
    owners: ['b1', 'c2', 'c5'],
    requires: [addresses, pages],
    route: `${productRoute}?variant=V1 and ?variant=V2, a foreign Variant, a retired Variant`,
    title: 'Exact V1 and V2 deep links show their own Variant under one canonical; a foreign Variant is refused',
  },
  {
    evidence: [trace('the browser test of an exact Variant link and a hint')],
    family: 'DS',
    fixtures: [fixture.depMulti, fixture.productV1V2, fixture.urlConsumer],
    id: 'DS-1646',
    issues: [1577, 1646],
    kind: 'BROWSER',
    owners: ['c2'],
    requires: [pages],
    route: 'browser: Product detail reached by an exact Variant link and by a navigation hint',
    title: 'Exact Variant link and optional navigation hint are distinct; a failed hint never degrades an exact link',
  },
  {
    evidence: [trace('the browser test of the pending, disabled and unavailable states')],
    family: 'DS',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.productV1V2, fixture.productNoUnit],
    id: 'DS-1647-STATES',
    issues: [1577, 1647],
    kind: 'BROWSER',
    owners: ['c2'],
    requires: [pages],
    route: 'browser: pending, disabled and unavailable states with a superseded response',
    title: 'A stale response is rejected and the states pending, disabled and unavailable stay distinct',
  },
  {
    evidence: [
      trace('the browser test of the pending, disabled and unavailable states'),
      page(PRODUCT_PAGE, 'the safe-empty page of a Product that lists no Variant', 200),
    ],
    family: 'DS',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.productV1V2, fixture.productNoUnit],
    id: 'DS-1647',
    issues: [1577, 1647],
    kind: 'BROWSER',
    owners: ['c2'],
    requires: [pages],
    route: 'browser: pending, disabled and unavailable states; GET {product page} while Catalog lists no Variant',
    title: 'A stale response is rejected and the states pending, empty, disabled and unavailable stay distinct',
  },
  {
    evidence: [trace('the browser test of an in-place Variant choice')],
    family: 'DS',
    fixtures: [fixture.depMulti, fixture.productV1V2],
    id: 'DS-1689',
    issues: [1577, 1689, 1303],
    kind: 'BROWSER',
    owners: ['c2'],
    requires: [pages],
    route: 'browser: a valid Variant choice on the Product detail',
    title: 'A valid choice applies in place: no reload, no scroll reset, no focus loss; an invalid one has no fallback',
  },
  {
    evidence: [page(PRODUCT_PAGE, 'the page an exact deep link or a hint leads to', 200, 404)],
    family: 'DS',
    fixtures: [fixture.depMulti, fixture.productV1V2],
    id: 'DS-1695',
    issues: [1577, 1695, 2367],
    kind: 'HTTP',
    owners: ['d3', 'd1'],
    requires: [handoff, consumer],
    route: 'reverse URL contract for a Search hit: exact deep link versus navigation hint',
    title: 'Search hand-off: one URL or a typed failure per ResourceRef, the address fact apart from the safe URL',
  },
  {
    evidence: [
      edge(PRODUCTS, 'a Tenant lists and reads its own Products', 200),
      edge(PRODUCT_DETAIL, 'a Tenant is refused the Products of the other', 404),
    ],
    family: 'H',
    fixtures: [
      fixture.tenants,
      fixture.depMulti,
      fixture.depPaths,
      fixture.depSingle,
      fixture.productV1V2,
      fixture.categoriesTwo,
    ],
    id: 'H-01',
    issues: [1577],
    kind: 'HARNESS',
    owners: ['e0'],
    route: 'GET {edge}/storefront/v1/products with each deployment client token',
    title:
      "Each Tenant lists exactly its own Products through its own client and is refused the other Tenant's; Variants V1 and V2 are read",
  },
  {
    evidence: [edge('^/storefront/v1/product-categories', 'a response that carries the Categories of a Product', 200)],
    family: 'H',
    fixtures: [fixture.depMulti, fixture.categoriesTwo, fixture.productV1V2],
    id: 'H-01.categories',
    issues: [1577, 2373],
    kind: 'HARNESS',
    owners: ['e0'],
    route: 'GET {edge}/storefront/v1/product-categories (not published)',
    title: 'The two Categories of the world are shown in a response, not only in the seed',
    upstream: ['category-public-read'],
  },
  {
    evidence: [
      page(ANY_PAGE, 'an approved host is served by its deployment', 200),
      refusal(ANY_PAGE, 'a host the deployment does not approve is refused', 404),
    ],
    family: 'H',
    fixtures: [fixture.depMulti, fixture.depPaths, fixture.depSingle, fixture.hostsCsSkEn],
    id: 'H-02',
    issues: [1577],
    kind: 'HARNESS',
    owners: ['e0'],
    route: 'GET http://{*.localhost}:{port}/ with the Host header of each deployment',
    title:
      'Three deployments, one process each, serve under their own *.localhost hosts and refuse a host their own profile does not approve (reachability and profile host admission, not Registry host routing)',
  },
  {
    evidence: [
      edge(PRODUCTS, 'a read through the delayed owner, and after the fault', 200),
      edge(PRODUCTS, 'the typed outcome of the failing owner', 503),
    ],
    family: 'H',
    fixtures: [fixture.depMulti, fixture.ownerOutage],
    id: 'H-03',
    issues: [1577],
    kind: 'HARNESS',
    owners: ['e0'],
    route: 'GET {edge}/storefront/v1/products while the Shell delays, then fails, the relayed owner call',
    title:
      'Fault injection through the Shell interceptor: the delay is measured in the record and an owner 503 is the typed PRODUCT_DATA_UNAVAILABLE outcome',
  },
  {
    evidence: [edge('^/storefront/v1/context', 'the Market context every first visit got', 200)],
    family: 'H',
    fixtures: [fixture.depMulti, fixture.productV1V2],
    id: 'H-05',
    issues: [1577],
    kind: 'HARNESS',
    owners: ['e0'],
    route: 'N concurrent first visits released together at a barrier',
    title:
      'The concurrency driver releases requests together and every first visit gets one Market context (one eligible Market, so no race could disagree)',
  },
  {
    evidence: [
      page(ANY_PAGE, 'a deployment response that was scanned for secrets', 200, 404, 503),
      edge(PRODUCTS, 'an edge response that was scanned for secrets', 200),
    ],
    family: 'H',
    fixtures: [fixture.depMulti, fixture.productV1V2],
    id: 'H-04',
    issues: [1577],
    kind: 'HARNESS',
    owners: ['e0'],
    route: 'every exchange of the run scanned for the clients secrets and tokens',
    title:
      'The leak scanner finds a planted canary and finds no secret, token or id of the run in any recorded exchange, request line or deployment log',
  },
];

const decodeDefinition = Schema.decodeUnknownSync(ScenarioDefinitionSchema);

/** Every row, decoded when this module loads: an invalid id, lane or feature is a failure of the whole suite at once. */
/**
 * A page or an address is only observable through a deployment that resolves addresses, and public links through
 * a running D24 edge: the library the row names is not enough. Stated once, so no row can forget it.
 */
const mountedBy = (requires: readonly Capability[]): readonly Capability[] => [
  ...new Set([
    ...requires,
    ...(requires.includes(pages) || requires.includes(addresses) ? [resolved] : []),
    ...(requires.includes(consumer) ? [consumerMounted] : []),
  ]),
];

export const scenarioRegistry: readonly ScenarioDefinition[] = rows.map(({ requires = [], upstream = [], ...row }) =>
  decodeDefinition({ ...row, requires: mountedBy(requires), upstream }),
);
