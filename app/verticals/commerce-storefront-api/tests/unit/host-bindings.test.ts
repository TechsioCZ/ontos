import { Effect, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { client, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners } from './storefront-wire-edge.ts';

/*
 * The host binding read (#1568): `GET /storefront/v1/context?view=routing` answers a storefront backend which application,
 * Tenant and Current hosts its own credential belongs to. Run on the real edge over a scripted Registry.
 */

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
  (request) =>
    request.pathname.endsWith('/reads/storefront-application-hosts') ? json(200, answer) : undefined;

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

const readHosts = { channel: 'B2C', method: 'GET', path: '/context?view=routing' } as const;

const DelegationSchema = Schema.Struct({
  audience: Schema.String,
  legalEntityScope: Schema.optionalKey(Schema.String),
});
const decodeDelegation = Schema.decodeUnknownSync(DelegationSchema);
const decodeCode = Schema.decodeUnknownSync(
  Schema.Struct({ code: Schema.String, storefrontLifecycle: Schema.optionalKey(Schema.String) }),
);
const codeOf = (text: string) => decodeCode(decodeJson(text)).code;
const lifecycleOf = (text: string) => decodeCode(decodeJson(text)).storefrontLifecycle;

describe('Host bindings read (#1568)', () => {
  it.live('answers the own application, its Tenant and only its Current hosts, ordered', () =>
    Effect.gen(function* own() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryAnswering(bound()));
      const answer = yield* wire.send(readHosts);
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual({
        hosts: [
          { host: 'a.example.cz', revision: 1 },
          { host: 'obchod.example.cz', revision: 3 },
        ],
        storefrontAppId: client.storefrontAppId,
        storefrontApplicationId,
        tenantId: client.tenantId,
      });
      // The request names nothing: the owner is asked with an empty body, as the verified client of the token.
      expect(wire.calls.map(({ body }) => body)).toStrictEqual([{}]);
      expect(
        wire.delegations
          .map((body) => decodeDelegation(body))
          .filter(({ audience }) => audience === 'storefront-registry')
          .map(({ legalEntityScope }) => legalEntityScope),
      ).toStrictEqual(['subject', 'tenant']);
    }),
  );

  it.live('only exposes enabled routes on current hosts and never substitutes another default', () =>
    Effect.gen(function* routing() {
      const route = {
        catalogLocale: 'cs-CZ',
        language: 'cs',
        namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
        preferredHost: 'obchod.example.cz',
      };
      const languages = [
        { ...route, enabled: true, language: 'sk', urlSegment: 'sk' },
        { ...route, enabled: false },
        { ...route, enabled: true, language: 'de', preferredHost: 'stary.example.cz', urlSegment: 'de' },
      ];
      const owner = registryAnswering(
        bound({ routing: { defaultLanguage: 'cs', indexable: true, languages, xDefaultLanguage: 'sk' } }),
      );
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owner);
      const answer = yield* wire.send(readHosts);
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toMatchObject({
        routing: {
          indexable: true,
          languages: [{ ...route, language: 'sk', urlSegment: 'sk' }],
          xDefaultLanguage: 'sk',
        },
      });
      expect(answer.text).not.toContain('defaultLanguage');
      expect(answer.text).not.toContain('enabled');
      const hidden = yield* makeWire(
        makeCommerceStorefrontApiApiRuntime,
        registryAnswering(
          bound({ routing: { defaultLanguage: 'cs', indexable: true, languages, xDefaultLanguage: 'cs' } }),
        ),
      );
      const disabled = yield* hidden.send(readHosts);
      expect(disabled.status).toBe(200);
      expect(disabled.text).not.toContain('xDefaultLanguage');
    }),
  );

  it.live('is available to the B2B Channel with the same answer', () =>
    Effect.gen(function* business() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryAnswering(bound()));
      const answer = yield* wire.send({ ...readHosts, channel: 'B2B' });
      const refused = yield* wire.send({
        ...readHosts,
        channel: 'B2B',
        path: '/context?view=routing&language=cs&target=homepage',
      });
      expect([refused.status, codeOf(refused.text)]).toStrictEqual([403, 'STOREFRONT_CHANNEL_FORBIDDEN']);
      expect(answer.status).toBe(200);
    }),
  );

  it.live('refuses a host, application or Tenant a request names, as every Content route does, before any owner', () =>
    Effect.gen(function* selectors() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryAnswering(bound()));
      for (const query of [
        '?host=other.example.cz',
        '?tenantId=1',
        '?storefrontAppId=shop-b',
        '?contentScope=TENANT',
      ]) {
        const answer = yield* wire.send({ ...readHosts, path: `/context?view=routing&${query.slice(1)}` });
        expect([query, answer.status, codeOf(answer.text)]).toStrictEqual([query, 400, 'REQUEST_INVALID']);
      }
      expect(wire.calls).toStrictEqual([]);
      expect((yield* wire.send(readHosts)).status).toBe(200);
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
        const sent = yield* wire.send(readHosts);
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
        const sent = yield* wire.send(readHosts);
        expect([sent.status, codeOf(sent.text)]).toStrictEqual([503, 'AUTHORIZATION_UNAVAILABLE']);
        expect(sent.text).not.toContain('obchod.example.cz');
      }
    }),
  );

  it.live('answers a Registry outage and an owner refusal as typed failures, never as an empty list', () =>
    Effect.gen(function* outage() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, registryDown);
      const sent = yield* wire.send(readHosts);
      expect(sent.status).toBe(503);
      expect(sent.text).not.toContain('"hosts"');
    }),
  );
});

describe('Address resolution (#2244)', () => {
  it.live('checks the public routing snapshot again before disclosing an alternate', () =>
    Effect.gen(function* snapshotCheck() {
      const language = {
        catalogLocale: 'cs-CZ',
        enabled: true,
        language: 'cs',
        namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
        preferredHost: 'obchod.example.cz',
      };
      const address = {
        _tag: 'FOUND',
        disposition: 'CANONICAL',
        host: language.preferredHost,
        path: '/',
        revision: 1,
        target: { kind: 'HOMEPAGE' },
      };
      const routing = { indexable: true, languages: [language] };
      let designated = true;
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (request) =>
        registryAnswering(
          bound({
            address,
            routing: designated ? { ...routing, xDefaultLanguage: 'cs' } : routing,
          }),
        )(request),
      );
      const snapshot = Schema.decodeUnknownSync(
        Schema.Struct({ routing: Schema.Struct({ bindingSnapshot: Schema.String }) }),
      )(decodeJson((yield* wire.send(readHosts)).text)).routing.bindingSnapshot;
      const ask = () =>
        wire.send({
          ...readHosts,
          path: `/context?view=routing&target=homepage&language=cs&bindingSnapshot=${snapshot}`,
        });
      expect((yield* ask()).status).toBe(200);
      designated = false;
      const stale = yield* ask();
      expect(stale.status).toBe(503);
      expect(codeOf(stale.text)).toBe('STOREFRONT_CONFIGURATION_UNAVAILABLE');
    }),
  );

  it.live('returns one hop to the preferred host and withholds disabled languages', () =>
    Effect.gen(function* addresses() {
      const route = {
        catalogLocale: 'cs-CZ',
        enabled: true,
        language: 'cs',
        namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
        preferredHost: 'obchod.example.cz',
      };
      const address = {
        _tag: 'FOUND',
        disposition: 'TEMPORARY',
        host: route.preferredHost,
        path: '/',
        revision: 1,
        target: { kind: 'HOMEPAGE' },
      };
      const wire = yield* makeWire(
        makeCommerceStorefrontApiApiRuntime,
        registryAnswering(bound({ address, routing: { indexable: true, languages: [route] } })),
      );
      const send = (query: string) => wire.send({ ...readHosts, path: `/context?view=routing&${query}` });
      const answer = yield* send('host=a.example.cz&path=%2Fakce&language=cs');
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual({ ...address, language: 'cs' });
      expect(wire.calls.map(({ body }) => body)).toStrictEqual([
        {
          lookup: {
            channel: 'B2C',
            language: 'cs',
            selector: { _tag: 'ADDRESS', host: 'a.example.cz', path: '/akce' },
          },
        },
      ]);
      const choice = '5f75101b-8a33-423d-8589-b1c3244710ba';
      expect((yield* send(`target=homepage&language=cs&variantId=${choice}&hintVariantId=${choice}`)).status).toBe(400);
      const invalid = decodeJson((yield* send(`target=homepage&language=cs&variantId=${choice}`)).text);
      expect(Predicate.isTagged(invalid, 'UNKNOWN')).toBe(true);
      const missing = decodeJson((yield* send('host=a.example.cz&path=%2Fakce&language=en')).text);
      expect(Predicate.isTagged(missing, 'UNKNOWN')).toBe(true);
      expect((yield* send('target=homepage&host=a.example.cz&path=%2F&language=cs')).status).toBe(400);
      expect((yield* send('target=homepage&language=cs&tenantId=foreign')).status).toBe(400);
    }),
  );
});

const productId = '33333333-3333-4333-8333-333333333333';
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
    const { locale } = Schema.decodeUnknownSync(Schema.Struct({ locale: Schema.String }))(request.body);
    return json(200, { locale, name: 'Test', productId, translationStatus: 'PRESENT', variants: [] });
  }
  if (request.pathname.endsWith('/reads/storefront-product-listing')) {
    return json(200, { channel: 'B2C', disclosableProductIds: [], marketId: client.tenantId, outcome: 'EVALUATED' });
  }
  if (request.pathname.endsWith('/reads/published-content')) {
    const { language } = Schema.decodeUnknownSync(Schema.Struct({ language: Schema.String }))(request.body);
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
  it.live('measures all 47 owner attempts and discards an incomplete set one attempt below the cap', () =>
    Effect.gen(function* maximum() {
      for (const addressAttempts of [47, 46]) {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, scopedPageOwner, { addressAttempts });
        const path = `/context?view=routing&language=cs&target=content:${productId}/about-us/tenant/product:${productId}`;
        const plain = yield* wire.send({ ...readHosts, path });
        expect(plain.status).toBe(200);
        expect(wire.delegations).toHaveLength(7);
        const answer = yield* wire.send({ ...readHosts, path: `${path}&alternates=true` });
        expect(decodeJson(answer.text)).toMatchObject({
          alternates: {
            entries: addressAttempts === 47 ? assigned : [],
            revision: 7,
            status: addressAttempts === 47 ? 'COMPLETE' : 'LIMIT_REACHED',
          },
          path: '/cs/page',
        });
        expect(wire.delegations).toHaveLength(7 + addressAttempts);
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
      const send = (flag: string) =>
        wire.send({ ...readHosts, path: `/context?view=routing&language=cs&target=homepage&alternates=${flag}` });
      expect((yield* send('false')).status).toBe(400);
      expect((yield* send('true&alternates=true')).status).toBe(400);
      const response = yield* send('true');
      expect(decodeJson(response.text)).toMatchObject({
        alternates: { entries: [], revision: 7, status: 'LIMIT_REACHED' },
        path: '/cs',
      });
      expect(wire.calls).toHaveLength(1);
    }),
  );

  it.live('verifies opt-in translations without exposing an unavailable language or losing the primary', () =>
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
      const send = (suffix: string) =>
        wire.send({ ...readHosts, path: `/context?view=routing&language=cs&target=product:${productId}${suffix}` });
      const plain = yield* send('');
      expect(plain.status).toBe(200);
      expect(plain.text).not.toContain('alternates');
      expect(wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/customer-product-detail'))).toHaveLength(1);
      const lookup = () => send('&alternates=true');
      expect(decodeJson((yield* lookup()).text)).toMatchObject({
        alternates: { entries: [alternate], revision: 4, status: 'COMPLETE' },
        path: '/cs/produkt/vrtacka',
      });
      translated = false;
      const hidden = yield* lookup();
      expect(decodeJson(hidden.text)).toMatchObject({
        alternates: { entries: [], revision: 4, status: 'COMPLETE' },
        path: '/cs/produkt/vrtacka',
      });
      expect(hidden.text).not.toContain(alternate.path);
      down = true;
      expect(decodeJson((yield* lookup()).text)).toMatchObject({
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
      for (const selector of [
        `target=product:${productId}`,
        'host=a.example.cz&path=/cs/favicon.ico',
        'host=a.example.cz&path=/en/produkt/item',
      ]) {
        const answer = yield* wire.send({ ...readHosts, path: `/context?view=routing&language=cs&${selector}` });
        expect(Predicate.isTagged(decodeJson(answer.text), 'UNKNOWN')).toBe(true);
      }
      expect(wire.calls.every(({ pathname }) => pathname.endsWith('/reads/storefront-application-hosts'))).toBe(true);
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
              ...readHosts,
              path: `/context?view=routing&host=a.example.cz&path=${encodeURIComponent(path)}&language=cs`,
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
              expect(Predicate.isTagged(decodeJson(hidden.text), 'UNKNOWN')).toBe(true);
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
