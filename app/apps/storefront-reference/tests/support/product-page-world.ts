import {
  CallLimits,
  CartRelay,
  PortalAuthEndpoint,
  PortalSessionRelay,
  D24DisclosureGate,
  D24Reader,
  RetailPriceReads,
  StorefrontOwnerFacts,
  StorefrontTokenProvider,
} from '@app/storefront-foundation/d24';
import { StorefrontDeploymentProfileSchema } from '@app/storefront-foundation/host';
import { StorefrontConnection, StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { categoryPageUnavailable, mediaDeliveryBlocked } from '@app/storefront-foundation/render';
import { registryPageLayer } from '@app/storefront-foundation/resolution';
import {
  documentedBody as documented,
  fakeNetwork,
  hostAdmissionDouble,
  json,
  referenceTokenIssued,
} from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { CsrfTokens } from '@app/storefront-foundation/bff';
import { HostResolutionSchema } from '@app/storefront-url-contracts';
import { Duration, Layer, Option, Redacted, Schema } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';

import { StorefrontSecurity } from '../../src/bff/storefront-security.ts';
import { CheckoutRelay } from '../../src/bff/checkout-relay.ts';

export const host = 'shop.example.test';
export const alternateHost = 'second.example.test';
const tenantId = '0198c000-0000-7000-8000-000000000001';
export const productId = '11111111-1111-4111-8111-111111111111';
export const variantId = '22222222-2222-4222-8222-222222222222';
export const unitId = '33333333-3333-4333-8333-333333333333';
export const secondVariantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const secondUnitId = '66666666-6666-4666-8666-666666666666';
export const foreignVariantId = '55555555-5555-4555-8555-555555555555';
/** A well-formed Variant this world answers as FOUND without confirming the selection, which the real API never does. */
export const unconfirmedVariantId = '44444444-4444-4444-8444-444444444444';
const identity = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId,
} as const;

/** The Catalog locale and the address segment of every language this world may have. */
const LANGUAGES = {
  cs: { locale: 'cs-CZ', product: 'aku-vrtacka' },
  de: { locale: 'de-DE', product: 'bohrer' },
  en: { locale: 'en-GB', product: 'drill' },
  sk: { locale: 'sk-SK', product: 'vrtacka' },
} as const;

const articleTitles = new Map([
  ['cs', 'Vítejte v obchodě'],
  ['de', 'Willkommen im Shop'],
  ['en', 'Welcome to the shop'],
  ['sk', 'Vitajte v obchode'],
]);

type WorldLanguage = keyof typeof LANGUAGES;

const tenantUses = (uses: readonly string[]) => uses.map((useKey) => ({ scope: { kind: 'TENANT' }, useKey }));

const profileOf = (
  languages: readonly WorldLanguage[],
  uses: readonly string[],
  homepageUses: readonly string[],
  designation: { readonly xDefaultLanguage?: WorldLanguage },
  unassigned: number,
  variantParameter: string,
) =>
  Schema.decodeUnknownSync(StorefrontDeploymentProfileSchema)({
    application: identity,
    approvedHosts: [host, alternateHost].map((name) => ({ host: name, origin: `https://${name}` })),
    contentUses: { homepage: tenantUses(homepageUses), product: tenantUses(uses) },
    d24: {
      apiBaseUrl: 'https://api.example.test/commerce-storefront-api-api',
      channel: 'B2C',
      tokenUrl: 'https://api.example.test/auth/oauth2/token',
    },
    defaultLanguage: 'cs',
    ingress: { hostSource: 'HOST' },
    languages: [
      ...languages.map((language) => ({
        catalogLocale: LANGUAGES[language].locale,
        language,
        namespaces: { content: `${language}-c`, product: `${language}-p`, productCategory: `${language}-g` },
        preferredHost: host,
        urlSegment: language,
      })),
      ...Array.from({ length: unassigned }, (_, n) => ({
        catalogLocale: 'cs-CZ',
        language: `cs-x-${n}`,
        namespaces: { content: 'c', product: 'p', productCategory: 'g' },
        preferredHost: host,
        urlSegment: `lang-${n}`,
      })),
    ],
    profileVersion: 1,
    queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter },
    ...designation,
    reservedPaths: ['/health'],
  });

const uuid = (n: number): string => `0198c000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const variantsOf = (id: string) => {
  if (id === productId) {
    return [
      { name: 'Základní', unitId, unitLabel: 'ks', variantId },
      { name: 'Sada', unitId: secondUnitId, unitLabel: 'bal', variantId: secondVariantId },
    ];
  }
  // The first linked Product (jiny-0) owns the foreign Variant.
  return id === uuid(100) ? [{ name: 'Jiná', unitId, unitLabel: 'ks', variantId: foreignVariantId }] : [];
};

const productRefOf = (resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});

export const articleId = uuid(500);
const ARTICLE_SLUG = 'o-nas';
const categoryId = uuid(600);

const productAddress = (id: string, path: string) => ({
  path,
  reference: `product:${id}`,
  target: { kind: 'PRODUCT', productId: id } as const,
});

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const publicPath = (url: URL) =>
  url.pathname.endsWith('/contents')
    ? url.searchParams.get('path')
    : decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf('/') + 1));

const localeOf = (seen: SeenRequest) => seen.url.searchParams.get('locale') ?? '';

export interface ProductWorldOptions {
  readonly addressOutage?: boolean;
  readonly alternateStatus?: 'COMPLETE' | 'LIMIT_REACHED' | 'UNAVAILABLE';
  readonly changedRevisionFor?: WorldLanguage;
  readonly floorMillis?: number;
  /** Which of the Product's links lead to a Product the Storefront API does not disclose (by position). */
  readonly hidden?: readonly number[];
  /** The Content uses of the homepage; each is read once. */
  readonly homepageUses?: readonly string[];
  readonly languages?: readonly WorldLanguage[];
  /** How many internal Product links every published text holds; each is one disclosure check when it is read. */
  readonly links?: number;
  /** Where Registry places the Czech Product page, when it moved it from its first address. */
  readonly movedTo?: string;
  /** The public name every language's Product page starts with. */
  readonly name?: string;
  /** How the API says a navigation hint was used; it is stated only where no exact Variant is asked for. */
  readonly navigationHint?: 'APPLIED' | 'NOT_APPLIED';
  /** A valid Product by ID, missing the requested localized representation. */
  readonly plainProduct?: boolean;
  /** The text the Product's Content starts with. */
  readonly text?: string;
  readonly unassigned?: number;
  /** The Content uses of Product pages; each is read once. */
  readonly uses?: readonly string[];
  readonly variantParameter?: string;
  readonly xDefaultLanguage?: WorldLanguage;
}

/** A Product with an address and a text in every language, which the Storefront API never discloses. */
export const hiddenProductId = uuid(900);
export const hiddenSlug = 'skryta';
const CONTENT_READ = 'contents.read';
const PRODUCT_DETAIL = 'products.detail';

const linkSpan = (n: number) => ({
  link: {
    target: { productRef: productRefOf(uuid(100 + n)), type: 'product', verification: 'NOT_VERIFIED_BY_CONTENT' },
    text: `odkaz ${n}`,
  },
  type: 'link',
});

/**
 * One storefront deployment as the application builds it, with a Product page that has every optional part: other
 * languages with an address of their own, Content with links, and a price and an availability for an exact Variant. The
 * Storefront API is a scripted wire (the contract's own examples, in the language each read asks for); the production
 * Registry resolver, disclosure gate and owner adapters all spend calls on that wire.
 */
/** The owners answer for the quantity they were asked, as the contract requires. */
const askedQuantity = (seen: SeenRequest): string => seen.url.searchParams.get('quantity') ?? '1';

export const productWorld = ({
  addressOutage = false,
  alternateStatus = 'COMPLETE',
  changedRevisionFor,
  floorMillis = 0,
  hidden = [],
  homepageUses = [],
  languages = ['cs', 'en'],
  links = 0,
  movedTo,
  name = 'Vrtačka',
  navigationHint,
  plainProduct = false,
  text = 'Text ',
  unassigned = 0,
  uses = ['product-description'],
  variantParameter = 'variant',
  xDefaultLanguage,
}: ProductWorldOptions = {}) => {
  const designation = xDefaultLanguage === undefined ? {} : { xDefaultLanguage };
  const profile: StorefrontDeploymentProfile = profileOf(
    languages,
    uses,
    homepageUses,
    designation,
    unassigned,
    variantParameter,
  );
  const slugOf = (language: WorldLanguage) =>
    language === 'cs' ? (movedTo ?? LANGUAGES.cs.product) : LANGUAGES[language].product;
  const placed = languages.flatMap((language) => {
    const prefix = `/${language}/${language}-p`;
    return [
      productAddress(productId, `${prefix}/${slugOf(language)}`),
      { path: `/${language}`, reference: 'homepage', target: { kind: 'HOMEPAGE' } as const },
      {
        path: `/${language}/${language}-c/${ARTICLE_SLUG}`,
        reference: `content:${articleId}/about/tenant`,
        target: { contentId: articleId, contentScope: 'TENANT', kind: 'CONTENT', useKey: 'about' } as const,
      },
      {
        path: `/${language}/${language}-g/naradi`,
        reference: `category:${categoryId}`,
        target: { categoryId, kind: 'PRODUCT_CATEGORY' } as const,
      },
      productAddress(hiddenProductId, `${prefix}/${hiddenSlug}`),
      ...Array.from({ length: links }, (_, n) => productAddress(uuid(100 + n), `${prefix}/jiny-${n}`)),
    ].map((row) => ({ ...row, language }));
  });
  const aliases = new Map([
    ['/cs/cs-p/old', { disposition: 'PERMANENT', path: `/cs/cs-p/${slugOf('cs')}` }],
    ['/cs/cs-p/campaign', { disposition: 'TEMPORARY', path: `/cs/cs-p/${slugOf('cs')}` }],
    ['/cs/cs-p/hidden-alias', { disposition: 'PERMANENT', path: `/cs/cs-p/${hiddenSlug}` }],
  ]);
  const hiddenIds = new Set([hiddenProductId, ...hidden.map((n) => uuid(100 + n))]);
  let refusedWith: 404 | 503 | undefined;
  let publicName = name;
  // What this world states of the contract's example price: one unit, and its amount once Pricing changed it.
  let changedAmount: string | undefined;
  let changedStock: 'UNAVAILABLE' | undefined;
  const stockOf = (quantity: ReturnType<typeof askedQuantity>) =>
    changedStock === undefined ? { quantity } : { outcome: changedStock, quantity };
  const detail = (seen: SeenRequest) => {
    const resourceId = seen.url.pathname.split('/').at(-1) ?? '';
    if (hiddenIds.has(resourceId)) {
      return json(404, documented(PRODUCT_DETAIL, 404));
    }
    if (refusedWith !== undefined && resourceId === productId) {
      return json(refusedWith, documented(PRODUCT_DETAIL, refusedWith));
    }
    const locale = localeOf(seen);
    const language = languages.find((code) => LANGUAGES[code].locale === locale) ?? 'cs';
    return json(
      200,
      documented(
        PRODUCT_DETAIL,
        200,
        { locale: 'cs-CZ' },
        {
          locale,
          name: `${publicName} ${language}`,
          productId: resourceId,
          variants: variantsOf(resourceId),
        },
      ),
    );
  };
  /** The text of every published Content of this world, in the language and use asked for. */
  const publishedText = (
    seen: SeenRequest,
    language = seen.url.searchParams.get('language') ?? 'cs',
    useKey = seen.url.pathname.split('/').at(-1) ?? '',
  ) => ({
    blocks: [
      {
        blockId: 'intro',
        spans: [{ text, type: 'text' }, ...Array.from({ length: links }, (_, n) => linkSpan(n))],
        subjects: [],
        type: 'paragraph',
      },
    ],
    destinations: Array.from({ length: links }, (_, n) => uuid(100 + n)).flatMap((id) =>
      hiddenIds.has(id)
        ? []
        : placed.flatMap((entry) =>
            entry.language === language && entry.target.kind === 'PRODUCT' && entry.target.productId === id
              ? [{ productId: id, url: `https://${host}${entry.path}` }]
              : [],
          ),
    ),
    language,
    useKey,
  });
  /** The Product's own texts of the uses a localized read names, as the API adds them to the one answer. */
  const productTexts = (seen: SeenRequest, language: WorldLanguage) =>
    (seen.url.searchParams.get('productUses')?.split(',') ?? []).map((use) => {
      const separator = use.indexOf(':');
      return {
        content: documented(
          'contents.product-read',
          200,
          { language: 'cs-CZ' },
          publishedText(seen, language, use.slice(separator + 1)),
        ),
        contentScope: use.slice(0, separator),
      };
    });
  const reply = (resource: Readonly<Record<string, Schema.Json>>) =>
    json(200, {
      hostRevision: 1,
      indexable: true,
      variantParameter,
      ...designation,
      context: documented('context.read', 200),
      ...resource,
    });
  const localizedProduct = (seen: SeenRequest, language: WorldLanguage, id: string) => {
    const variants = variantsOf(id);
    const asked = seen.url.searchParams.get('variantId');
    const choice = variants.find((variant) => variant.variantId === asked);
    if (asked !== null && asked !== unconfirmedVariantId && choice === undefined) {
      return null;
    }
    const product = documented(
      PRODUCT_DETAIL,
      200,
      { locale: 'cs-CZ' },
      {
        locale: LANGUAGES[language].locale,
        name: `${publicName} ${language}`,
        productId: id,
        variants,
      },
    );
    if (choice === undefined) {
      return navigationHint === undefined ? { product } : { navigationHint, product };
    }
    const selected = { product, variantId: choice.variantId };
    if (!seen.url.searchParams.has('quantity')) {
      return selected;
    }
    const quantity = askedQuantity(seen);
    const purchase = { unitId: choice.unitId, variantId: choice.variantId };
    const price = changedAmount === undefined ? { quantity } : { amount: changedAmount, quantity };
    return {
      ...selected,
      purchase: {
        availability: documented('products.availability', 200, undefined, {
          availability: { ...stockOf(quantity), ...purchase },
          productId: id,
        }),
        price: documented('products.price', 200, undefined, { price: { ...price, ...purchase }, productId: id }),
      },
    };
  };
  const placement = (path: string | null, requestedHost: string | null) => {
    const alias = aliases.get(path ?? '');
    const destination = alias?.path ?? path;
    const disposition = alias?.disposition ?? (requestedHost === alternateHost ? 'PERMANENT' : 'CANONICAL');
    const row = placed.find(
      (entry) => entry.path === destination && (requestedHost === host || requestedHost === alternateHost),
    );
    return { disposition, row };
  };
  const network = fakeNetwork([
    [isToken, referenceTokenIssued('token-1')],
    [
      (seen) => seen.url.pathname.endsWith('/context') && !seen.url.searchParams.has('view'),
      json(200, documented('context.read', 200)),
    ],
    [
      ({ url }) => plainProduct && url.pathname.includes('/products/%2F'),
      () => json(200, documented(PRODUCT_DETAIL, 200, { locale: 'cs-CZ' })),
    ],
    [
      ({ url }) =>
        url.searchParams.has('host') && /\/(?:products\/%2F[^/]+|contents(?:\/%2F[^/]+)?)$/u.test(url.pathname),
      (seen: SeenRequest) => {
        const params = seen.url.searchParams;

        if (addressOutage) {
          return json(503, documented(PRODUCT_DETAIL, 503));
        }
        const path = publicPath(seen.url);
        if (path === '/cs/cs-p/retired') {
          return reply({ _tag: 'GONE' });
        }
        const { disposition, row } = placement(path, params.get('host'));
        if (row === undefined || (row.target.kind === 'PRODUCT' && hiddenIds.has(row.target.productId))) {
          return reply({ _tag: 'UNKNOWN' });
        }
        if (row.target.kind === 'PRODUCT' && row.target.productId === productId && refusedWith !== undefined) {
          return refusedWith === 404 ? reply({ _tag: 'UNKNOWN' }) : json(503, documented(PRODUCT_DETAIL, 503));
        }
        if (row.target.kind === 'PRODUCT_CATEGORY') {
          return reply({ _tag: 'UNKNOWN' });
        }
        const found = {
          _tag: 'FOUND',
          canonicalUrl: `https://${host}${row.path}`,
          disposition,
          host,
          language: row.language,
          path: row.path,
          revision: 1,
        };

        const entries = placed
          .filter((entry) => entry.reference === row.reference && entry.language !== row.language)
          .map(({ language, path: otherPath }) => ({
            host,
            language,
            path: otherPath,
            url: `https://${host}${otherPath}`,
          }));
        const revision = [row.language, ...entries.map(({ language }) => language)].some(
          (language) => language === changedRevisionFor,
        )
          ? 2
          : found.revision;
        if (row.target.kind === 'CONTENT') {
          return reply({
            ...found,
            alternates: { entries, revision, status: alternateStatus },
            content: documented(CONTENT_READ, 200, undefined, {
              ...publishedText(seen),
              contentId: articleId,
              kind: 'ARTICLE',
              language: row.language,
              title: articleTitles.get(row.language) ?? 'Test article',
              useKey: 'about',
            }),
            contentScope: row.target.contentScope,
          });
        }
        if (row.target.kind === 'HOMEPAGE') {
          const homepage = homepageUses.map((useKey) => ({
            content: documented(CONTENT_READ, 200, undefined, {
              ...publishedText(seen),
              language: row.language,
              useKey,
            }),
            contentScope: 'TENANT',
          }));
          return reply({ ...found, alternates: { entries, revision, status: alternateStatus }, entries: homepage });
        }
        const localized = localizedProduct(seen, row.language, row.target.productId);
        if (localized === null) {
          return reply({ _tag: 'UNKNOWN' });
        }
        return reply({
          ...found,
          ...localized,
          alternates: { entries, revision, status: alternateStatus },
          texts: productTexts(seen, row.language),
        });
      },
    ],
    [(seen) => /\/products\/[^/]+$/u.test(seen.url.pathname), (seen: SeenRequest) => detail(seen)],
    // The page asks for one unit; the contract's examples answer for two.
    [
      (seen) => seen.url.pathname.endsWith('/price'),
      (seen: SeenRequest) => {
        const quantity = askedQuantity(seen);
        const price = changedAmount === undefined ? { quantity } : { amount: changedAmount, quantity };
        return json(200, documented('products.price', 200, undefined, { price }));
      },
    ],
    [
      (seen) => seen.url.pathname.endsWith('/availability'),
      (seen: SeenRequest) =>
        json(200, documented('products.availability', 200, undefined, { availability: stockOf(askedQuantity(seen)) })),
    ],
    [
      (seen) => seen.url.pathname.includes('/products/') && seen.url.pathname.includes('/contents/'),
      (seen: SeenRequest) =>
        json(200, documented('contents.product-read', 200, { language: 'cs-CZ' }, publishedText(seen))),
    ],
    [
      (seen) => seen.url.pathname.includes('/contents/'),
      (seen: SeenRequest) =>
        json(
          200,
          documented(CONTENT_READ, 200, undefined, {
            ...publishedText(seen),
            contentId: articleId,
            kind: 'ARTICLE',
            title: articleTitles.get(seen.url.searchParams.get('language') ?? 'cs') ?? 'Test article',
          }),
        ),
    ],
  ]);
  const base = Layer.mergeAll(
    network.layer,
    Layer.succeed(StorefrontConnection, {
      credentials: { clientId: Redacted.make('client'), clientSecret: Redacted.make('secret') },
      profile,
    }),
    Layer.succeed(StorefrontDeployment, {
      credentials: { clientId: Redacted.make('client'), clientSecret: Redacted.make('secret') },
      profile,
    }),
    SecureRandom.layerWebCrypto,
    Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
    Kdf.layerWebCrypto,
    Digest.layerWebCrypto,
    Layer.succeed(StorefrontSecurity, { notFoundFloor: Duration.millis(floorMillis) }),
  );
  const owners = CsrfTokens.layer.pipe(
    Layer.provideMerge(CartRelay.connectionLayer),
    Layer.provideMerge(CheckoutRelay.connectionLayer),
    Layer.provideMerge(PortalSessionRelay.layer),
    Layer.provideMerge(Layer.succeed(PortalAuthEndpoint, { baseUrl: Option.none() })),
    Layer.provideMerge(StorefrontOwnerFacts.layer),
    Layer.provideMerge(D24Reader.layer),
    Layer.provideMerge(CallLimits.layer),
    Layer.provideMerge(StorefrontTokenProvider.layer),
    Layer.provideMerge(base),
  );
  const layer = Layer.mergeAll(
    registryPageLayer.pipe(Layer.orDie),
    hostAdmissionDouble(
      new Map(
        profile.approvedHosts.map(({ host: domain }) => [
          domain,
          Schema.decodeUnknownSync(HostResolutionSchema)({
            binding: { application: identity, bindingRevision: 1, host: domain, state: 'CURRENT' },
            outcome: 'BOUND',
          }),
        ]),
      ),
    ),
    RetailPriceReads.layer,
    mediaDeliveryBlocked,
    categoryPageUnavailable,
  ).pipe(Layer.provideMerge(D24DisclosureGate), Layer.provideMerge(owners));
  /** What the Storefront API was asked, apart from the token: one entry per attempt of a read. */
  const reads = () => network.seen.filter((seen) => !isToken(seen));
  return {
    articlePath: `/cs/cs-c/${ARTICLE_SLUG}`,
    layer,
    network,
    productPath: `/cs/cs-p/${slugOf('cs')}`,
    profile,
    reads,
    server: D24Reader.connectionLayer.pipe(
      Layer.provideMerge(CartRelay.connectionLayer),
      Layer.provideMerge(CheckoutRelay.connectionLayer),
      Layer.provideMerge(PortalSessionRelay.layer),
      Layer.provideMerge(Layer.succeed(PortalAuthEndpoint, { baseUrl: Option.none() })),
      Layer.provideMerge(CsrfTokens.connectionLayer),
      Layer.provideMerge(CallLimits.layer),
      Layer.provideMerge(StorefrontTokenProvider.connectionLayer),
      Layer.provideMerge(base),
    ),
    /** From now on the Storefront API answers the page's own Product with this status. */
    refuseProduct: (status: 404 | 503) => {
      refusedWith = status;
    },
    /** From now on Catalog names the Products this way, Pricing asks this amount and the stock answer is this one. */
    restate: (next: { readonly amount: string; readonly name: string; readonly stock?: 'UNAVAILABLE' }) => {
      changedAmount = next.amount;
      changedStock = next.stock;
      publicName = next.name;
    },
  };
};
