import { expect, it } from 'effect-rstest';

import { StorefrontPriceSchema } from '@app/commerce-storefront-api-contracts/price';
import type {
  StorefrontProductAvailability,
  StorefrontProductsDetailResponse,
} from '@app/commerce-storefront-api-contracts/products';
import { StorefrontDeploymentProfileSchema } from '@app/storefront-foundation/host';
import {
  AvailabilityFacts,
  PriceFacts,
  OwnerIndeterminateError,
  OwnerRateLimitedError,
  OwnerUnavailableError,
} from '@app/storefront-foundation/resolution';
import {
  AlternateUnverifiedError,
  PageRevisionChangedError,
  RenderCapabilityMissingError,
  buildPageView,
  purchaseScopeOf,
  routeRequestOf,
  categoryPageUnavailable,
  coreMediaDelivery,
  MediaDelivery,
  mediaDeliveryBlocked,
} from '@app/storefront-foundation/render';
import { resolveRouteTarget } from '@app/storefront-foundation/routing';
import { storefrontLinksDouble } from '@app/storefront-foundation/testing';
import {
  CanonicalPublicUrlSchema,
  PublicUrlSchema,
  StorefrontPublicOutcomeSchema,
} from '@app/storefront-url-contracts';
import type { StorefrontRouteTarget } from '@app/storefront-url-contracts';
import type { OwnerAnswer, OwnerFactsError } from '@app/storefront-foundation/resolution';
import { RetailPriceReads } from '@app/storefront-foundation/d24';
import { Effect, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import type { PagePresentation } from '@app/storefront-foundation/render';

import { contentWith } from './support/render-fixtures.ts';
import type { WireValue } from './support/render-fixtures.ts';
import {
  application,
  categoryTarget,
  content,
  contentTarget,
  detail,
  disclosed,
  homepageTarget,
  open,
  productRef,
  productTarget,
  recordedOwners,
  requestContext,
  servedFrom,
  storefrontScope,
  tenantScope,
  uuid,
  variantRef,
} from './support/routing-fixtures.ts';

const CATALOG_LOCALES = new Map([
  ['cs', 'cs-CZ'],
  ['en', 'en-GB'],
]);

const profileOf = (codes: readonly string[]) =>
  Schema.decodeUnknownSync(StorefrontDeploymentProfileSchema)({
    application: {
      storefrontAppId: application.storefrontAppId,
      storefrontApplicationId: application.storefrontApplicationId,
      tenantId: application.tenantId,
    },
    approvedHosts: [{ host: 'shop.example.test', origin: 'https://shop.example.test' }],
    contentUses: { homepage: [], product: [{ scope: { kind: 'TENANT' }, useKey: 'product-text' }] },
    d24: {
      apiBaseUrl: 'https://api.example.test/commerce-storefront-api-api',
      channel: 'B2C',
      tokenUrl: 'https://api.example.test/auth/oauth2/token',
    },
    defaultLanguage: 'cs',
    ingress: { hostSource: 'HOST' },
    languages: codes.map((code) => ({
      catalogLocale: CATALOG_LOCALES.get(code) ?? 'de-DE',
      language: code,
      namespaces: { content: `${code}-c`, product: `${code}-p`, productCategory: `${code}-g` },
      preferredHost: 'shop.example.test',
      urlSegment: code,
    })),
    profileVersion: 1,
    queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter: 'variant' },
    reservedPaths: ['/health'],
  });

const profile = profileOf(['cs', 'en']);

const url = (path: string) => CanonicalPublicUrlSchema.make(`https://shop.example.test${path}`);
const presentation = { homeLabel: 'Domů', homeTitle: 'Obchod' };
const context = requestContext();
const unitId = uuid(900);

interface ExactSelection {
  readonly kind: 'EXACT_VARIANT';
  readonly variantRef: ReturnType<typeof variantRef>;
}

const okOutcome = (target: StorefrontRouteTarget, canonical: string, selection?: ExactSelection) => {
  const wire = { application, canonical, language: 'cs', outcome: 'OK', revision: 1, target };
  const decoded = Schema.decodeUnknownSync(StorefrontPublicOutcomeSchema)(
    selection === undefined ? wire : { ...wire, selection },
  );
  if (decoded.outcome !== 'OK') {
    throw new Error('The outcome of a page is OK');
  }
  return decoded;
};

const priced = Effect.succeed(
  disclosed(
    Schema.decodeUnknownSync(StorefrontPriceSchema)({
      amount: '24.90',
      authority: 'DISPLAY_ONLY',
      currencyCode: 'CZK',
      evaluatedAt: '2026-01-15T10:00:00.000Z',
      outcome: 'PRICED',
      quantity: '1',
      taxBasis: 'PRE_TAX',
      unitId,
      variantId: uuid(20),
    }),
  ),
);

const availableAnswer: StorefrontProductAvailability = {
  authority: 'INFORMATIONAL_ONLY',
  outcome: 'INDETERMINATE',
  quantity: '1',
  reservationProof: 'NOT_PROVIDED',
  unitId,
  variantId: uuid(20),
};
const availability = Effect.succeed(disclosed(availableAnswer));

const linksDouble = (entries: Parameters<typeof storefrontLinksDouble>[0]['links'], defaultLanguage: string | null) =>
  defaultLanguage === null
    ? storefrontLinksDouble({ links: entries })
    : storefrontLinksDouble({ defaultLanguage, links: entries });

const links = (
  entries: readonly (readonly [StorefrontRouteTarget, string, string])[],
  defaultLanguage: string | null = 'cs',
) =>
  linksDouble(
    entries.map(([target, language, path]) => ({ language, target, url: url(path) })),
    defaultLanguage,
  );

type Alternates = readonly (readonly [StorefrontRouteTarget, string, string])[];

/** The owners answer as the replies say, every page is public, and purchase facts are the ones of Variant 20. */
const world = (
  alternates: Alternates,
  replies: Parameters<typeof recordedOwners>[0] = {},
  defaultLanguage: string | null = 'cs',
) =>
  Layer.mergeAll(
    recordedOwners({ gate: open, ...replies }).layer,
    links(alternates, defaultLanguage),
    Layer.succeed(PriceFacts, { read: () => priced }),
    Layer.succeed(AvailabilityFacts, { read: () => availability }),
    Digest.layerWebCrypto,
    mediaDeliveryBlocked,
    categoryPageUnavailable,
  );

const productOwner = (facts: ReturnType<typeof detail>) => ({ product: Effect.succeed(disclosed(facts)) });

const build = (
  target: StorefrontRouteTarget,
  canonical: string,
  selection?: ExactSelection,
  deployment: typeof profile = profile,
  words: PagePresentation = presentation,
) =>
  Effect.gen(function* builder() {
    const safe = yield* resolveRouteTarget(routeRequestOf({ context }, target));
    if (safe.outcome !== 'SAFE') {
      return yield* Effect.die(`not safe: ${safe.outcome}`);
    }
    return yield* buildPageView({
      context,
      outcome: okOutcome(target, canonical, selection),
      presentation: words,
      profile: deployment,
      safe,
    });
  });

const product = productTarget(10);
const productPage = '/cs/aku-vrtacka';
const home = [homepageTarget, 'cs', '/cs'] as const;

// C2-F01, F03, F05: the head, the body and the structured data come from one verified value
it.effect('builds a Product page whose head names its own canonical and states no offer', () =>
  Effect.gen(function* page() {
    const view = yield* build(product, `https://shop.example.test${productPage}`).pipe(
      Effect.provide(
        world([home, [product, 'cs', productPage]], productOwner(detail(10, [20, 21], { description: 'Popis' }))),
      ),
    );
    expect(view.kind).toBe('PRODUCT');
    expect(view.heading).toBe('Aku vrtačka');
    expect(view.head.title).toBe('Aku vrtačka');
    expect(view.head.canonical).toBe(`https://shop.example.test${productPage}`);
    expect(view.head.robots).toBe('index,follow');
    expect(view.revision).toBe(1);
    const encoded = JSON.stringify(view.head.jsonLd);
    expect(encoded).toContain('"@type":"Product"');
    expect(encoded).not.toContain('Offer');
    expect(encoded).not.toContain('offers');
    expect(encoded).not.toContain('price');
    expect(view.head.jsonLd.some((entry) => entry['@type'] === 'BreadcrumbList')).toBe(true);
  }),
);

// C2-F04: the Product's own text stays absent when the owner has none; nothing is invented
it.effect('shows a Product with no description and no Variants as exactly that', () =>
  Effect.gen(function* bare() {
    const view = yield* build(product, `https://shop.example.test${productPage}`).pipe(
      Effect.provide(world([[product, 'cs', productPage]], productOwner(detail(10, [])))),
    );
    expect(view.product?.variants).toEqual([]);
    expect(view.product?.description).toBeUndefined();
    expect(view.head.description).toBeUndefined();
    expect(JSON.stringify(view.head.jsonLd)).not.toContain('"description"');
  }),
);

// #1303: the page carries the Variant Axes the per-option selector needs, exactly as the API stated them
it.effect("carries the Variant Axes and each Variant's value on them into the Product page", () =>
  Effect.gen(function* axes() {
    const axisId = uuid(30);
    const oak = 'a'.repeat(64);
    const ash = 'b'.repeat(64);
    const view = yield* build(product, `https://shop.example.test${productPage}`).pipe(
      Effect.provide(
        world(
          [[product, 'cs', productPage]],
          productOwner(
            detail(10, [20, 21], {
              variantAxes: [
                {
                  axisId,
                  label: 'Dřevo',
                  values: [
                    { items: [{ kind: 'controlled', label: 'Dub', valueId: uuid(31) }], key: oak },
                    { items: [{ amount: '42.5', kind: 'measurement', unitId: uuid(32), unitLabel: 'mm' }], key: ash },
                  ],
                },
              ],
              variants: [
                { axisValues: [{ axisId, key: oak }], variantId: uuid(20) },
                { axisValues: [{ axisId, key: ash }], variantId: uuid(21) },
              ],
            }),
          ),
        ),
      ),
    );
    expect(view.product?.variantAxes).toEqual([
      {
        id: axisId,
        label: 'Dřevo',
        values: [
          { items: [{ kind: 'controlled', label: 'Dub', valueId: uuid(31) }], key: oak },
          { items: [{ amount: '42.5', kind: 'measurement', unitId: uuid(32), unitLabel: 'mm' }], key: ash },
        ],
      },
    ]);
    expect(view.product?.variants.map(({ axisValues, id }) => ({ axisValues, id }))).toEqual([
      { axisValues: [{ axisId, key: oak }], id: uuid(20) },
      { axisValues: [{ axisId, key: ash }], id: uuid(21) },
    ]);
  }),
);

it.effect('states no Variant Axes for a Product the API states none for', () =>
  Effect.gen(function* noAxes() {
    const view = yield* build(product, `https://shop.example.test${productPage}`).pipe(
      Effect.provide(world([[product, 'cs', productPage]], productOwner(detail(10, [20])))),
    );
    expect(view.product?.variantAxes).toBeUndefined();
    expect(view.product?.variants.every(({ axisValues }) => axisValues === undefined)).toBe(true);
  }),
);

// C2-F07: the exact Variant of the link is the one preselected in the initial page, with its purchase facts
it.effect('preselects the exact Variant of the link and reads its price as a total before tax', () =>
  Effect.gen(function* exact() {
    const selection: ExactSelection = { kind: 'EXACT_VARIANT', variantRef: variantRef(20) };
    const view = yield* build(product, `https://shop.example.test${productPage}`, selection).pipe(
      Effect.provide(
        world(
          [[product, 'cs', productPage]],
          productOwner(
            detail(10, [20, 21], {
              variants: [{ unitId, unitLabel: 'ks', variantId: uuid(20) }, { variantId: uuid(21) }],
            }),
          ),
        ),
      ),
    );
    expect(view.product?.preselectedVariantId).toBe(uuid(20));
    expect(view.product?.purchase).toMatchObject({
      availability: { kind: 'INDETERMINATE' },
      price: { amount: '24.90', currencyCode: 'CZK', kind: 'PRICED' },
      quantity: '1',
      variantId: uuid(20),
    });
    // The Variant link and the plain page are one canonical address.
    expect(view.head.canonical).toBe(`https://shop.example.test${productPage}`);
  }),
);

// C2-F09, F10: a language is an alternate only when it was verified; x-default only when designated and verified
it.effect('emits reciprocal hreflang only for languages that are public pages, with the designated x-default', () =>
  Effect.gen(function* alternates() {
    const view = yield* build(product, `https://shop.example.test${productPage}`).pipe(
      Effect.provide(
        world(
          [
            [product, 'cs', productPage],
            [product, 'en', '/en/drill'],
          ],
          productOwner(detail(10, [20])),
        ),
      ),
    );
    expect(view.head.alternates).toEqual([
      { href: `https://shop.example.test${productPage}`, hreflang: 'cs' },
      { href: 'https://shop.example.test/en/drill', hreflang: 'en' },
    ]);
    expect(view.head.xDefault).toBe(`https://shop.example.test${productPage}`);
  }),
);

it.effect('has no alternates at all when the page has one language', () =>
  Effect.gen(function* single() {
    const view = yield* build(product, `https://shop.example.test${productPage}`).pipe(
      Effect.provide(world([[product, 'cs', productPage]], productOwner(detail(10, [20])))),
    );
    expect(view.head.alternates).toEqual([]);
    expect(view.head.xDefault).toBeUndefined();
  }),
);

// C2-F02: a page whose address moved since the resolver decided it is not rendered
it.effect('refuses a page whose canonical address or revision is no longer the one decided', () =>
  Effect.gen(function* stale() {
    const moved = yield* build(product, 'https://shop.example.test/cs/old').pipe(
      Effect.provide(world([[product, 'cs', productPage]], productOwner(detail(10, [20])))),
      Effect.flip,
    );
    expect(moved).toBeInstanceOf(PageRevisionChangedError);
    expect(moved).toMatchObject({ reason: 'CANONICAL_CHANGED' });
    const unknown = yield* build(product, `https://shop.example.test${productPage}`).pipe(
      Effect.provide(world([], productOwner(detail(10, [20])))),
      Effect.flip,
    );
    expect(unknown).toMatchObject({ reason: 'NO_ADDRESS' });
  }),
);

// C2-F15..F17: Content of kind ARTICLE has an Article description with only what is published
it.effect('describes an Article with no dates and no author nobody published', () =>
  Effect.gen(function* article() {
    const target = contentTarget(30);
    const page = content(30, { kind: 'ARTICLE', title: 'Jak vrtat' });
    const view = yield* build(target, 'https://shop.example.test/cs/jak-vrtat').pipe(
      Effect.provide(
        world([[target, 'cs', '/cs/jak-vrtat']], { content: Effect.succeed(servedFrom(page, tenantScope)) }),
      ),
    );
    const entry = view.head.jsonLd.find((item) => item['@type'] === 'Article');
    expect(entry).toMatchObject({ '@type': 'Article', headline: 'Jak vrtat', inLanguage: 'cs' });
    const text = JSON.stringify(entry);
    expect(text).not.toContain('author');
    expect(text).not.toContain('datePublished');
    expect(text).not.toContain('dateModified');
    expect(text).not.toContain('image');
    expect(view.head.openGraph?.type).toBe('article');
  }),
);

// #2231, C2-F03: a Product's text is shown only from the scope the deployment asked, never from another one
it.effect('shows the text of a Product only when the scope that served it is the one asked for', () =>
  Effect.gen(function* scoped() {
    const text = content(31, { subject: { productId: uuid(10) }, useKey: 'product-text' });
    const viewFrom = (servedScope: ReturnType<typeof storefrontScope>) =>
      build(product, `https://shop.example.test${productPage}`).pipe(
        Effect.provide(
          world([home, [product, 'cs', productPage]], {
            content: Effect.succeed(servedFrom(text, servedScope)),
            ...productOwner(detail(10, [20])),
          }),
        ),
      );
    expect((yield* viewFrom(tenantScope)).contents).toHaveLength(1);
    expect((yield* viewFrom(storefrontScope())).contents).toHaveLength(0);
  }),
);

// B3-F09, D2-F21: an optional block that is down or not published is absent, and the Product page stands without it
it.effect('keeps a Product page whose optional text is unavailable or not published, and invents none', () =>
  Effect.gen(function* optional() {
    for (const unread of [
      Effect.fail(new OwnerUnavailableError({ reason: 'down' })),
      Effect.succeed({ outcome: 'SELECTED_NOT_PUBLISHED' } as const),
    ]) {
      const built = yield* build(product, `https://shop.example.test${productPage}`).pipe(
        Effect.provide(
          world([home, [product, 'cs', productPage]], { content: unread, ...productOwner(detail(10, [20])) }),
        ),
      );
      expect(built.heading).toBe('Aku vrtačka');
      expect(built.contents).toEqual([]);
    }
  }),
);

// C2-F23, B2-36: a Category page is not invented: the renderer is a port that fails, safely
it.effect('fails safely for a Category page until a renderer exists', () =>
  Effect.gen(function* category() {
    const target = categoryTarget(40);
    const error = yield* build(target, 'https://shop.example.test/cs/naradi').pipe(
      Effect.provide(
        world([[target, 'cs', '/cs/naradi']], {
          category: Effect.succeed(disclosed({ categoryId: uuid(40), language: 'cs', name: 'Nářadí' })),
        }),
      ),
      Effect.flip,
    );
    expect(error).toBeInstanceOf(RenderCapabilityMissingError);
  }),
);

const trilingual = profileOf(['cs', 'en', 'de']);
const threeLanguages: Alternates = [
  [product, 'cs', productPage],
  [product, 'en', '/en/drill'],
  [product, 'de', '/de/bohrer'],
];
const here = `https://shop.example.test${productPage}`;

/** What the Product owner answers, by the language the request is made for. */
const byLanguage =
  (answers: Readonly<Record<string, Effect.Effect<OwnerAnswer<StorefrontProductsDetailResponse>, OwnerFactsError>>>) =>
  ({ context: asked }: { readonly context: { readonly language: string } }) =>
    answers[asked.language] ?? Effect.succeed(disclosed(detail(10, [20])));

// C2-F09, B2-07: a language that has an address but is not a public page now has no hreflang, however the owners say so
it.effect('gives no hreflang to a language whose owner says it is no page, and keeps those that are', () =>
  Effect.gen(function* withdrawn() {
    const view = (
      answers: Parameters<typeof byLanguage>[0],
      gate: NonNullable<NonNullable<Parameters<typeof recordedOwners>[0]>['gate']> = open,
    ) =>
      build(product, here, undefined, trilingual).pipe(
        Effect.provide(world(threeLanguages, { gate, product: byLanguage(answers) })),
      );
    // Control: every language is a page, so all three are alternates (and the designated default is x-default).
    const all = yield* view({});
    expect(all.head.alternates.map(({ hreflang }) => hreflang)).toEqual(['cs', 'de', 'en']);
    expect(all.head.xDefault).toBe(here);
    // English has no translation of the Product (the owner names no Product in it): no hreflang for it.
    const noEnglish = yield* view({ en: Effect.succeed({ outcome: 'LANGUAGE_MISSING' }) });
    expect(noEnglish.head.alternates.map(({ hreflang }) => hreflang)).toEqual(['cs', 'de']);
    // German is hidden from this visitor (the gate says so for that language only): the German address is no alternate.
    const hiddenGerman = yield* view({}, ({ context: asked }) =>
      Effect.succeed(
        asked.language === 'de' ? ({ outcome: 'NOT_DISCLOSED' } as const) : ({ outcome: 'DISCLOSED' } as const),
      ),
    );
    expect(hiddenGerman.head.alternates.map(({ hreflang }) => hreflang)).toEqual(['cs', 'en']);
    // Both withdrawn: the page names no other language and so no set at all, not even itself.
    const alone = yield* view({ en: Effect.succeed({ outcome: 'LANGUAGE_MISSING' }) }, ({ context: asked }) =>
      Effect.succeed(
        asked.language === 'de' ? ({ outcome: 'NOT_DISCLOSED' } as const) : ({ outcome: 'DISCLOSED' } as const),
      ),
    );
    expect(alone.head.alternates).toEqual([]);
    expect(alone.head.xDefault).toBeUndefined();
    expect(JSON.stringify(alone.head)).not.toContain('/en/drill');
    expect(JSON.stringify(alone.head)).not.toContain('/de/bohrer');
  }),
);

// C2-F09, M1: a language whose owner cannot answer is no "no page": the page is not released with a set it could not prove
it.effect('stops the page when a language that has an address cannot be verified, and lists no partial set', () =>
  Effect.gen(function* outage() {
    const failures = [
      [new OwnerUnavailableError({ reason: 'down' }), 'UNAVAILABLE'],
      [new OwnerIndeterminateError({ reason: 'cannot say' }), 'UNAVAILABLE'],
    ] as const;
    for (const [failure, outcome] of failures) {
      const stopped = yield* build(product, here, undefined, trilingual).pipe(
        Effect.provide(world(threeLanguages, { product: byLanguage({ de: Effect.fail(failure) }) })),
        Effect.flip,
      );
      expect(stopped).toBeInstanceOf(AlternateUnverifiedError);
      expect(stopped).toMatchObject({ language: 'de', outcome });
    }
    const limited = yield* build(product, here, undefined, trilingual).pipe(
      Effect.provide(
        world(threeLanguages, {
          product: byLanguage({
            en: Effect.fail(new OwnerRateLimitedError({ reason: 'busy', retryAfterSeconds: 7 })),
          }),
        }),
      ),
      Effect.flip,
    );
    expect(limited).toMatchObject({ language: 'en', outcome: 'RATE_LIMITED', retryAfterSeconds: 7 });
    // The same language, answered, is a page: the control that the failure above is the owner's and nothing else's.
    const answered = yield* build(product, here, undefined, trilingual).pipe(
      Effect.provide(world(threeLanguages, { product: byLanguage({}) })),
    );
    expect(answered.head.alternates).toHaveLength(3);
  }),
);

const view = (defaultLanguage: string | null, answers: Parameters<typeof byLanguage>[0] = {}) =>
  build(product, here, undefined, trilingual).pipe(
    Effect.provide(world(threeLanguages, { product: byLanguage(answers) }, defaultLanguage)),
  );

// C2-F10, B2-08: x-default exists only when the address store designates one and it is a verified alternate
it.effect('gives no x-default unless the store designates a default language whose page is verified', () =>
  Effect.gen(function* designated() {
    // The deployment states a default language, but the store designates none: nothing designates x-default.
    expect((yield* view(null)).head.xDefault).toBeUndefined();
    expect((yield* view(null)).head.alternates).toHaveLength(3);
    // Designated and verified: its address.
    expect((yield* view('en')).head.xDefault).toBe('https://shop.example.test/en/drill');
    // Designated but it is no page now: no x-default is made from an address that was not proven.
    const dropped = yield* view('de', { de: Effect.succeed({ outcome: 'LANGUAGE_MISSING' }) });
    expect(dropped.head.alternates.map(({ hreflang }) => hreflang)).toEqual(['cs', 'en']);
    expect(dropped.head.xDefault).toBeUndefined();
  }),
);

const words = (text: string) => ({ text, type: 'text' as const });
const toProduct = (n: number, text: string) => ({
  link: { target: { productRef: productRef(n), type: 'product', verification: 'NOT_VERIFIED_BY_CONTENT' }, text },
  type: 'link' as const,
});
const comparison = (rows: readonly (readonly [string, string, number])[]) => ({
  blockId: 'compare',
  caption: [words('Srovnání')],
  columns: [{ header: 'Příkon', key: 'power', subjects: [] }],
  rows: rows.map(([rowId, label, power]) => ({
    cells: { power: [words(String(power))] },
    label,
    rowId,
    subjects: [productRef(rowId === 'p2' ? 11 : 10)],
  })),
  subjects: [],
  type: 'comparisonTable' as const,
});

const guide = (blocks: readonly WireValue[]) =>
  servedFrom(
    contentWith(31, {
      blocks,
      seo: {
        entries: [{ field: 'description', subjects: [], text: 'Srovnání vrtaček' }],
        publisher: { subjects: [] },
      },
      subject: { productId: uuid(10) },
      useKey: 'product-text',
    }),
    tenantScope,
  );

const renderedGuide = (blocks: readonly WireValue[]) =>
  build(product, `https://shop.example.test${productPage}`).pipe(
    Effect.provide(
      world(
        [
          home,
          [product, 'cs', productPage],
          [productTarget(11), 'cs', '/cs/tajna-p2'],
          [productTarget(12), 'cs', '/cs/zrcadlo-p3'],
        ],
        {
          content: Effect.succeed(guide(blocks)),
          gate: ({ target }) =>
            Effect.succeed(
              target.kind === 'PRODUCT' && target.productRef.resourceId === uuid(11)
                ? ({ outcome: 'NOT_DISCLOSED' } as const)
                : ({ outcome: 'DISCLOSED' } as const),
            ),
          ...productOwner(detail(10, [20])),
        },
      ),
    ),
  );

// C2-F17, F26, AC10, B2-14: nothing of a Product the visitor may not know is on the page: not as text, not as an address
it.effect(
  'shows nothing of a withheld Product P2 in a comparison, its link or the shared data, and shows P1 beside it',
  () =>
    Effect.gen(function* withheld() {
      const secret = 'Tajný model P2';
      const link = {
        blockId: 'see',
        spans: [words('Viz '), toProduct(11, 'další model'), words(' a '), toProduct(12, 'Zrcadlo P3')],
        subjects: [],
        type: 'paragraph' as const,
      };
      const p1 = ['p1', 'Aku vrtačka', 800] as const;
      const p2 = ['p2', secret, 900] as const;
      // The owner withheld the P2 row (D24, content withholding): the renderer draws what it is given, and only that.
      const kept = yield* renderedGuide([comparison([p1]), link]);
      const everything = JSON.stringify(kept);
      for (const leak of [secret, 'tajna-p2', uuid(11), 'Tajný']) {
        expect(everything).not.toContain(leak);
      }
      expect(kept.head.description).toBe('Srovnání vrtaček');
      // The link to the hidden P2 is the editor's words and nothing more (no address, though the store has one); P3 is a link.
      expect(everything).toContain('další model');
      expect(everything).toContain('/cs/zrcadlo-p3');
      // Control, so that this proves something: a text the owner did not withhold from is shown as it was given.
      const unwithheld = yield* renderedGuide([comparison([p1, p2])]);
      expect(JSON.stringify(unwithheld)).toContain(secret);
    }),
);

const toExternal = (address: string, text: string) => ({
  link: { target: { type: 'external', url: address, usable: true }, text },
  type: 'link' as const,
});

const withLink = (address: string) =>
  servedFrom(
    contentWith(31, {
      blocks: [{ blockId: 'ext', spans: [toExternal(address, 'externí odkaz')], subjects: [], type: 'paragraph' }],
      subject: { productId: uuid(10) },
      useKey: 'product-text',
    }),
    tenantScope,
  );

const renderedLink = (address: string) =>
  build(product, `https://shop.example.test${productPage}`).pipe(
    Effect.provide(
      world([home, [product, 'cs', productPage]], {
        content: Effect.sync(() => withLink(address)),
        ...productOwner(detail(10, [20])),
      }),
    ),
  );

// C2-F18, m7: an external link of editorial content is an absolute http(s), mailto or tel address: the owner's contract
// refuses any other scheme or a relative address when the content is read, and the renderer links nothing else
it.effect('links an external http(s) address, and the contract refuses any other when the content is read', () =>
  Effect.gen(function* external() {
    expect(JSON.stringify(yield* renderedLink('https://example.org/a'))).toContain('"href":"https://example.org/a"');
    expect(JSON.stringify(yield* renderedLink('http://example.org/b'))).toContain('"href":"http://example.org/b"');
    for (const refused of ['/cs/aku-vrtacka', '//example.org/c', 'data:text/html,x']) {
      expect(() => withLink(refused), refused).toThrow();
    }
  }),
);

// B2-15: an external domain the Tenant no longer approves is judged unusable at the read, and no address is emitted
it.effect('emits no address of an external link that is no longer approved, and keeps its words', () =>
  Effect.gen(function* revoked() {
    const text = contentWith(31, {
      blocks: [
        {
          blockId: 'ext',
          spans: [{ link: { target: { type: 'external', usable: false }, text: 'odvolaný odkaz' }, type: 'link' }],
          subjects: [],
          type: 'paragraph',
        },
      ],
      subject: { productId: uuid(10) },
      useKey: 'product-text',
    });
    const built = yield* build(product, `https://shop.example.test${productPage}`).pipe(
      Effect.provide(
        world([home, [product, 'cs', productPage]], {
          content: Effect.succeed(servedFrom(text, tenantScope)),
          ...productOwner(detail(10, [20])),
        }),
      ),
    );
    const published = JSON.stringify(built.contents);
    expect(published).toContain('odvolaný odkaz');
    expect(published).not.toContain('"href"');
  }),
);

// AC6, B2-16: a withdrawn or unpublished page is not shown, and no text read before it stands in
it.effect('shows no Content page once its selection is withdrawn or not published, whatever was read before', () =>
  Effect.gen(function* withdrawn() {
    const target = contentTarget(30);
    const published = servedFrom(content(30, { title: 'Jak vrtat' }), tenantScope);
    let answer: 'PUBLISHED' | 'SELECTED_NOT_PUBLISHED' | 'SELECTED_WITHDRAWN' = 'PUBLISHED';
    const owners = world([[target, 'cs', '/cs/jak-vrtat']], {
      content: Effect.suspend(() => Effect.succeed(answer === 'PUBLISHED' ? published : { outcome: answer })),
    });
    const shown = yield* build(target, 'https://shop.example.test/cs/jak-vrtat').pipe(Effect.provide(owners));
    expect(shown.heading).toBe('Jak vrtat');
    for (const outcome of ['SELECTED_WITHDRAWN', 'SELECTED_NOT_PUBLISHED'] as const) {
      answer = outcome;
      const resolved = yield* resolveRouteTarget(routeRequestOf({ context }, target)).pipe(Effect.provide(owners));
      expect(resolved.outcome).not.toBe('SAFE');
      expect(JSON.stringify(resolved)).not.toContain('Jak vrtat');
    }
  }),
);

// m4: a page in a language the application has no words for states no step of a path in another language
it.effect(
  'writes no breadcrumb, visible or structured, in a language the application has no word for the first step in',
  () =>
    Effect.gen(function* unworded() {
      const owners = world([home, [product, 'cs', productPage]], productOwner(detail(10, [20])));
      const said = yield* build(product, `https://shop.example.test${productPage}`).pipe(Effect.provide(owners));
      expect(said.breadcrumb.map(({ name }) => name)).toEqual(['Domů', 'Aku vrtačka']);
      const silent = yield* build(product, `https://shop.example.test${productPage}`, undefined, profile, {
        homeTitle: 'Obchod',
      }).pipe(Effect.provide(owners));
      expect(silent.breadcrumb).toEqual([]);
      expect(silent.head.jsonLd.some((entry) => entry['@type'] === 'BreadcrumbList')).toBe(false);
      expect(silent.head.jsonLd.some((entry) => entry['@type'] === 'Product')).toBe(true);
    }),
);

/** The price and availability ports of a page, counting each read: a read that must not be made stays at zero. */
const countedPurchase = Effect.gen(function* counters() {
  const prices = yield* Ref.make(0);
  const availabilities = yield* Ref.make(0);
  const retail = yield* Ref.make(0);
  const layer = Layer.mergeAll(
    Layer.succeed(PriceFacts, {
      read: () =>
        Effect.andThen(
          Ref.update(prices, (n) => n + 1),
          priced,
        ),
    }),
    Layer.succeed(AvailabilityFacts, {
      read: () =>
        Effect.andThen(
          Ref.update(availabilities, (n) => n + 1),
          availability,
        ),
    }),
    Layer.succeed(RetailPriceReads, {
      read: () =>
        Effect.andThen(
          Ref.update(retail, (n) => n + 1),
          Effect.succeed({
            facts: Schema.decodeUnknownSync(StorefrontPriceSchema)({
              amount: '19.90',
              authority: 'DISPLAY_ONLY',
              currencyCode: 'CZK',
              evaluatedAt: '2026-01-15T10:00:00.000Z',
              outcome: 'PRICED',
              quantity: '1',
              taxBasis: 'PRE_TAX',
              unitId,
              variantId: uuid(20),
            }),
            outcome: 'DISCLOSED' as const,
          }),
        ),
    }),
  );
  return { availabilities, layer, prices, retail };
});

const exact: ExactSelection = { kind: 'EXACT_VARIANT', variantRef: variantRef(20) };

// P2, P10: a Product with no active Variant, or a Variant with no unit, makes no price and no availability request
it.effect('asks for no price and no availability when the Product lists no Variant or the Variant has no unit', () =>
  Effect.gen(function* silent() {
    const counted = yield* countedPurchase;
    const owners = Layer.mergeAll(world([[product, 'cs', productPage]], productOwner(detail(10, []))), counted.layer);
    const empty = yield* build(product, `https://shop.example.test${productPage}`, exact).pipe(Effect.provide(owners));
    expect(empty.product?.variants).toEqual([]);
    expect(empty.product?.purchase).toBeUndefined();
    const unitless = Layer.mergeAll(
      world([[product, 'cs', productPage]], productOwner(detail(10, [20], { variants: [{ variantId: uuid(20) }] }))),
      counted.layer,
    );
    const noUnit = yield* build(product, `https://shop.example.test${productPage}`, exact).pipe(
      Effect.provide(unitless),
    );
    expect(noUnit.product?.purchase).toBeUndefined();
    expect(noUnit.product?.preselectedVariantId).toBe(uuid(20));
    expect(yield* Ref.get(counted.prices)).toBe(0);
    expect(yield* Ref.get(counted.availabilities)).toBe(0);
    // Without a link naming a Variant there is no purchase to ask about either, and the page is still a page.
    const named = Layer.mergeAll(
      world(
        [[product, 'cs', productPage]],
        productOwner(detail(10, [20], { variants: [{ unitId, unitLabel: 'ks', variantId: uuid(20) }] })),
      ),
      counted.layer,
    );
    const plain = yield* build(product, `https://shop.example.test${productPage}`).pipe(Effect.provide(named));
    expect(plain.product?.purchase).toBeUndefined();
    expect(plain.product?.purchaseScope).toBe(
      yield* purchaseScopeOf({ context }).pipe(Effect.provide(Digest.layerWebCrypto)),
    );
    expect(yield* Ref.get(counted.prices)).toBe(0);
  }),
);

// P4, P8: a signed-in visitor's page carries their Retail price only, no public one, no Offer, no secret
it.effect(
  'reads a signed-in visitor’s purchase from the Retail owner alone and puts no session, profile or Offer in the page',
  () =>
    Effect.gen(function* signedIn() {
      const counted = yield* countedPurchase;
      const owners = Layer.mergeAll(
        world(
          [[product, 'cs', productPage]],
          productOwner(detail(10, [20], { variants: [{ unitId, unitLabel: 'ks', variantId: uuid(20) }] })),
        ),
        counted.layer,
      );
      const secret = 'retail-session-reference';
      const profileId = uuid(777);
      const customerSession = Redacted.make(secret);
      const page = yield* Effect.gen(function* signedInPage() {
        const safe = yield* resolveRouteTarget(routeRequestOf({ context, customerSession }, product));
        if (safe.outcome !== 'SAFE') {
          return yield* Effect.die('not safe');
        }
        return yield* buildPageView({
          context,
          customerSession,
          outcome: okOutcome(product, `https://shop.example.test${productPage}`, exact),
          presentation,
          profile,
          retailProfileId: profileId,
          safe,
        });
      }).pipe(Effect.provide(owners));
      expect(page.product?.purchase?.price).toEqual({ amount: '19.90', currencyCode: 'CZK', kind: 'PRICED' });
      const scope = yield* purchaseScopeOf({ context, customerSession, retailProfileId: profileId }).pipe(
        Effect.provide(Digest.layerWebCrypto),
      );
      expect(page.product?.purchaseScope).toBe(scope);
      expect(page.product?.purchase?.scope).toBe(scope);
      expect(yield* Ref.get(counted.retail)).toBe(1);
      expect(yield* Ref.get(counted.prices)).toBe(0);
      const written = JSON.stringify(page);
      expect(written).not.toContain(secret);
      expect(written).not.toContain(profileId);
      expect(JSON.stringify(page.head.jsonLd)).not.toMatch(/Offer|offers|price/u);
    }),
);

const placed = (blockId: string, asset: number, publicId?: string): WireValue => {
  const block = {
    assetRef: {
      moduleId: 'core.media',
      resourceId: uuid(asset),
      resourceType: 'core.media.asset',
      tenantId: application.tenantId,
    },
    blockId,
    purpose: 'Ilustrace',
    subjects: [],
    type: 'mediaPlacement',
  };
  return publicId === undefined ? block : { ...block, publicId };
};

const mediaTarget = contentTarget(30);

const mediaPage = (blocks: readonly WireValue[], delivery: Layer.Layer<MediaDelivery>) =>
  build(mediaTarget, 'https://shop.example.test/cs/obrazky').pipe(
    Effect.provide(
      // Merged after the world, so this delivery is the one the page asks.
      Layer.merge(
        world([[mediaTarget, 'cs', '/cs/obrazky']], {
          content: Effect.succeed(servedFrom(contentWith(30, { blocks }), tenantScope)),
        }),
        delivery,
      ),
    ),
  );

const mediaStates = (built: Effect.Success<ReturnType<typeof mediaPage>>) =>
  built.contents.flatMap(({ blocks }) =>
    blocks.flatMap((block) => (block.kind === 'mediaPlacement' ? [block.media] : [])),
  );

// #2293: only the id of a public-use grant addresses bytes, below the base the deployment states
it.effect('delivers a placed image under its public id, and blocks one that has none', () =>
  Effect.gen(function* delivered() {
    const blocks = [placed('a', 70, uuid(80)), placed('b', 71), placed('c', 70)];
    const base = Schema.decodeSync(PublicUrlSchema)('https://api.example.test/shell-super-app-api/');
    const shown = yield* mediaPage(blocks, coreMediaDelivery(Option.some(base)));
    const src = `https://api.example.test/shell-super-app-api/core/media/public/${uuid(80)}`;
    expect(mediaStates(shown)).toEqual([
      { kind: 'DELIVERED', src },
      { kind: 'BLOCKED_UPSTREAM' },
      { kind: 'DELIVERED', src },
    ]);
    const unstated = yield* mediaPage(blocks, coreMediaDelivery(Option.none()));
    expect(new Set(mediaStates(unstated).map(({ kind }) => kind))).toEqual(new Set(['BLOCKED_UPSTREAM']));
  }),
);

it.effect('asks about each placed asset once, and about no more than a hundred', () =>
  Effect.gen(function* bounded() {
    const asked: string[] = [];
    const recording = Layer.succeed(MediaDelivery, {
      stateOf: ({ assetId }) =>
        Effect.sync(() => {
          asked.push(assetId);
          return { kind: 'BLOCKED_UPSTREAM' as const };
        }),
    });
    const blocks = Array.from({ length: 101 }, (_, index) => placed(`m${index}`, 1000 + index));
    yield* mediaPage([...blocks, placed('again', 1000)], recording);
    expect(asked).toHaveLength(100);
    expect(new Set(asked).size).toBe(100);
  }),
);
