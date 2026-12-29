import { CustomerProductDetailRequestSchema } from '@app/catalog-customer-product-contracts/customer-product-detail';
import { CustomerProductPageRequestSchema } from '@app/catalog-customer-product-contracts/customer-product-page';
import { PublishedContentRequestSchema } from '@app/content-contracts/published-content';
import { targetOfContext } from '@app/content-contracts/scope';
import { NodeCrypto } from '@effect/platform-node';
import { FetchHttpClient } from 'effect/http';
import { ResourceServices, readArticle, readProductDetail, readHomepage } from '../../api/application/read-page.ts';
import { Effect, Layer, Predicate, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { purchaseOwner, variantId, unitId, unmeasuredVariantId } from './localized-purchase-owner.ts';
import { client, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners } from './storefront-wire-edge.ts';

const storefrontApplicationId = '44444444-4444-4444-8444-444444444444';

const bound = (overrides: Record<string, Schema.Json> = {}) => ({
  hosts: [
    { host: 'obchod.example.cz', revision: 3, state: 'CURRENT' },
    { host: 'a.example.cz', revision: 1, state: 'CURRENT' },
    { host: 'stary.example.cz', revision: 2, state: 'RELEASED' },
  ],
  lifecycle: 'ACTIVE',
  outcome: 'BOUND',
  storefrontAppId: client.storefrontAppId,
  storefrontApplicationId,
  tenantId: client.tenantId,
  ...overrides,
});

const registryAnswering =
  (answer: Schema.Json): Owners =>
  (request) => {
    if (request.pathname.endsWith('/reads/market-bootstrap-resolution')) {
      const tuple = {
        channel: 'B2C',
        marketRef: { resourceId: client.tenantId },
        sellingLegalEntityRef: { resourceId: client.sellingLegalEntityId },
      };
      return json(200, {
        eligibleMarketResponse: { outcome: 'ELIGIBLE_MARKET_TUPLES', tuples: [tuple] },
        marketResolution: { outcome: 'MARKET_RESOLVED', selectedTuple: tuple, selectionSource: 'SOLE_ELIGIBLE' },
      });
    }
    return request.pathname.endsWith('/reads/storefront-application-hosts') ? json(200, answer) : undefined;
  };

const registryDown: Owners = (request) =>
  request.pathname.endsWith('/reads/storefront-application-hosts')
    ? json(503, {
        _tag: 'StorefrontApplicationHostsUnavailableProblem',
        detail: 'unavailable',
        retryable: true,
        status: 503,
        title: 'unavailable',
        type: 'https://ontos.dev/problems/owner',
      })
    : undefined;

const productAt = (path: string, host = 'obchod.example.cz') => `/products/${encodeURIComponent(path)}?host=${host}`;
const articleAt = (path: string, host = 'obchod.example.cz') => `/contents/${encodeURIComponent(path)}?host=${host}`;
const contentsAt = (path: string) => `/contents?host=obchod.example.cz&path=${encodeURIComponent(path)}`;
const readHome = { channel: 'B2C', method: 'GET', path: contentsAt('/cs') } as const;
const decodeResource = Schema.decodeUnknownSync(
  Schema.Struct({
    _tag: Schema.Literals(['FOUND', 'UNKNOWN', 'GONE', 'REDIRECT']),
    context: Schema.Struct({ channel: Schema.Literal('B2C') }),
    hostRevision: Schema.Int,
    indexable: Schema.Boolean,
  }),
);
const decodeLocation = Schema.decodeUnknownSync(
  Schema.Struct({
    canonicalUrl: Schema.String,
    disposition: Schema.String,
    host: Schema.String,
    language: Schema.String,
    path: Schema.String,
    revision: Schema.Int,
  }),
);

/** Check the raw HTTP shape before any SDK decoding can synthesize internal routing fields. */
const resourceOf = (text: string) => {
  const response = decodeJson(text);
  for (const key of [
    'binding',
    'hosts',
    'routing',
    'languages',
    'bindingSnapshot',
    'storefrontApplicationId',
    'storefrontAppId',
    'tenantId',
    'page',
    'target',
  ]) {
    expect(response).not.toHaveProperty(key);
  }
  const resource = decodeResource(response);
  if (Predicate.isTagged(resource, 'FOUND') || Predicate.isTagged(resource, 'REDIRECT')) {
    decodeLocation(response);
  }
  const payloads = ['content', 'entries', 'product'].filter((key) => Predicate.hasProperty(response, key));
  if (Predicate.isTagged(resource, 'FOUND')) {
    expect(response).toHaveProperty('alternates');
    expect(payloads).toHaveLength(1);
    if (Predicate.hasProperty(response, 'entries')) {
      expect(response).not.toHaveProperty('texts');
    }
  } else {
    expect(payloads).toStrictEqual([]);
  }
  return response;
};
const decodeCode = Schema.decodeUnknownSync(
  Schema.Struct({ code: Schema.String, storefrontLifecycle: Schema.optionalKey(Schema.String) }),
);
const codeOf = (text: string) => decodeCode(decodeJson(text)).code;
const lifecycleOf = (text: string) => decodeCode(decodeJson(text)).storefrontLifecycle;

describe('Localized resource authorization', () => {
  it.live('retires discovery, generic page and issuance paths', () =>
    Effect.gen(function* retired() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryDown);
      for (const path of [
        '/product-details',
        '/articles',
        '/homepage',
        '/pages',
        '/host-bindings',
        '/addresses',
        '/guest-sessions',
      ]) {
        const response = yield* wire.send({ ...readHome, method: path === '/guest-sessions' ? 'POST' : 'GET', path });
        expect(response.status).toBe(404);
      }
      expect(wire.calls).toStrictEqual([]);
    }),
  );
  it.live('answers an application that does not serve as not Current, and an unreadable Registry as unavailable', () =>
    Effect.gen(function* outcomes() {
      const cases = [
        [bound({ lifecycle: 'SUSPENDED' }), 403, 'STOREFRONT_NOT_CURRENT', 'SUSPENDED'],
        [bound({ lifecycle: 'RETIRED' }), 403, 'STOREFRONT_NOT_CURRENT', 'RETIRED'],
        [bound({ lifecycle: 'DRAFT' }), 403, 'STOREFRONT_NOT_CURRENT', 'DRAFT'],
        [bound({ lifecycle: 'NOT_EFFECTIVE' }), 403, 'STOREFRONT_NOT_CURRENT', 'NOT_EFFECTIVE'],
        [{ outcome: 'NOT_BOUND' }, 403, 'STOREFRONT_NOT_CURRENT', undefined],
        [{ outcome: 'UNAVAILABLE', retryable: true }, 503, 'AUTHORIZATION_UNAVAILABLE', undefined],
      ] as const;
      for (const [answer, status, code, lifecycle] of cases) {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryAnswering(answer));
        const sent = yield* wire.send(readHome);
        expect([JSON.stringify(answer), sent.status, codeOf(sent.text), lifecycleOf(sent.text)]).toStrictEqual([
          JSON.stringify(answer),
          status,
          code,
          lifecycle,
        ]);
      }
    }),
  );

  it.live('never relays an answer about another Tenant or application than the verified token', () =>
    Effect.gen(function* foreign() {
      for (const answer of [
        bound({ tenantId: '50000000-0000-4000-8000-000000000002' }),
        bound({ storefrontAppId: 'shop-b' }),
      ]) {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryAnswering(answer));
        const sent = yield* wire.send(readHome);
        expect([sent.status, codeOf(sent.text)]).toStrictEqual([503, 'AUTHORIZATION_UNAVAILABLE']);
        expect(sent.text).not.toContain('obchod.example.cz');
      }
    }),
  );

  it.live('answers a Registry outage and an owner refusal as typed failures, never as an empty list', () =>
    Effect.gen(function* outage() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryDown);
      const sent = yield* wire.send(readHome);
      expect(sent.status).toBe(503);
      expect(sent.text).not.toContain('"hosts"');
    }),
  );
});

const productId = '33333333-3333-4333-8333-333333333333';
const absentId = '00000000-0000-4000-8000-000000000000';
const decodeNote = Schema.decodeUnknownSync(PublishedContentRequestSchema);
const product = { kind: 'PRODUCT', productId };
const content = { contentId: productId, contentScope: 'TENANT', kind: 'CONTENT', useKey: 'about-us' };
const route = {
  catalogLocale: 'cs-CZ',
  enabled: true,
  language: 'cs',
  namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
  preferredHost: 'obchod.example.cz',
  urlSegment: 'cs',
};

const ownerUnavailable = (tag: string) =>
  json(503, {
    _tag: tag,
    detail: 'unavailable',
    retryable: true,
    status: 503,
    title: 'unavailable',
    type: 'https://ontos.dev/problems/owner',
  });

// Fifty-one named products force both Assortment visibility batches on each Content read.
const scopedPage = (language: string) => {
  const { tenantId } = client;
  const ref = (resourceType: string) => ({
    moduleId: 'commerce.content',
    resourceId: productId,
    resourceType: `commerce.content.${resourceType}`,
    tenantId,
  });
  const subject = {
    moduleId: 'commerce.catalog',
    resourceId: productId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  };
  return {
    blocks: Array.from({ length: 51 }, (_, index) => ({
      blockId: `block-${index}`,
      spans: [{ text: 'description', type: 'text' }],
      subjects: [{ ...subject, resourceId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}` }],
      type: 'paragraph',
    })),
    catalogVerification: 'NOT_VERIFIED_BY_CONTENT',
    changePosition: 42,
    contentRef: ref('content'),
    dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
    kind: 'PAGE',
    language,
    matchedTarget: { kind: 'TENANT' },
    outcome: 'PUBLISHED',
    revisionRef: ref('content-revision'),
    scope: { kind: 'TENANT' },
    subject,
    title: 'Page',
    titleSubjects: [],
    use: { subject, useKey: 'about-us' },
    variantRef: ref('content-variant'),
  };
};

const allLanguages = ['de', 'en', 'fr', 'it', 'pl', 'sk', 'es', 'pt'];
const assigned = allLanguages.map((language) => ({
  host: route.preferredHost,
  language,
  path: `/${language}/page`,
}));
const scopedPageOwner: Owners = (request) => {
  if (request.pathname.endsWith('/reads/storefront-product-visibility')) {
    return json(200, { channel: 'B2C', marketId: client.tenantId, outcome: 'DISCLOSABLE' });
  }
  if (request.pathname.endsWith('/reads/customer-product-detail')) {
    const { locale, productId: asked } = Schema.decodeUnknownSync(CustomerProductDetailRequestSchema)(request.body);
    return json(200, { locale, name: 'Test', productId: asked, translationStatus: 'PRESENT', variants: [] });
  }
  if (request.pathname.endsWith('/reads/storefront-product-listing')) {
    return json(200, { channel: 'B2C', disclosableProductIds: [], marketId: client.tenantId, outcome: 'EVALUATED' });
  }
  if (request.pathname.endsWith('/reads/published-content')) {
    const { expectedContentRef, language } = decodeNote(request.body);
    if (expectedContentRef?.resourceId === absentId) {
      return json(200, { changePosition: 4, outcome: 'NOT_FOUND' });
    }
    return json(200, scopedPage(language));
  }
  const routing = {
    indexable: true,
    languages: [route, ...allLanguages.map((language) => ({ ...route, language, urlSegment: language }))],
  };
  const address = {
    _tag: 'FOUND',
    alternates: assigned,
    disposition: 'CANONICAL',
    host: route.preferredHost,
    path: '/cs/page',
    revision: 7,
    target: { ...content, productId },
  };
  return registryAnswering(bound({ address, routing }))(request);
};

describe('address disclosure on the public wire', () => {
  it.live('rejects missing hosts and ambiguous combinations of public paths and legacy selectors', () =>
    Effect.gen(function* wrongSelector() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryDown);
      for (const path of [
        '/products/%2Fcs%2Fprodukt%2Fitem?locale=cs-CZ',
        '/contents/%2Fcs%2Fpage?language=cs',
        '/contents?path=%2Fcs',
        '/contents?host=obchod.example.cz',
        `${contentsAt('/cs')}&language=cs`,
        `${productAt('/cs/produkt/item')}&language=cs`,
        `/products/${productId}?host=obchod.example.cz`,
        `/products/${productId}?host=obchod.example.cz&locale=cs-CZ`,
        '/contents/about-us?host=obchod.example.cz&language=cs',
        `${productAt('/cs/produkt/item')}&locale=cs-CZ`,
        `${articleAt('/cs/page')}&language=cs`,
        `${contentsAt('/cs')}&limit=10`,
      ]) {
        const sent = yield* wire.send({ ...readHome, path });
        expect(sent.status, path).toBe(400);
      }
      expect(wire.calls).toStrictEqual([]);
    }),
  );

  it.live('uses the same three reads when the caller already knows the identity and language', () =>
    Effect.gen(function* knownTargets() {
      for (const [path, target, reference] of [
        [`/products/${productId}?host=obchod.example.cz&language=cs`, product, `product:${productId}`],
        [
          `/contents/about-us?host=obchod.example.cz&language=cs&contentId=${productId}&contentScope=TENANT`,
          content,
          `content:${productId}/about-us/tenant`,
        ],
        ['/contents?host=obchod.example.cz&language=cs', { kind: 'HOMEPAGE' }, 'homepage'],
      ] as const) {
        const address = {
          _tag: 'FOUND',
          alternates: [],
          disposition: 'CANONICAL',
          host: route.preferredHost,
          path: '/cs/known',
          revision: 7,
          target,
        };
        const owners: Owners = (request) => {
          if (request.pathname.endsWith('/reads/storefront-application-hosts')) {
            return json(200, bound({ address, routing: { indexable: true, languages: [route] } }));
          }
          if (request.pathname.endsWith('/reads/published-content')) {
            const { subject: _subject, ...page } = scopedPage('cs');
            return json(200, { ...page, blocks: [], use: { useKey: 'about-us' } });
          }
          return scopedPageOwner(request);
        };
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const answer = yield* wire.send({ ...readHome, path });
        expect(answer.status, answer.text).toBe(200);
        const resource = resourceOf(answer.text);
        expect(resource).toMatchObject({
          canonicalUrl: 'https://obchod.example.cz/cs/known',
          language: 'cs',
        });
        if (target.kind === 'PRODUCT') {
          expect(resource).toMatchObject({ product: { productId } });
        } else if (target.kind === 'CONTENT') {
          expect(resource).toMatchObject({
            content: { contentId: productId, useKey: 'about-us' },
            contentScope: 'TENANT',
          });
          expect(resource).not.toHaveProperty('productId');
        } else {
          expect(resource).toHaveProperty('entries', []);
        }
        const lookups = wire.calls.filter(({ body }) => Predicate.hasProperty(body, 'lookup'));
        expect(lookups).toHaveLength(1);
        expect(lookups[0]?.body).toMatchObject({ lookup: { language: 'cs', selector: { _tag: 'TARGET', reference } } });
      }
    }),
  );

  it.live('rejects a quantity without an exact variant before contacting owners', () =>
    Effect.gen(function* missingVariant() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryDown);
      for (const hint of ['', `&hintVariantId=${variantId}`]) {
        const sent = yield* wire.send({
          ...readHome,
          path: `${productAt('/cs/produkt/item')}&quantity=1${hint}`,
        });
        expect(sent.status, sent.text).toBe(400);
        expect(codeOf(sent.text)).toBe('REQUEST_INVALID');
      }
      expect(wire.calls).toStrictEqual([]);
    }),
  );

  it.live('never returns another resource kind through a localized read', () =>
    Effect.gen(function* wrongKind() {
      const homepage = { kind: 'HOMEPAGE' };
      for (const [endpoint, target] of [
        [productAt, content],
        [productAt, homepage],
        [articleAt, product],
        [articleAt, homepage],
        [contentsAt, product],
        [contentsAt, content],
      ] as const) {
        const address = {
          _tag: 'FOUND',
          alternates: [],
          disposition: 'CANONICAL',
          host: route.preferredHost,
          path: '/cs/alias',
          revision: 7,
          target,
        };
        const owners: Owners = (request) =>
          request.pathname.endsWith('/reads/storefront-application-hosts')
            ? json(200, bound({ address, routing: { indexable: true, languages: [route] } }))
            : scopedPageOwner(request);
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const answer = yield* wire.send({ ...readHome, path: endpoint('/cs/alias') });
        expect(answer.status, answer.text).toBe(200);
        expect(Predicate.isTagged(resourceOf(answer.text), 'UNKNOWN')).toBe(true);
        expect(answer.text).not.toContain(productId);
      }
    }),
  );

  it.live('measures all 49 owner attempts and discards an incomplete set one attempt below the cap', () =>
    Effect.gen(function* maximum() {
      for (const addressAttempts of [49, 48]) {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, scopedPageOwner, { addressAttempts });
        const answer = yield* wire.send({ ...readHome, path: articleAt('/cs/page') });
        expect(answer.status, answer.text).toBe(200);
        expect(resourceOf(answer.text)).toMatchObject({
          alternates: {
            entries: addressAttempts === 49 ? assigned : [],
            revision: 7,
            status: addressAttempts === 49 ? 'COMPLETE' : 'LIMIT_REACHED',
          },
          contentScope: 'TENANT',
          path: '/cs/page',
          productId,
        });
        expect(wire.delegations).toHaveLength(addressAttempts);
      }
    }),
  );

  it.live('does not probe an unbounded inventory or publish its first languages', () =>
    Effect.gen(function* overflow() {
      const languages = ['de', 'en', 'fr', 'it', 'pl', 'sk', 'es', 'pt', 'nl'];
      const alternates = languages.map((language) => ({ host: route.preferredHost, language, path: `/${language}` }));
      const routing = {
        indexable: true,
        languages: [route, ...languages.map((language) => ({ ...route, language, urlSegment: language }))],
      };
      const address = {
        _tag: 'FOUND',
        alternates,
        disposition: 'CANONICAL',
        host: route.preferredHost,
        path: '/cs',
        revision: 7,
        target: { kind: 'HOMEPAGE' },
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryAnswering(bound({ address, routing })));
      const response = yield* wire.send(readHome);
      expect(resourceOf(response.text)).toMatchObject({
        alternates: { entries: [], revision: 7, status: 'LIMIT_REACHED' },
        path: '/cs',
      });
      expect(wire.calls).toHaveLength(3);
    }),
  );

  it.live('verifies translations without exposing an unavailable language or losing the primary', () =>
    Effect.gen(function* optIn() {
      const language = { ...route, catalogLocale: 'sk-SK', language: 'sk', urlSegment: 'sk' };
      const alternate = { host: route.preferredHost, language: 'sk', path: '/sk/produkt/vrtacka' };
      let translated = true;
      let down = false;
      const owner: Owners = (request) => {
        if (request.pathname.endsWith('/reads/storefront-product-visibility')) {
          return json(200, { channel: 'B2C', marketId: client.tenantId, outcome: 'DISCLOSABLE' });
        }
        if (request.pathname.endsWith('/reads/customer-product-detail')) {
          const { locale } = Schema.decodeUnknownSync(Schema.Struct({ locale: Schema.String }))(request.body);
          if (locale === 'sk-SK' && down) {
            return ownerUnavailable('CustomerProductDetailUnavailableProblem');
          }
          return locale === 'sk-SK' && !translated
            ? json(200, { locale, productId, translationStatus: 'MISSING_TRANSLATION', variants: [] })
            : json(200, { locale, name: 'Test', productId, translationStatus: 'PRESENT', variants: [] });
        }
        const address = {
          _tag: 'FOUND',
          alternates: [alternate],
          disposition: 'CANONICAL',
          host: route.preferredHost,
          path: '/cs/produkt/vrtacka',
          revision: 4,
          target: product,
        };
        return registryAnswering(bound({ address, routing: { indexable: true, languages: [route, language] } }))(
          request,
        );
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owner);
      const lookup = () => wire.send({ ...readHome, path: productAt('/cs/produkt/vrtacka') });
      expect(resourceOf((yield* lookup()).text)).toMatchObject({
        alternates: { entries: [alternate], revision: 4, status: 'COMPLETE' },
        path: '/cs/produkt/vrtacka',
        product: { locale: 'cs-CZ', name: 'Test', productId },
      });
      translated = false;
      const hidden = yield* lookup();
      expect(resourceOf(hidden.text)).toMatchObject({
        alternates: { entries: [], revision: 4, status: 'COMPLETE' },
        path: '/cs/produkt/vrtacka',
      });
      expect(hidden.text).not.toContain(alternate.path);
      down = true;
      expect(resourceOf((yield* lookup()).text)).toMatchObject({
        alternates: { entries: [], revision: 4, status: 'UNAVAILABLE' },
        path: '/cs/produkt/vrtacka',
      });
    }),
  );

  it.live('does not probe owners for unassigned targets, malformed paths or a different language prefix', () =>
    Effect.gen(function* nonRoutes() {
      const owner = registryAnswering(
        bound({ address: { _tag: 'UNKNOWN' }, routing: { indexable: true, languages: [route] } }),
      );
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owner);
      for (const selector of ['/cs/favicon.ico', '/en/produkt/item']) {
        const answer = yield* wire.send({ ...readHome, path: productAt(selector, 'a.example.cz') });
        expect(Predicate.isTagged(resourceOf(answer.text), 'UNKNOWN')).toBe(true);
      }
      expect(
        wire.calls.every(
          ({ pathname }) =>
            pathname.endsWith('/reads/storefront-application-hosts') ||
            pathname.endsWith('/reads/market-bootstrap-resolution'),
        ),
      ).toBe(true);
    }),
  );

  for (const [family, target, canonical] of [
    ['Product', product, '/cs/produkt/item'],
    ['Content', content, '/cs/clanky/item'],
  ] as const) {
    for (const [disposition, path] of [
      ['CANONICAL', canonical],
      ['PERMANENT', '/cs/akce'],
    ] as const) {
      it.live(`masks a hidden ${family} ${disposition} and an unassigned path even during an owner outage`, () =>
        Effect.gen(function* disclosure() {
          let stored = true;
          let offline = false;
          const owners: Owners = (request) => {
            if (request.pathname.endsWith('/reads/storefront-product-visibility')) {
              return offline && family === 'Product'
                ? ownerUnavailable('StorefrontProductVisibilityUnavailableProblem')
                : json(200, { channel: 'B2C', marketId: client.tenantId, outcome: 'NOT_DISCLOSABLE' });
            }
            if (request.pathname.endsWith('/reads/published-content')) {
              return offline && family === 'Content'
                ? ownerUnavailable('PublishedContentUnavailableProblem')
                : json(200, { changePosition: 4, outcome: 'LANGUAGE_MISSING' });
            }
            const address = stored
              ? { _tag: 'FOUND', disposition, host: route.preferredHost, path: canonical, revision: 1, target }
              : { _tag: 'UNKNOWN' };
            return registryAnswering(bound({ address, routing: { indexable: true, languages: [route] } }))(request);
          };
          const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
          const read = () =>
            wire.send({
              ...readHome,
              path: family === 'Product' ? productAt(path, 'a.example.cz') : articleAt(path, 'a.example.cz'),
            });
          for (const down of [false, true]) {
            offline = down;
            stored = true;
            const start = wire.calls.length;
            const hidden = yield* read();
            const middle = wire.calls.length;
            stored = false;
            const unknown = yield* read();
            expect(hidden.status).toBe(down ? 503 : 200);
            expect(unknown.status).toBe(hidden.status);
            if (down) {
              expect(codeOf(unknown.text)).toBe(codeOf(hidden.text));
            } else {
              expect(Predicate.isTagged(resourceOf(hidden.text), 'UNKNOWN')).toBe(true);
              expect(unknown.text).toBe(hidden.text);
              const calls = wire.calls.map(({ pathname }) => pathname);
              expect(calls.slice(middle).toSorted()).toStrictEqual(calls.slice(start, middle).toSorted());
              const owner = family === 'Product' ? '/reads/storefront-product-visibility' : '/reads/published-content';
              const sent = wire.calls.slice(middle).find(({ pathname }) => pathname.endsWith(owner));
              expect(JSON.stringify(sent?.body)).toContain('00000000-0000-4000-8000-000000000000');
            }
            expect(hidden.text).not.toContain(productId);
            expect(unknown.text).not.toContain(productId);
          }
        }),
      );
    }
  }
});

// A second reservation stands in for a Category that would be hidden. No page verdict is admitted yet.
const categoryId = '66666666-6666-4666-8666-666666666666';
const hypotheticalHidden = '77777777-7777-4777-8777-777777777777';
const categoryPath = '/cs/kategorie/naradi';
const categoryOwners =
  (id: string | undefined, disposition: string, fault?: 'binding' | 'lookup' | 'probe'): Owners =>
  (request) => {
    if (request.pathname.endsWith('/reads/storefront-product-visibility')) {
      return json(200, { channel: 'B2C', marketId: client.tenantId, outcome: 'NOT_DISCLOSABLE' });
    }
    if (request.pathname.endsWith('/reads/published-content')) {
      return fault === 'probe'
        ? ownerUnavailable('PublishedContentUnavailableProblem')
        : json(200, { changePosition: 4, outcome: 'NO_SELECTION' });
    }
    const lookup = Predicate.hasProperty(request.body, 'lookup');
    if (request.pathname.endsWith('/reads/storefront-application-hosts') && fault === (lookup ? 'lookup' : 'binding')) {
      return registryDown(request);
    }
    const address =
      id === undefined
        ? { _tag: 'UNKNOWN' }
        : {
            _tag: 'FOUND',
            alternates: [],
            disposition,
            host: route.preferredHost,
            path: categoryPath,
            revision: 7,
            target: { categoryId: id, kind: 'PRODUCT_CATEGORY' },
          };
    const routing = { indexable: true, languages: [route] };
    return registryAnswering(bound(lookup ? { address, routing } : { routing }))(request);
  };

describe('Product Category addresses, which no owner read can disclose', () => {
  for (const [disposition, asked] of [
    ['CANONICAL', categoryPath],
    ['PERMANENT', '/cs/kategorie/drivejsi'],
    ['PERMANENT', '/cs/drivejsi'],
    ['TEMPORARY', '/cs/akce'],
  ] as const) {
    for (const [read, endpoint] of [
      ['product', productAt],
      ['article', articleAt],
      ['homepage', contentsAt],
    ] as const) {
      it.live(`masks both reservations like an unassigned path (${asked}, ${read} read)`, () =>
        Effect.gen(function* maskedCategory() {
          const answerIn = Effect.fnUntraced(function* answerIn(id?: string) {
            const owners = categoryOwners(id, disposition);
            const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
            const { headers, status, text } = yield* wire.send({ ...readHome, path: endpoint(asked) });
            const { 'x-correlation-id': _correlation, ...stated } = headers;
            const calls = wire.calls.map(({ body, pathname }) => ({ body, pathname }));
            const registry = calls.filter(({ pathname }) => pathname.endsWith('/reads/storefront-application-hosts'));
            expect(registry.map(({ body }) => body)).toStrictEqual([
              {},
              {
                lookup: {
                  alternates: true,
                  channel: 'B2C',
                  language: 'cs',
                  selector: { _tag: 'ADDRESS', host: route.preferredHost, path: asked },
                },
              },
            ]);
            const probes = calls.filter(
              ({ pathname }) =>
                !pathname.endsWith('/reads/storefront-application-hosts') &&
                !pathname.endsWith('/reads/market-bootstrap-resolution'),
            );
            if (asked.startsWith('/cs/kategorie/')) {
              expect(probes).toStrictEqual([]);
            } else {
              expect(probes).toMatchObject([
                {
                  body: { productId: absentId },
                  pathname: expect.stringMatching(/\/reads\/storefront-product-visibility$/u),
                },
                {
                  body: { expectedContentRef: { resourceId: absentId }, use: { useKey: 'absent' } },
                  pathname: expect.stringMatching(/\/reads\/published-content$/u),
                },
              ]);
            }
            return { calls, stated, status, text };
          });
          const unknown = yield* answerIn();
          expect(unknown.status, unknown.text).toBe(200);
          expect(Predicate.isTagged(resourceOf(unknown.text), 'UNKNOWN')).toBe(true);
          expect(unknown.text).not.toContain('kategorie');
          for (const id of [categoryId, hypotheticalHidden]) {
            const masked = yield* answerIn(id);
            expect(masked).toStrictEqual(unknown);
            expect(masked.text).not.toContain(id);
          }
        }),
      );
    }
  }

  it.live('keeps a failed campaign probe indistinguishable from the same failure for an unassigned path', () =>
    Effect.gen(function* probeOutage() {
      const probe = Effect.fnUntraced(function* probe(id?: string) {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, categoryOwners(id, 'TEMPORARY', 'probe'));
        const answer = yield* wire.send({ ...readHome, path: productAt('/cs/akce') });
        expect(answer.status, answer.text).toBe(503);
        expect(answer.text).not.toContain(categoryId);
        return { calls: wire.calls.map(({ body, pathname }) => ({ body, pathname })), code: codeOf(answer.text) };
      });
      const unknown = yield* probe();
      expect(unknown.code).toBe('CONTENT_UNAVAILABLE');
      expect(yield* probe(categoryId)).toStrictEqual(unknown);
    }),
  );

  it.live('answers a Registry outage as a failure, never as an absent category', () =>
    Effect.gen(function* categoryOutage() {
      for (const step of ['binding', 'lookup'] as const) {
        const owners = categoryOwners(categoryId, 'CANONICAL', step);
        for (const endpoint of [productAt, articleAt, contentsAt]) {
          const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
          const answer = yield* wire.send({ ...readHome, path: endpoint(categoryPath) });
          expect(answer.status, answer.text).toBe(503);
          expect(codeOf(answer.text)).toBe('AUTHORIZATION_UNAVAILABLE');
          expect(answer.text).not.toContain('UNKNOWN');
          expect(wire.calls.some(({ body }) => Predicate.hasProperty(body, 'lookup'))).toBe(step === 'lookup');
        }
      }
    }),
  );
});

it.live('returns a gone resource directly with its host and market context', () =>
  Effect.gen(function* gone() {
    const owners = registryAnswering(
      bound({ address: { _tag: 'GONE' }, routing: { indexable: true, languages: [route] } }),
    );
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
    for (const path of [productAt('/cs/produkt/removed'), articleAt('/cs/clanky/removed'), contentsAt('/cs')]) {
      const answer = yield* wire.send({ ...readHome, path });
      expect(answer.status, answer.text).toBe(200);
      const resource = resourceOf(answer.text);
      expect(Predicate.isTagged(resource, 'GONE')).toBe(true);
      expect(resource).toMatchObject({ hostRevision: 3, indexable: true });
    }
  }),
);

it.live('fails closed when the binding changes between admission and the Registry address answer', () =>
  Effect.gen(function* revision() {
    let calls = 0;
    const owner: Owners = (request) => {
      if (request.pathname.endsWith('/reads/storefront-application-hosts')) {
        calls += 1;
      }
      return registryAnswering(
        bound({
          address: { _tag: 'GONE' },
          routing: { indexable: calls === 1, languages: [route] },
        }),
      )(request);
    };
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owner);
    const response = yield* wire.send(readHome);
    expect(response.status).toBe(503);
    expect(codeOf(response.text)).toBe('STOREFRONT_CONFIGURATION_UNAVAILABLE');
    expect(response.text).not.toContain('GONE');
  }),
);

it.live('returns the same identity and each exact translation from two independent page requests', () =>
  Effect.gen(function* translations() {
    const sk = { ...route, catalogLocale: 'sk-SK', language: 'sk', urlSegment: 'sk' };
    const owner: Owners = (request) => {
      if (request.pathname.endsWith('/reads/customer-product-detail')) {
        const { locale } = Schema.decodeUnknownSync(Schema.Struct({ locale: Schema.String }))(request.body);
        return json(200, {
          locale,
          name:
            new Map([
              ['cs-CZ', 'Vrtačka'],
              ['sk-SK', 'Vŕtačka'],
            ]).get(locale) ?? '',
          productId,
          translationStatus: 'PRESENT',
          variants: [],
        });
      }
      if (request.pathname.endsWith('/reads/storefront-product-visibility')) {
        return scopedPageOwner(request);
      }
      const slovak = JSON.stringify(request.body).includes('/sk/');
      const address = {
        _tag: 'FOUND',
        alternates: [],
        disposition: 'CANONICAL',
        host: route.preferredHost,
        path: slovak ? '/sk/vrtacka' : '/cs/vrtacka',
        revision: 4,
        target: product,
      };
      return registryAnswering(bound({ address, routing: { indexable: true, languages: [route, sk] } }))(request);
    };
    for (const [language, locale, name] of [
      ['cs', 'cs-CZ', 'Vrtačka'],
      ['sk', 'sk-SK', 'Vŕtačka'],
    ] as const) {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owner);
      const path = `/${language}/vrtacka`;
      const response = yield* wire.send({ ...readHome, path: productAt(path) });
      expect(response.status, response.text).toBe(200);
      expect(resourceOf(response.text)).toMatchObject({
        canonicalUrl: `https://obchod.example.cz${path}`,
        language,
        product: { locale, name, productId },
      });
      expect(wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/customer-product-detail'))).toHaveLength(1);
    }
  }),
);

const unexpected = () => Effect.die('unexpected downstream call');

it.effect('stops at a market choice before resolving or enriching a destination', () =>
  Effect.gen(function* marketChoice() {
    const binding = {
      hosts: [{ host: route.preferredHost, revision: 1 }],
      routing: { bindingSnapshot: 'a'.repeat(64), indexable: true, languages: [route] },
      storefrontAppId: client.storefrontAppId,
      storefrontApplicationId,
      tenantId: client.tenantId,
    };
    const context = { channel: 'B2C', choices: [], status: 'SELECTION_REQUIRED' } as const;
    const services = Layer.succeed(ResourceServices, {
      currentBinding: () => Effect.succeed(binding),
      loadContext: () => Effect.succeed(context),
      readProductTexts: unexpected,
      resolveAddress: unexpected,
      withContentLinks: unexpected,
      withProductLinks: unexpected,
    });
    const request = { query: { host: route.preferredHost, path: '/cs/page' } };
    const channel = {
      ...client,
      channel: 'B2C',
      correlationId: 'selection',
      delegate: unexpected,
      refuse: unexpected,
      startedAtMillis: 0,
    } as const;
    const answers = yield* Effect.all([
      readArticle(request, channel),
      readProductDetail(request, channel),
      readHomepage(request, channel),
    ]).pipe(
      Effect.provideContext(yield* Layer.build(Layer.mergeAll(services, NodeCrypto.layer, FetchHttpClient.layer))),
    );
    for (const answer of answers) {
      expect(answer).toMatchObject({ context, hostRevision: 1, indexable: true, page: { _tag: 'UNKNOWN' } });
      expect(answer).not.toHaveProperty('binding');
    }
  }),
);

it.live('omits links from a different Registry revision even when the entire batch agrees', () =>
  Effect.gen(function* revisionMismatch() {
    const id = '00000000-0000-4000-8000-000000000001';
    const path = '/cs/produkt/proved';
    for (const revision of [7, 8]) {
      const owners: Owners = (request) => {
        if (request.pathname.endsWith('/reads/storefront-product-listing')) {
          return json(200, {
            channel: 'B2C',
            disclosableProductIds: [id],
            marketId: client.tenantId,
            outcome: 'EVALUATED',
          });
        }
        if (
          request.pathname.endsWith('/reads/storefront-application-hosts') &&
          Predicate.hasProperty(request.body, 'products')
        ) {
          return json(
            200,
            bound({
              destinations: [
                {
                  _tag: 'FOUND',
                  disposition: 'CANONICAL',
                  host: route.preferredHost,
                  path,
                  revision,
                  target: { kind: 'PRODUCT', productId: id },
                },
              ],
              routing: { indexable: true, languages: [route] },
            }),
          );
        }
        if (request.pathname.endsWith('/reads/customer-product-page')) {
          return json(200, {
            examinedThrough: id,
            items: [{ locale: route.catalogLocale, name: 'Verified', productId: id, translationStatus: 'PRESENT' }],
            view: 'SUMMARIES',
          });
        }
        return scopedPageOwner(request);
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners, { addressAttempts: 51 });
      const answer = yield* wire.send({ ...readHome, path: articleAt('/cs/page') });
      expect(answer.status).toBe(200);
      expect(resourceOf(answer.text)).toMatchObject({
        content: {
          destinations: revision === 7 ? [{ productId: id, url: `https://${route.preferredHost}${path}` }] : [],
        },
        revision: 7,
      });
    }
  }),
);

it.live('batches verified destinations once for both a single product and a full collection', () =>
  Effect.gen(function* collectionBudget() {
    for (const size of [1, 50]) {
      const ids = Array.from(
        { length: size },
        (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      );
      const destinations = ids.map((id) => ({
        _tag: 'FOUND',
        disposition: 'CANONICAL',
        host: route.preferredHost,
        path: `/cs/produkt/${id}`,
        revision: 7,
        target: { kind: 'PRODUCT', productId: id },
      }));
      const owners: Owners = (request) => {
        if (request.pathname.endsWith('/reads/customer-product-page')) {
          const { request: question } = Schema.decodeUnknownSync(CustomerProductPageRequestSchema)(request.body);
          const { view } = question;
          if (view === 'CANDIDATES') {
            return json(200, { completeness: 'CANDIDATES_EXHAUSTED', productIds: ids, view });
          }
          const batch = question.productIds;
          return json(200, {
            examinedThrough: batch.at(-1) ?? '',
            items: batch.map((id) => ({
              locale: route.catalogLocale,
              name: id,
              productId: id,
              translationStatus: 'PRESENT',
            })),
            view,
          });
        }
        if (request.pathname.endsWith('/reads/storefront-product-listing')) {
          return json(200, {
            channel: 'B2C',
            disclosableProductIds: ids,
            marketId: client.tenantId,
            outcome: 'EVALUATED',
          });
        }
        return registryAnswering(bound({ destinations, routing: { indexable: true, languages: [route] } }))(request);
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const response = yield* wire.send({ ...readHome, path: `/products?locale=cs-CZ&limit=${size}` });
      expect(response.status, response.text).toBe(200);
      expect(decodeJson(response.text)).toMatchObject({
        items: destinations.map(({ path, target }) => ({
          productId: target.productId,
          url: `https://${route.preferredHost}${path}`,
        })),
      });
      const batches = wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/storefront-application-hosts'));
      expect(batches.map(({ body }) => body)).toStrictEqual([
        { products: { channel: 'B2C', ids, locale: route.catalogLocale } },
      ]);
      expect(wire.calls).toHaveLength(3 + Math.ceil(size / 25));
    }
  }),
);

it.live('composes exact homepage uses and checks translations before advertising alternates', () =>
  Effect.gen(function* homepage() {
    const address = {
      _tag: 'FOUND',
      alternates: [{ host: route.preferredHost, language: 'sk', path: '/sk' }],
      disposition: 'CANONICAL',
      host: route.preferredHost,
      path: '/cs',
      revision: 7,
      target: { kind: 'HOMEPAGE' },
    };
    const routing = { indexable: true, languages: [route, { ...route, language: 'sk', urlSegment: 'sk' }] };
    const owner: Owners = (request) => {
      if (request.pathname.endsWith('/reads/published-content')) {
        const { language } = Schema.decodeUnknownSync(Schema.Struct({ language: Schema.String }))(request.body);
        const { subject: _subject, ...page } = scopedPage(language);
        return json(200, { ...page, blocks: [], use: { useKey: 'about-us' } });
      }
      return registryAnswering(bound({ address, routing }))(request);
    };
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owner);
    const reply = yield* wire.send({ ...readHome, path: `${readHome.path}&uses=TENANT%3Aabout-us` });
    expect(reply.status, reply.text).toBe(200);
    expect(resourceOf(reply.text)).toMatchObject({
      alternates: { entries: [{ language: 'sk' }], status: 'COMPLETE' },
      entries: [{ content: { language: 'cs', useKey: 'about-us' }, contentScope: 'TENANT' }],
    });
    expect(wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/published-content'))).toHaveLength(2);
  }),
);

it.live('rejects invalid, duplicate or unbounded homepage selectors before contacting owners', () =>
  Effect.gen(function* invalidUses() {
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryDown);
    for (const uses of [
      'TENANT',
      'FOREIGN:news',
      'TENANT:news,TENANT:news',
      Array.from({ length: 15 }, (_, index) => `TENANT:text-${index}`).join(','),
    ]) {
      const result = yield* wire.send({
        ...readHome,
        path: `${readHome.path}&uses=${encodeURIComponent(uses)}`,
      });
      expect(result.status, result.text).toBe(400);
    }
    expect(wire.calls).toStrictEqual([]);
  }),
);

it.live('only returns a homepage breadcrumb pinned to the page revision', () =>
  Effect.gen(function* homeLink() {
    for (const revision of [7, 8]) {
      const owners: Owners = (request) => {
        if (!request.pathname.endsWith('/reads/storefront-application-hosts')) {
          return scopedPageOwner(request);
        }
        const home = JSON.stringify(request.body).includes('"homepage"');
        const address = {
          _tag: 'FOUND',
          alternates: [],
          disposition: 'CANONICAL',
          host: route.preferredHost,
          path: home ? '/cs' : '/cs/produkt/item',
          revision: home ? revision : 7,
          target: home ? { kind: 'HOMEPAGE' } : product,
        };
        return json(200, bound({ address, routing: { indexable: true, languages: [route] } }));
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send({
        ...readHome,
        path: `${productAt('/cs/produkt/item')}&includeHomepage=true`,
      });
      expect(answer.status).toBe(200);
      const resource = resourceOf(answer.text);
      expect(resource).toMatchObject({ product: { productId }, revision: 7 });
      if (revision === 7) {
        expect(resource).toMatchObject({ homepage: { host: route.preferredHost, path: '/cs' } });
      } else {
        expect(resource).not.toHaveProperty('homepage');
      }
    }
  }),
);

/** What Content answers about each optional note, by its use key. */
const noteAnswers = {
  // Assortment confirms no other Product here, so a title that names one is about something the storefront hides.
  'about-hidden': () => {
    const page = scopedPage('cs');
    const titleSubjects = [{ ...page.subject, resourceId: '00000000-0000-4000-8000-000000000001' }];
    return json(200, { ...page, blocks: [], titleSubjects, use: { ...page.use, useKey: 'about-hidden' } });
  },
  'about-us': () => json(200, { ...scopedPage('cs'), blocks: [] }),
  conflicting: () => json(200, { changePosition: 4, outcome: 'CONFIGURATION_CONFLICT' }),
  'not-selected': () => json(200, { changePosition: 4, outcome: 'NO_SELECTION' }),
  offline: () => ownerUnavailable('PublishedContentUnavailableProblem'),
  'offline-too': () => ownerUnavailable('PublishedContentUnavailableProblem'),
  'other-use': () => json(200, { ...scopedPage('cs'), blocks: [] }),
  'too-large': () =>
    json(422, {
      _tag: 'PublishedContentPolicyProblem',
      detail: 'too large',
      retryable: false,
      status: 422,
      title: 'too large',
      type: 'https://ontos.dev/problems/owner',
    }),
  untranslated: () => json(200, { changePosition: 4, outcome: 'LANGUAGE_MISSING' }),
  withdrawn: () => {
    const { contentRef, variantRef } = scopedPage('cs');
    return json(200, { changePosition: 4, contentRef, outcome: 'SELECTED_WITHDRAWN', variantRef });
  },
};
const decodeNoteUse = Schema.decodeUnknownSync(
  Schema.Struct({ use: Schema.Struct({ useKey: Schema.Literals(Struct.keys(noteAnswers)) }) }),
);
const address = {
  _tag: 'FOUND',
  alternates: [],
  disposition: 'CANONICAL',
  host: route.preferredHost,
  path: '/cs/produkt/item',
  revision: 7,
  target: product,
};
const noteOwners: Owners = (request) => {
  if (request.pathname.endsWith('/reads/storefront-application-hosts')) {
    return registryAnswering(bound({ address, routing: { indexable: true, languages: [route] } }))(request);
  }
  return request.pathname.endsWith('/reads/published-content')
    ? noteAnswers[decodeNoteUse(request.body).use.useKey]()
    : scopedPageOwner(request);
};
const contentNotice = {
  code: 'OPTIONAL_CONTENT_UNAVAILABLE',
  component: 'content',
  messageKey: 'storefront.content.unavailable',
  retryable: true,
  severity: 'warning',
};

const pageWithNotes = (uses: string) => ({
  ...readHome,
  path: `${productAt('/cs/produkt/item')}&productUses=${encodeURIComponent(uses)}`,
});
const stalledBody = () => new Response(new ReadableStream(), { headers: { 'content-type': 'application/json' } });

it.live('keeps completed notes and stops starting queued reads when the optional deadline expires', () =>
  Effect.gen(function* deadline() {
    const calls: string[] = [];
    const owners: Owners = (request) => {
      if (!request.pathname.endsWith('/reads/published-content')) {
        return noteOwners(request);
      }
      const { useKey } = decodeNote(request.body).use;
      calls.push(useKey);
      return useKey === 'about-us' ? noteAnswers['about-us']() : stalledBody();
    };
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners, { deadlineMillis: 1600 });
    const answer = yield* wire.send(pageWithNotes('TENANT:slow,TENANT:about-us,TENANT:also-slow,TENANT:queued'));
    expect(answer.status, answer.text).toBe(200);
    const resource = resourceOf(answer.text);
    expect(Predicate.isTagged(resource, 'FOUND')).toBe(true);
    expect(resource).toMatchObject({
      product: { notices: [contentNotice], productId },
      texts: [{ content: { useKey: 'about-us' }, contentScope: 'TENANT' }],
    });
    expect(calls.toSorted()).toStrictEqual(['about-us', 'also-slow', 'slow']);
  }),
);

const stalledLinks: Owners = (request) => {
  if (request.pathname.endsWith('/reads/published-content')) {
    const page = scopedPage('cs');
    return json(200, { ...page, blocks: [{ ...page.blocks[0], subjects: [page.subject] }] });
  }
  return Predicate.hasProperty(request.body, 'products') ? stalledBody() : noteOwners(request);
};
it.live('keeps a confirmed note without destinations when optional link enrichment stalls', () =>
  Effect.gen(function* slowLinks() {
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, stalledLinks, { deadlineMillis: 1600 });
    const answer = yield* wire.send(pageWithNotes('TENANT:about-us'));
    expect(answer.status, answer.text).toBe(200);
    expect(resourceOf(answer.text)).toMatchObject({
      product: { notices: [], productId },
      texts: [{ content: { title: 'Page', useKey: 'about-us' } }],
    });
    expect(decodeJson(answer.text)).not.toHaveProperty('texts.0.content.destinations.0');
    expect(wire.calls.filter(({ body }) => Predicate.hasProperty(body, 'products'))).toHaveLength(1);
  }),
);

const refusedNote = {
  forbidden: () =>
    json(403, {
      _tag: 'PublishedContentForbiddenProblem',
      detail: 'private registration refusal',
      status: 403,
      title: 'forbidden',
      type: 'https://ontos.dev/problems/owner',
    }),
  inactive: () => json(200, { changePosition: 4, outcome: 'NOT_FOUND' }),
  offline: noteAnswers.offline,
};

const holdBody = (response: Response, until: Promise<null>) =>
  new Response(response.body?.pipeThrough(new TransformStream({ start: () => until })), {
    headers: response.headers,
    status: response.status,
  });

const publishedUse = ({ context, language, use }: ReturnType<typeof decodeNote>) => {
  const { subject: _subject, ...page } = scopedPage(language);
  const text = { ...page, blocks: [], matchedTarget: targetOfContext(context), use };
  return json(200, use.subject === undefined ? text : { ...text, subject: use.subject });
};

const forbiddenExchange = () =>
  json(403, {
    _tag: 'GatewayForbiddenProblem',
    detail: 'private delegation refusal',
    status: 403,
    title: 'forbidden',
    type: 'https://ontos.dev/problems/refused',
  });

for (const held of ['exchange', 'note'] as const) {
  it.live(`withholds all notes sharing a refused Shell delegation with the ${held} finishing last`, () =>
    Effect.gen(function* exchangeRefusal() {
      const ready = Promise.withResolvers<null>();
      let subjects = 0;
      const owners: Owners = (request) => {
        if (!request.pathname.endsWith('/reads/published-content')) {
          return noteOwners(request);
        }
        const note = decodeNote(request.body);
        const answer = publishedUse(note);
        return held === 'note' && note.use.useKey === 'care' ? holdBody(answer, ready.promise) : answer;
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners, {
        exchange: (audience, scope) => {
          if (audience === 'content' && scope === 'tenant') {
            // Only a worker that finished one of the first two reads can start the Tenant read.
            ready.resolve(null);
          } else if (audience === 'content' && scope === 'subject') {
            subjects += 1;
            if (subjects === 2) {
              return held === 'exchange' ? holdBody(forbiddenExchange(), ready.promise) : forbiddenExchange();
            }
          }
          return null;
        },
      });
      const answer = yield* wire.send(pageWithNotes('STOREFRONT:care,STOREFRONT:fault,TENANT:about-us,CHANNEL:sale'));
      expect(answer.status, answer.text).toBe(200);
      expect(answer.text).not.toContain('private delegation refusal');
      expect(resourceOf(answer.text)).toMatchObject({
        product: { notices: [contentNotice], productId },
        texts: [{ content: { useKey: 'about-us' }, contentScope: 'TENANT' }],
      });
    }),
  );
}

const homepageAndNotes = (notes = 'STOREFRONT:care,CHANNEL:sale,TENANT:about-us', scope = 'STOREFRONT') => ({
  ...readHome,
  path: `${pageWithNotes(notes).path}&includeHomepage=true&homepageUses=${scope}:home`,
});
const withHomepage =
  (home: (use: ReturnType<typeof decodeNote>) => Response): Owners =>
  (request) => {
    if (
      request.pathname.endsWith('/reads/storefront-application-hosts') &&
      JSON.stringify(request.body).includes('"homepage"')
    ) {
      return json(
        200,
        bound({
          address: { ...address, path: '/cs', target: { kind: 'HOMEPAGE' } },
          routing: { indexable: true, languages: [route] },
        }),
      );
    }
    if (request.pathname.endsWith('/reads/published-content')) {
      const note = decodeNote(request.body);
      return note.use.useKey === 'home' ? home(note) : publishedUse(note);
    }
    return noteOwners(request);
  };

for (const stalled of ['Registry', 'Content'] as const) {
  it.live(`drops the optional homepage when ${stalled} stalls and starts no more work after the deadline`, () =>
    Effect.gen(function* stalledHomepage() {
      const home = withHomepage(stalledBody);
      const owners: Owners = (request) =>
        stalled === 'Registry' && JSON.stringify(request.body).includes('"homepage"') ? stalledBody() : home(request);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners, { deadlineMillis: 1600 });
      const answer = yield* wire.send(homepageAndNotes());
      expect(answer.status, answer.text).toBe(200);
      const resource = resourceOf(answer.text);
      expect(resource).not.toHaveProperty('homepage');
      expect(resource).toMatchObject({ product: { notices: [contentNotice], productId }, texts: [] });
      const reads = wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/published-content'));
      expect(reads.map(({ body }) => decodeNote(body).use.useKey)).toEqual(stalled === 'Content' ? ['home'] : []);
    }),
  );
}

for (const primary of ['article', 'homepage'] as const) {
  it.live(`withholds mandatory ${primary} text when an optional read is refused for its context`, () =>
    Effect.gen(function* mandatoryText() {
      const home = primary === 'homepage';
      const owners: Owners = (request) => {
        if (request.pathname.endsWith('/reads/published-content')) {
          const note = decodeNote(request.body);
          return note.language === 'sk' || note.use.useKey === 'home' ? refusedNote.forbidden() : publishedUse(note);
        }
        if (JSON.stringify(request.body).includes('"homepage"')) {
          return withHomepage(refusedNote.forbidden)(request);
        }
        const page = {
          ...address,
          alternates: home ? [{ host: route.preferredHost, language: 'sk', path: '/sk' }] : [],
          path: home ? '/cs' : '/cs/clanky/item',
          target: home ? { kind: 'HOMEPAGE' } : content,
        };
        const routing = {
          indexable: true,
          languages: home ? [route, { ...route, language: 'sk', urlSegment: 'sk' }] : [route],
        };
        return registryAnswering(bound({ address: page, routing }))(request);
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const path = home
        ? `${readHome.path}&uses=TENANT:about-us`
        : `${articleAt('/cs/clanky/item')}&includeHomepage=true&homepageUses=TENANT:home`;
      const answer = yield* wire.send({ ...readHome, path });
      expect(answer.status, answer.text).toBe(403);
      expect(codeOf(answer.text)).toBe('STOREFRONT_NOT_PERMITTED');
      expect(answer.text).not.toContain('about-us');
    }),
  );
}

it.live('drops a verified homepage link only when a later refusal covers one of its uses', () =>
  Effect.gen(function* laterRefusal() {
    const home = withHomepage(publishedUse);
    for (const scope of ['TENANT', 'STOREFRONT'] as const) {
      const owners: Owners = (request) =>
        request.pathname.endsWith('/reads/published-content') && decodeNote(request.body).use.useKey === 'fault'
          ? refusedNote.forbidden()
          : home(request);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send(homepageAndNotes(`${scope}:fault`));
      expect(answer.status, answer.text).toBe(200);
      const resource = resourceOf(answer.text);
      expect(resource).toMatchObject({ product: { notices: [contentNotice] }, texts: [] });
      expect(Predicate.hasProperty(resource, 'homepage')).toBe(scope === 'TENANT');
    }
  }),
);

for (const [reason, home, refused] of [
  ['forbidden', refusedNote.forbidden, true],
  ['inactive', refusedNote.inactive, true],
  ['offline', refusedNote.offline, false],
  ['not selected', noteAnswers['not-selected'], false],
] as const) {
  it.live(`checks the exact Product note context when the optional homepage use is ${reason}`, () =>
    Effect.gen(function* optionalHomepage() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, withHomepage(home));
      const answer = yield* wire.send(homepageAndNotes());
      expect(answer.status, answer.text).toBe(200);
      const resource = resourceOf(answer.text);
      expect(resource).not.toHaveProperty('homepage');
      expect(resource).toMatchObject({
        product: { notices: refused ? [contentNotice] : [], productId },
        texts: [
          ...(refused ? [] : [{ contentScope: 'STOREFRONT' }]),
          { contentScope: 'CHANNEL' },
          { contentScope: 'TENANT' },
        ],
      });
    }),
  );
}

it.live('distinguishes a refused homepage delegation from a Shell outage and preserves the point error', () =>
  Effect.gen(function* failedExchange() {
    for (const [scope, delegation, failure, status, code, kept] of [
      ['STOREFRONT', 'subject', forbiddenExchange, 403, 'STOREFRONT_NOT_PERMITTED', ['TENANT']],
      ['TENANT', 'tenant', forbiddenExchange, 403, 'STOREFRONT_NOT_PERMITTED', ['STOREFRONT', 'CHANNEL']],
      [
        'STOREFRONT',
        'subject',
        () => ownerUnavailable('GatewayUnavailableProblem'),
        503,
        'AUTHORIZATION_UNAVAILABLE',
        ['STOREFRONT', 'CHANNEL', 'TENANT'],
      ],
    ] as const) {
      let exchanges = 0;
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, withHomepage(noteAnswers.offline), {
        exchange: (audience, asked) => {
          if (audience === 'content' && asked === delegation) {
            exchanges += 1;
            return exchanges === 1 ? failure() : null;
          }
          return null;
        },
      });
      const answer = yield* wire.send(homepageAndNotes(undefined, scope));
      expect(answer.status, answer.text).toBe(200);
      expect(resourceOf(answer.text)).toMatchObject({
        product: { notices: status === 403 ? [contentNotice] : [], productId },
        texts: kept.map((contentScope) => ({ contentScope })),
      });
      exchanges = 0;
      const path = `/products/${productId}/contents/care?language=cs&contentScope=${scope}`;
      const point = yield* wire.send({ ...readHome, path });
      expect([point.status, codeOf(point.text)]).toStrictEqual([status, code]);
    }
  }),
);

for (const reason of Struct.keys(refusedNote)) {
  it.live(`keeps only confirmed contexts when Content answers ${reason}, in either completion order`, () =>
    Effect.gen(function* contextRefusal() {
      for (const scope of ['STOREFRONT', 'CHANNEL'] as const) {
        for (const first of ['care', 'fault']) {
          // Hold the first body until the other read finishes and its worker starts the independent Tenant read.
          const ready = Promise.withResolvers<null>();
          const owners: Owners = (request) => {
            if (!request.pathname.endsWith('/reads/published-content')) {
              return noteOwners(request);
            }
            const note = decodeNote(request.body);
            const { use } = note;
            if (use.useKey === 'about-us') {
              ready.resolve(null);
              return noteAnswers['about-us']();
            }
            const response = use.useKey === 'fault' ? refusedNote[reason]() : publishedUse(note);
            return use.useKey === first ? holdBody(response, ready.promise) : response;
          };
          const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
          const answer = yield* wire.send(pageWithNotes(`${scope}:care,${scope}:fault,TENANT:about-us`));
          expect(answer.status, answer.text).toBe(200);
          const tenant = { content: { useKey: 'about-us' }, contentScope: 'TENANT' };
          const care = { content: { useKey: 'care' }, contentScope: scope };
          expect(resourceOf(answer.text), `${scope}, held ${first}`).toMatchObject({
            product: { notices: [contentNotice], productId },
            texts: reason === 'offline' ? [care, tenant] : [tenant],
          });
          expect(answer.text).not.toContain('private registration refusal');
        }
      }
    }),
  );
}

it.live('keeps the existing point refusal when a context is no longer admitted', () =>
  Effect.gen(function* pointRefusal() {
    for (const [response, status, code] of [
      [refusedNote.forbidden, 403, 'STOREFRONT_NOT_PERMITTED'],
      [refusedNote.inactive, 404, 'CONTENT_NOT_FOUND'],
    ] as const) {
      const owners: Owners = (request) =>
        request.pathname.endsWith('/reads/published-content') ? response() : noteOwners(request);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const path = `/products/${productId}/contents/care?language=cs&contentScope=STOREFRONT`;
      const answer = yield* wire.send({ ...readHome, path });
      expect([answer.status, codeOf(answer.text)]).toStrictEqual([status, code]);
      expect(answer.text).not.toContain('private registration refusal');
    }
  }),
);

for (const crossed of ['Product', 'locale', 'Market', 'none'] as const) {
  it.live(`checks the same owner evidence for Variant text and a prepared Product page (crossed ${crossed})`, () =>
    Effect.gen(function* variantParent() {
      const marketId = client.tenantId;
      const owners: Owners = (request) => {
        if (request.pathname.endsWith('/reads/storefront-product-visibility')) {
          return json(200, {
            channel: 'B2C',
            marketId: crossed === 'Market' ? absentId : marketId,
            outcome: 'DISCLOSABLE',
          });
        }
        if (request.pathname.endsWith('/reads/customer-product-detail')) {
          return json(200, {
            locale: crossed === 'locale' ? 'sk-SK' : route.catalogLocale,
            name: 'Test',
            productId: crossed === 'Product' ? absentId : productId,
            translationStatus: 'PRESENT',
            variants: [{ variantId }],
          });
        }
        return request.pathname.endsWith('/reads/published-content')
          ? publishedUse(decodeNote(request.body))
          : noteOwners(request);
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const page = yield* wire.send({
        ...readHome,
        path: `${productAt(address.path)}&variantId=${variantId}&marketId=${marketId}&sellingLegalEntityId=${client.sellingLegalEntityId}`,
      });
      const point = yield* wire.send({
        ...readHome,
        path: `/products/${productId}/variants/${variantId}/contents/care?language=${route.catalogLocale}&marketId=${marketId}`,
      });
      if (crossed === 'none') {
        expect(page.status, page.text).toBe(200);
        expect(resourceOf(page.text)).toMatchObject({ product: { productId }, variantId });
        expect(point.status, point.text).toBe(200);
        expect(decodeJson(point.text)).toMatchObject({ subject: { variantId }, title: 'Page', useKey: 'care' });
        return;
      }
      expect(page.status, page.text).toBe(503);
      expect(codeOf(page.text)).toBe('AUTHORIZATION_UNAVAILABLE');
      expect(point.status, point.text).toBe(503);
      expect(codeOf(point.text)).toBe('PRODUCT_DATA_UNAVAILABLE');
      expect(wire.calls.some(({ pathname }) => pathname.endsWith('/reads/published-content'))).toBe(false);
    }),
  );
}

it.live('never asks for optional notes without a visible Product and a successful Catalog read', () =>
  Effect.gen(function* noDisclosure() {
    for (const hidden of [true, false]) {
      const owners: Owners = (request) => {
        if (hidden && request.pathname.endsWith('/reads/storefront-product-visibility')) {
          return json(200, { channel: 'B2C', marketId: client.tenantId, outcome: 'NOT_DISCLOSABLE' });
        }
        return request.pathname.endsWith('/reads/customer-product-detail')
          ? ownerUnavailable('CustomerProductDetailUnavailableProblem')
          : noteOwners(request);
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send(pageWithNotes('TENANT:about-us'));
      expect(answer.status, answer.text).toBe(hidden ? 200 : 503);
      expect(hidden ? resourceOf(answer.text) : decodeJson(answer.text)).toMatchObject(
        hidden ? { _tag: 'UNKNOWN' } : { code: 'PRODUCT_DATA_UNAVAILABLE' },
      );
      expect(wire.calls.some(({ pathname }) => pathname.endsWith('/reads/published-content'))).toBe(false);
    }
  }),
);

it.live('keeps the Product and states once that an optional note could not be read, never that one is absent', () =>
  Effect.gen(function* notes() {
    for (const [asked, notices] of [
      // A note with no text to show, or about a hidden Product, is left out and nothing is called unavailable.
      [['about-us', 'not-selected', 'untranslated', 'withdrawn', 'about-hidden'], []],
      // These two may exist, yet the edge knows them only as CONTENT_NOT_FOUND, so they are left out silently too.
      [['about-us', 'conflicting', 'too-large'], []],
      [['about-us', 'offline'], [contentNotice]],
      [['about-us', 'offline', 'offline-too', 'not-selected'], [contentNotice]],
      // An answer about another use than the asked one proves nothing about the asked one.
      [['about-us', 'other-use'], [contentNotice]],
    ] as const) {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, noteOwners);
      const uses = asked.map((useKey) => `TENANT:${useKey}`).join(',');
      const answer = yield* wire.send(pageWithNotes(uses));
      expect(answer.status, answer.text).toBe(200);
      const resource = resourceOf(answer.text);
      expect(resource, uses).toMatchObject({
        product: { name: 'Test', notices, productId },
        texts: [{ content: { language: 'cs', useKey: 'about-us' }, contentScope: 'TENANT' }],
      });
      expect(resource, uses).toHaveProperty('texts.length', 1);
      // The primary's visibility decision is reused: a note asks neither Catalog nor Assortment about the Product.
      for (const name of ['customer-product-detail', 'storefront-product-visibility']) {
        expect(wire.calls.filter(({ pathname }) => pathname.endsWith(`/reads/${name}`))).toHaveLength(1);
      }
    }
  }),
);

it.live('says nothing about Content on a product page that asked for no note', () =>
  Effect.gen(function* noNotes() {
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, noteOwners);
    const answer = yield* wire.send({ ...readHome, path: productAt('/cs/produkt/item') });
    expect(answer.status, answer.text).toBe(200);
    const resource = resourceOf(answer.text);
    expect(resource).toMatchObject({ product: { notices: [], productId } });
    expect(resource).not.toHaveProperty('texts');
    expect(wire.calls.some(({ pathname }) => pathname.endsWith('/reads/published-content'))).toBe(false);
  }),
);

const campaignOwners: Owners = (request) =>
  request.pathname.endsWith('/reads/storefront-application-hosts')
    ? json(
        200,
        bound({ address: { ...address, disposition: 'TEMPORARY' }, routing: { indexable: true, languages: [route] } }),
      )
    : scopedPageOwner(request);

it.live('releases only the verified redirect for a campaign outside its product namespace', () =>
  Effect.gen(function* campaign() {
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, campaignOwners);
    const answer = yield* wire.send({ ...readHome, path: contentsAt('/cs/spring') });
    expect(answer.status, answer.text).toBe(200);
    const redirect = resourceOf(answer.text);
    expect(Predicate.isTagged(redirect, 'REDIRECT')).toBe(true);
    expect(redirect).toMatchObject({
      canonicalUrl: 'https://obchod.example.cz/cs/produkt/item',
      disposition: 'TEMPORARY',
      host: address.host,
      language: 'cs',
      path: address.path,
      revision: address.revision,
    });
    expect(answer.text).not.toContain(productId);
  }),
);
const quote = purchaseOwner(productId);
const purchaseOwners: Owners = (request) =>
  request.pathname.endsWith('/reads/storefront-application-hosts')
    ? json(200, bound({ address, routing: { indexable: true, languages: [route] } }))
    : (quote(request) ?? scopedPageOwner(request));

const quoteFor = (id: string) => ({
  ...readHome,
  path: `${productAt('/cs/produkt/item')}&variantId=${id}&quantity=1`,
});

const staleGuestOwners: Owners = (request) =>
  request.pathname.endsWith('/reads/storefront-purchasing-context')
    ? json(200, { outcome: 'GUEST_SESSION_NOT_CURRENT' })
    : purchaseOwners(request);

it.live('accepts a shortage hint only from an informational decision on the availability GET', () =>
  Effect.gen(function* shortage() {
    for (const authority of ['INFORMATIONAL_ONLY', 'CURRENT_EXACT_USE'] as const) {
      const owner = purchaseOwner(productId, authority);
      const wire = yield* makeWire(
        makeCommerceStorefrontApiApiRuntime,
        (request) => owner(request) ?? scopedPageOwner(request),
      );
      const path = `/products/${productId}/variants/${variantId}/availability?locale=cs-CZ&quantity=1&unitId=${unitId}`;
      const answer = yield* wire.send({ ...readHome, path });
      expect(answer.status, answer.text).toBe(200);
      expect(wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/current-availability'))).toMatchObject([
        { body: { requestedUse: 'INFORMATIONAL' } },
      ]);
      const body = decodeJson(answer.text);
      expect(body).toMatchObject({
        availability: { outcome: 'INDETERMINATE', quantity: '1', unitId, variantId },
        notices: [{ code: 'AVAILABILITY_INDETERMINATE' }],
      });
      if (authority === 'INFORMATIONAL_ONLY') {
        expect(body).toHaveProperty('availability.informationalOutcome', 'UNAVAILABLE');
      } else {
        expect(body).not.toHaveProperty('availability.informationalOutcome');
        expect(body).not.toHaveProperty('availability.evaluatedAt');
      }
    }
  }),
);

it.live('rejects a stale guest session before either purchase decision', () =>
  Effect.gen(function* staleSession() {
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, staleGuestOwners);
    const answer = yield* wire.send({
      ...quoteFor(variantId),
      headers: { 'ontos-guest-session': `ccc:guest-session:${variantId}` },
    });
    expect(answer.status, answer.text).toBe(400);
    expect(answer.text).toContain('REQUEST_INVALID');
    expect(wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/storefront-purchasing-context'))).toHaveLength(
      1,
    );
    expect(
      wire.calls.some(
        ({ pathname }) =>
          pathname.endsWith('/reads/current-pricing-decision') || pathname.endsWith('/reads/current-availability'),
      ),
    ).toBe(false);
  }),
);

it.live('keeps the selected variant without quoting a purchase in an unknown unit', () =>
  Effect.gen(function* missingUnit() {
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, purchaseOwners);
    const answer = yield* wire.send(quoteFor(unmeasuredVariantId));
    expect(answer.status, answer.text).toBe(200);
    const resource = resourceOf(answer.text);
    expect(resource).toMatchObject({ product: { productId }, variantId: unmeasuredVariantId });
    expect(resource).not.toHaveProperty('purchase');
    expect(wire.calls.some(({ pathname }) => pathname.endsWith('/reads/storefront-purchasing-context'))).toBe(false);
  }),
);

it.live('retains the verified purchase fact when the other owner is unavailable', () =>
  Effect.gen(function* partialQuote() {
    for (const [operation, problem] of [
      ['current-pricing-decision', 'CurrentPricingDecisionUnavailableProblem'],
      ['current-availability', 'CurrentAvailabilityUnavailableProblem'],
    ] as const) {
      const owners: Owners = (request) =>
        request.pathname.endsWith(`/reads/${operation}`) ? ownerUnavailable(problem) : purchaseOwners(request);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send(quoteFor(variantId));
      expect(answer.status, answer.text).toBe(200);
      const resource = resourceOf(answer.text);
      expect(resource).toMatchObject({ product: { productId }, variantId });
      if (operation === 'current-pricing-decision') {
        expect(resource).toMatchObject({
          purchase: {
            availability: { availability: { outcome: 'AVAILABLE' } },
            price: { notices: [{ code: 'PRICE_TEMPORARILY_UNAVAILABLE' }], price: { outcome: 'INDETERMINATE' } },
          },
        });
        expect(resource).not.toHaveProperty('purchase.price.price.amount');
      } else {
        expect(resource).toMatchObject({
          purchase: {
            availability: {
              availability: { outcome: 'INDETERMINATE' },
              notices: [{ code: 'AVAILABILITY_INDETERMINATE' }],
            },
            price: { price: { amount: '200', outcome: 'PRICED' } },
          },
        });
      }
    }
  }),
);

it.live(
  'quotes the selected variant in the localized product read using one market, visibility and purchasing decision',
  () =>
    Effect.gen(function* purchase() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, purchaseOwners);
      const answer = yield* wire.send(quoteFor(variantId));
      expect(answer.status, answer.text).toBe(200);
      const exact = { quantity: '1', unitId, variantId };
      expect(decodeJson(answer.text)).toMatchObject({
        catalogLocale: route.catalogLocale,
        hostRevision: 3,
        indexable: true,
      });
      expect(resourceOf(answer.text)).toMatchObject({
        product: { productId },
        purchase: {
          availability: { availability: { ...exact, outcome: 'AVAILABLE' }, productId },
          price: { price: { ...exact, amount: '200', currencyCode: 'CZK', outcome: 'PRICED' }, productId },
        },
        variantId,
      });
      for (const name of [
        'market-bootstrap-resolution',
        'storefront-product-visibility',
        'customer-product-detail',
        'storefront-purchasing-context',
        'quantity-preparation',
        'current-pricing-decision',
        'current-availability',
      ]) {
        expect(
          wire.calls.filter(({ pathname }) => pathname.endsWith(`/reads/${name}`)),
          name,
        ).toHaveLength(1);
      }
    }),
);

it.live('refuses another product or article returned for a known identity before reading its details', () =>
  Effect.gen(function* wrongTarget() {
    const requested = '00000000-0000-4000-8000-000000000055';
    for (const [path, target] of [
      [`/products/${requested}?host=obchod.example.cz&language=cs`, product],
      [`/contents/about-us?host=obchod.example.cz&language=cs&contentId=${requested}&contentScope=TENANT`, content],
      [`/contents/terms?host=obchod.example.cz&language=cs&contentId=${productId}&contentScope=TENANT`, content],
      [`/contents/about-us?host=obchod.example.cz&language=cs&contentId=${productId}&contentScope=CHANNEL`, content],
    ] as const) {
      const registry = registryAnswering(
        bound({ address: { ...address, target }, routing: { indexable: true, languages: [route] } }),
      );
      const owners: Owners = (request) => registry(request) ?? scopedPageOwner(request);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send({ ...readHome, path });
      expect(answer.status, path).toBe(503);
      expect(codeOf(answer.text)).toBe('AUTHORIZATION_UNAVAILABLE');
      expect(answer.text).not.toContain(productId);
      expect(answer.text).not.toContain(address.path);
      for (const name of ['storefront-product-visibility', 'customer-product-detail', 'published-content']) {
        expect(
          wire.calls.some(({ pathname }) => pathname.endsWith(`/reads/${name}`)),
          name,
        ).toBe(false);
      }
    }
  }),
);

describe('identifier reads include their own verified public destinations', () => {
  const paths = [
    `/products/${productId}?locale=cs-CZ`,
    '/contents/about-us?language=cs',
    `/products/${productId}/contents/about-us?language=cs`,
  ] as const;
  const language = { ...route, catalogLocale: 'sk-SK', language: 'sk', urlSegment: 'sk' };
  const alternate = { host: route.preferredHost, language: 'sk', path: '/sk/detail' };
  const ownersFor =
    (index: number, addressOverrides: Record<string, Schema.Json> = {}): Owners =>
    (request) => {
      if (request.pathname.endsWith('/reads/published-content')) {
        const { language: requested } = Schema.decodeUnknownSync(Schema.Struct({ language: Schema.String }))(
          request.body,
        );
        const { subject, ...page } = scopedPage(requested);
        return json(200, {
          ...page,
          blocks: [],
          ...(index === 2 ? { subject, use: { subject, useKey: 'about-us' } } : { use: { useKey: 'about-us' } }),
        });
      }
      if (request.pathname.endsWith('/reads/storefront-application-hosts')) {
        return json(
          200,
          bound({
            address: {
              _tag: 'FOUND',
              alternates: [alternate],
              disposition: 'CANONICAL',
              host: route.preferredHost,
              path: '/cs/detail',
              revision: 7,
              target: [product, content, { ...content, productId }][index] ?? content,
              ...addressOverrides,
            },
            routing: { indexable: true, languages: [route, language] },
          }),
        );
      }
      return scopedPageOwner(request);
    };

  it.live('returns metadata on all three existing flat item responses without rereading the primary', () =>
    Effect.gen(function* metadata() {
      for (const [index, path] of paths.entries()) {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ownersFor(index));
        const response = yield* wire.send({ ...readHome, path });
        expect(response.status, response.text).toBe(200);
        const answer = decodeJson(response.text);
        expect(answer).toMatchObject({
          alternates: {
            entries: [{ ...alternate, url: 'https://obchod.example.cz/sk/detail' }],
            revision: 7,
            status: 'COMPLETE',
          },
          canonicalUrl: 'https://obchod.example.cz/cs/detail',
        });
        for (const field of ['page', 'binding', 'routing', 'hosts', 'target', 'context', '_tag']) {
          expect(answer).not.toHaveProperty(field);
        }
        expect(answer).toMatchObject(
          index === 0
            ? {
                channel: 'B2C',
                locale: 'cs-CZ',
                name: 'Test',
                notices: [],
                productId,
                variants: [],
                visibilityContext: 'PUBLIC',
              }
            : { contentId: productId, kind: 'PAGE', language: 'cs', title: 'Page', useKey: 'about-us' },
        );
        const primaryReads = wire.calls.filter((call) =>
          index === 0
            ? call.pathname.endsWith('/reads/customer-product-detail') &&
              Predicate.hasProperty(call.body, 'locale') &&
              call.body.locale === 'cs-CZ'
            : call.pathname.endsWith('/reads/published-content') &&
              Predicate.hasProperty(call.body, 'language') &&
              call.body.language === 'cs',
        );
        expect(primaryReads).toHaveLength(1);
        const lookup = wire.calls.find((call) => Predicate.hasProperty(call.body, 'lookup'));
        const subjectSuffix = index === 2 ? `/product:${productId}` : '';
        expect(lookup?.body).toMatchObject({
          lookup: {
            language: 'cs',
            selector: {
              _tag: 'TARGET',
              reference: index === 0 ? `product:${productId}` : `content:${productId}/about-us/tenant${subjectSuffix}`,
            },
          },
        });
      }
    }),
  );

  it.live('withholds a flat text once Content refuses its context for an alternative, and only then', () =>
    Effect.gen(function* refusedAlternative() {
      for (const index of [1, 2]) {
        for (const refused of [true, false]) {
          const normal = ownersFor(index);
          const alternative = refused ? refusedNote.forbidden : refusedNote.offline;
          const owners: Owners = (request) =>
            request.pathname.endsWith('/reads/published-content') &&
            Predicate.hasProperty(request.body, 'language') &&
            request.body.language === 'sk'
              ? alternative()
              : normal(request);
          const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
          const response = yield* wire.send({ ...readHome, path: paths[index] ?? paths[1] });
          expect(response.status, response.text).toBe(refused ? 403 : 200);
          expect(decodeJson(response.text)).toMatchObject(
            refused ? { code: 'STOREFRONT_NOT_PERMITTED' } : { alternates: { status: 'UNAVAILABLE' }, title: 'Page' },
          );
        }
      }
    }),
  );

  it.live('never gives scoped nonarticle texts self links or a new routing dependency', () =>
    Effect.gen(function* scopedTexts() {
      for (const [index, path] of paths.entries()) {
        if (index === 0) {
          continue;
        }
        const normal = ownersFor(index);
        const owners: Owners = (request) => {
          if (request.pathname.endsWith('/reads/published-content')) {
            const { subject, ...page } = scopedPage('cs');
            return json(200, {
              ...page,
              blocks: [],
              kind: 'NAMED_BLOCK',
              ...(index === 2 ? { subject, use: { subject, useKey: 'about-us' } } : { use: { useKey: 'about-us' } }),
            });
          }
          return normal(request);
        };
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const response = yield* wire.send({ ...readHome, path });
        expect(response.status, response.text).toBe(200);
        expect(decodeJson(response.text)).not.toHaveProperty('canonicalUrl');
        expect(decodeJson(response.text)).not.toHaveProperty('alternates');
        expect(
          wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/storefront-application-hosts')),
        ).toHaveLength(0);
      }
    }),
  );

  it.live('keeps the primary URL when an alternative is untranslated or cannot be verified', () =>
    Effect.gen(function* optionalAlternatives() {
      for (const unavailable of [false, true]) {
        const normal = ownersFor(0);
        const owners: Owners = (request) => {
          if (
            request.pathname.endsWith('/reads/customer-product-detail') &&
            Predicate.hasProperty(request.body, 'locale') &&
            request.body.locale === 'sk-SK'
          ) {
            return unavailable
              ? ownerUnavailable('CustomerProductDetailUnavailableProblem')
              : json(200, {
                  locale: 'sk-SK',
                  productId,
                  translationStatus: 'MISSING_TRANSLATION',
                  variants: [],
                });
          }
          return normal(request);
        };
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const response = yield* wire.send({ ...readHome, path: paths[0] });
        expect(response.status, response.text).toBe(200);
        expect(decodeJson(response.text)).toMatchObject({
          alternates: { entries: [], revision: 7, status: unavailable ? 'UNAVAILABLE' : 'COMPLETE' },
          canonicalUrl: 'https://obchod.example.cz/cs/detail',
          productId,
        });
      }
    }),
  );

  it.live('keeps owner-confirmed nonaddressable representations flat and without invented links', () =>
    Effect.gen(function* noAddress() {
      for (const [index, path] of paths.entries()) {
        for (const tag of ['UNKNOWN', 'GONE']) {
          const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ownersFor(index, { _tag: tag }));
          const response = yield* wire.send({ ...readHome, path });
          expect(response.status, response.text).toBe(200);
          expect(decodeJson(response.text)).not.toHaveProperty('canonicalUrl');
          expect(decodeJson(response.text)).not.toHaveProperty('alternates');
        }
      }
    }),
  );

  it.live('refuses Registry outages and mismatched resource or subject instead of returning missing links', () =>
    Effect.gen(function* failClosed() {
      for (const [index, path] of paths.entries()) {
        for (const failure of ['outage', 'identity', 'revision']) {
          let bindings = 0;
          const normal = ownersFor(
            index,
            failure === 'identity'
              ? {
                  target:
                    index === 0
                      ? { ...product, productId: client.tenantId }
                      : { ...content, productId: client.tenantId },
                }
              : {},
          );
          const owners: Owners = (request) => {
            if (request.pathname.endsWith('/reads/storefront-application-hosts')) {
              if (failure === 'outage') {
                return registryDown(request);
              }
              bindings += 1;
              if (failure === 'revision' && bindings > 1) {
                return json(
                  200,
                  bound({ address: { _tag: 'UNKNOWN' }, routing: { indexable: false, languages: [route, language] } }),
                );
              }
            }
            return normal(request);
          };
          const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
          const response = yield* wire.send({ ...readHome, path });
          expect(response.status, response.text).toBe(503);
          expect(response.text).not.toContain('canonicalUrl');
          expect(response.text).not.toContain('/cs/detail');
        }
      }
    }),
  );

  it.live('rejects ambiguous locale mappings instead of choosing a public language', () =>
    Effect.gen(function* ambiguousLocale() {
      const duplicateLocale = { ...language, catalogLocale: route.catalogLocale };
      const owners: Owners = (request) =>
        request.pathname.endsWith('/reads/storefront-application-hosts')
          ? json(200, bound({ routing: { indexable: true, languages: [route, duplicateLocale] } }))
          : scopedPageOwner(request);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const response = yield* wire.send({ ...readHome, path: paths[0] });
      expect(response.status, response.text).toBe(503);
      expect(codeOf(response.text)).toBe('STOREFRONT_CONFIGURATION_UNAVAILABLE');
    }),
  );
});
