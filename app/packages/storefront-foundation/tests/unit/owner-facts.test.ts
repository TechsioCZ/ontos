import { readLocalizedResource } from '@app/storefront-foundation/d24';
import { LocalizedProductResponseSchema } from '@app/commerce-storefront-api-contracts/host-bindings';
import { expect, it } from 'effect-rstest';

import {
  AvailabilityFacts,
  CategoryFacts,
  ContentFacts,
  MarketFacts,
  OwnerConfigurationError,
  OwnerIndeterminateError,
  OwnerRateLimitedError,
  OwnerResponseMismatchError,
  OwnerUnavailableError,
  PriceFacts,
  ProductFacts,
} from '@app/storefront-foundation/resolution';
import { makeStorefrontProblem, StorefrontProblemSchema } from '@app/commerce-storefront-api-contracts/problems';
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts/problems';
import { ContentUseSchema } from '@app/content-contracts/use';
import { ContentScopeSchema } from '@app/content-contracts/scope';
import type { ContentScope } from '@app/content-contracts/scope';
import { ProductCategoryRefSchema } from '@app/content-contracts/subject';
import { Layer, Duration, Effect, Fiber, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';

import { fakeNetwork, json } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { decodeProfile, shopHost, sellerOne, sellerTwo, marketOne, tenantA } from '../support/deployment.ts';
import {
  context,
  exampleBody,
  application,
  pageLayer,
  productId,
  productRef,
  unitId,
  variantId,
  variantRef,
} from '../support/page.ts';

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const isProduct = (seen: SeenRequest) => seen.url.pathname.endsWith(`/products/${productId}`);
const categoryRef = Schema.decodeUnknownSync(ProductCategoryRefSchema)({
  moduleId: 'commerce.catalog',
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'commerce.catalog.product-category',
  tenantId: tenantA,
});
const issued = (value: string) => json(200, { access_token: value, expires_in: 300, token_type: 'Bearer' });
/** An issuer that gives a new token each time it is asked. */
const tokenSequence = () => {
  let count = 0;
  return () => {
    count += 1;
    return issued(`token-${count}`);
  };
};
const marketIn = (seller: typeof sellerOne) =>
  context({ market: { marketId: marketOne, selectionSource: 'EXPLICIT', sellingLegalEntityId: seller } });
const problem = (key: string, status: number, query?: Record<string, string>) =>
  json(status, exampleBody(key, status, query));
/** Any declared refusal of the API, built by the contract's own constructor and encoded as the edge sends it. */
const refusal = (cause: StorefrontProblemCause, headers: Readonly<Record<string, string>> = {}) =>
  makeStorefrontProblem(cause, 'edge-correlation').pipe(
    Effect.flatMap(Schema.encodeEffect(StorefrontProblemSchema)),
    Effect.map((body) => json(body.status, body, headers)),
  );
const detailBody = exampleBody('products.detail', 200, { locale: 'cs-CZ' });
const product = [isProduct, json(200, detailBody)] as const;
const token = [isToken, issued('token-1')] as const;

const readProduct = (customerSession?: string) =>
  Effect.flatMap(Effect.service(ProductFacts), (facts) =>
    customerSession === undefined
      ? facts.read({ context: context(), productRef: productRef() })
      : facts.read({ context: context(), customerSession: Redacted.make(customerSession), productRef: productRef() }),
  );

const readProductOn = (network: ReturnType<typeof fakeNetwork>, session?: string) =>
  Effect.flatMap(Layer.build(pageLayer(network)), (page) => Effect.provideContext(readProduct(session), page));

const resourceContext = {
  context: { channel: 'B2C', choices: [], status: 'SELECTION_REQUIRED' },
  hostRevision: 3,
  indexable: true,
};
const unknownResource = { ...resourceContext, _tag: 'UNKNOWN' };

it.effect('sends scoped uses to the content collection in the same request as the homepage path', () =>
  Effect.gen(function* collection() {
    const network = fakeNetwork([
      token,
      [(seen) => seen.url.pathname.endsWith('/storefront/v1/contents'), json(200, unknownResource)],
    ]);
    const query = { homepageUses: 'TENANT:homepage,CHANNEL:banner', host: shopHost, path: '/cs' };
    const reply = yield* readLocalizedResource(decodeProfile(), query).pipe(
      Effect.provideContext(yield* Layer.build(pageLayer(network))),
    );
    expect(reply).toEqual({ outcome: 'ANSWER', value: { ...resourceContext, page: { _tag: 'UNKNOWN' } } });
    const requests = network.seen.filter((seen) => !isToken(seen));
    expect(requests.map(({ url }) => Object.fromEntries(url.searchParams))).toEqual([
      { host: shopHost, path: '/cs', uses: query.homepageUses },
    ]);
  }),
);

it.effect('rejects identifier answers to path reads without a second request', () =>
  Effect.gen(function* wrongMode() {
    const cases = [
      ['/cs/cs-product/drill', detailBody],
      ['/cs/cs-content/about-us', exampleBody('contents.read', 200)],
      ['/cs', { changePosition: 1, complete: true, entries: [] }],
    ] as const;
    for (const [path, body] of cases) {
      const network = fakeNetwork([token, [(seen) => !isToken(seen), json(200, body)]]);
      const error = yield* readLocalizedResource(decodeProfile(), { host: shopHost, path }).pipe(
        Effect.provideContext(yield* Layer.build(pageLayer(network))),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(OwnerResponseMismatchError);
      expect(network.seen.filter((seen) => !isToken(seen))).toHaveLength(1);
    }
  }),
);

it.effect('rejects localized answers to legacy product and content reads', () =>
  Effect.gen(function* wrongIdentifierMode() {
    const network = fakeNetwork([token, [(seen) => !isToken(seen), json(200, unknownResource)]]);
    const check = Effect.gen(function* identifiers() {
      const content = yield* ContentFacts;
      const pageUse = yield* Schema.decodeUnknownEffect(ContentUseSchema)({ useKey: 'about-us' });
      expect(yield* Effect.flip(readProduct())).toBeInstanceOf(OwnerResponseMismatchError);
      expect(
        yield* Effect.flip(content.read({ context: context(), pageUse, scope: { kind: 'TENANT' } })),
      ).toBeInstanceOf(OwnerResponseMismatchError);
    });
    yield* check.pipe(Effect.provideContext(yield* Layer.build(pageLayer(network))));
    expect(network.seen.filter((seen) => !isToken(seen))).toHaveLength(2);
  }),
);

it.effect('reads a Product with the headers of its own context and nothing of a visitor', () =>
  Effect.gen(function* publicRead() {
    const network = fakeNetwork([token, product]);
    const answer = yield* readProductOn(network, 'portal-session-secret');
    expect(answer.outcome).toBe('DISCLOSED');
    const sent = network.seen.find(isProduct);
    expect(sent?.url.pathname).toBe(`/commerce-storefront-api-api/storefront/v1/products/${productId}`);
    expect(sent?.url.searchParams.get('locale')).toBe('cs-CZ');
    expect(sent?.url.searchParams.has('marketId')).toBe(false);
    expect(sent?.headers['authorization']).toBe('Bearer token-1');
    expect(sent?.headers['ontos-channel']).toBe('B2C');
    expect(sent?.headers['x-correlation-id']).toBe('page-1');
    const names = Object.keys(sent?.headers ?? {});
    for (const forbidden of ['origin', 'cookie', 'ontos-customer-session', 'referer', 'x-forwarded-host', 'host']) {
      expect(names).not.toContain(forbidden);
    }
    expect(JSON.stringify(sent)).not.toContain('portal-session-secret');
  }),
);

it.effect('answers a hidden and an absent Product the same way, with the API code kept for the server', () =>
  Effect.gen(function* hiddenProduct() {
    const network = fakeNetwork([token, [isProduct, problem('products.availability', 404)]]);
    const answer = yield* readProductOn(network);
    expect(answer).toEqual({
      correlationId: 'example-correlation-1',
      outcome: 'NOT_DISCLOSED',
      ownerCode: 'PRODUCT_NOT_FOUND_OR_VISIBLE',
    });
  }),
);

it.effect('never sends a Tenant reference that is not the application’s', () =>
  Effect.gen(function* foreign() {
    const network = fakeNetwork([token, product]);
    const foreignTenant = '0198c000-0000-7000-8000-0000000000ff';
    const answer = yield* Effect.flatMap(Effect.service(ProductFacts), (facts) =>
      facts.read({ context: context(), productRef: productRef(foreignTenant) }),
    ).pipe(Effect.provideContext(yield* Layer.build(pageLayer(network))));
    expect(answer).toEqual({ outcome: 'NOT_DISCLOSED' });
    expect(network.seen).toHaveLength(0);
  }),
);

it.effect('refuses a request context that is not the deployment’s application, Channel or Tenant', () =>
  Effect.gen(function* spoofed() {
    const network = fakeNetwork([token, product]);
    const others = [
      context({ channel: 'B2B' }),
      context({
        application: { ...context().application, storefrontApplicationId: '0198c000-0000-7000-8000-0000000000ee' },
      }),
      context({ application: { ...context().application, tenantId: '0198c000-0000-7000-8000-0000000000ff' } }),
    ];
    for (const other of others) {
      const error = yield* Effect.flatMap(Effect.service(ProductFacts), (facts) =>
        facts.read({ context: other, productRef: productRef() }),
      ).pipe(Effect.provideContext(yield* Layer.build(pageLayer(network))), Effect.flip);
      expect(error).toBeInstanceOf(OwnerConfigurationError);
    }
    expect(network.seen).toHaveLength(0);
  }),
);

const fails = (answer: Response) => {
  const network = fakeNetwork([token, [isProduct, answer]]);
  return { network, run: readProductOn(network).pipe(Effect.flip) };
};

it.effect('tells an owner that cannot verify from one that is down, and neither from a missing Product', () =>
  Effect.gen(function* distinguish() {
    const cases = [
      [{ code: 'ASSORTMENT_VERIFICATION_UNAVAILABLE' }, OwnerIndeterminateError],
      [{ code: 'AUTHORIZATION_UNAVAILABLE' }, OwnerIndeterminateError],
      [{ code: 'PRODUCT_DATA_UNAVAILABLE' }, OwnerUnavailableError],
      [{ code: 'OWNER_SERVICE_TIMEOUT' }, OwnerUnavailableError],
      [{ code: 'INTERNAL_ERROR' }, OwnerUnavailableError],
      [{ code: 'STOREFRONT_NOT_CURRENT' }, OwnerConfigurationError],
      [{ code: 'STOREFRONT_NOT_PERMITTED' }, OwnerConfigurationError],
      [{ code: 'STOREFRONT_CHANNEL_FORBIDDEN' }, OwnerConfigurationError],
      [{ code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' }, OwnerConfigurationError],
      [{ code: 'ORIGIN_NOT_ALLOWED' }, OwnerConfigurationError],
      [{ code: 'REQUEST_INVALID' }, OwnerConfigurationError],
    ] as const;
    for (const [cause, expected] of cases) {
      const { run } = fails(yield* refusal(cause));
      const error = yield* run;
      expect(error).toBeInstanceOf(expected);
      expect(error).toMatchObject({ ownerCode: cause.code });
    }
  }),
);

it.effect('refuses a code the contract does not declare for the operation instead of trusting what it says', () =>
  Effect.gen(function* undeclared() {
    const { run } = fails(yield* refusal({ code: 'ACTION_COMMIT_UNCONFIRMED' }));
    expect(yield* run).toBeInstanceOf(OwnerResponseMismatchError);
  }),
);

it.effect('answers an application fault as a configuration fault and never as a sign-in or a passed-on challenge', () =>
  Effect.gen(function* applicationFault() {
    const { network, run } = fails(
      yield* refusal({ code: 'STOREFRONT_AUTHENTICATION_FAILED' }, { 'www-authenticate': 'Bearer realm="ontos"' }),
    );
    const error = yield* run;
    expect(error).toBeInstanceOf(OwnerConfigurationError);
    expect(JSON.stringify(error)).not.toContain('Bearer');
    // The client was refused once with its old token: it asked the issuer for a new one, once, and then stopped.
    expect(network.seen.filter(isToken)).toHaveLength(2);
    expect(network.seen.filter(isProduct)).toHaveLength(2);
  }),
);

it.effect('answers a refused client at the issuer as a configuration fault', () =>
  Effect.gen(function* revoked() {
    const network = fakeNetwork([[isToken, json(401, { error: 'invalid_client', status: 401 })], product]);
    const error = yield* readProductOn(network).pipe(Effect.flip);
    expect(error).toBeInstanceOf(OwnerConfigurationError);
    expect(network.seen.filter(isProduct)).toHaveLength(0);
  }),
);

it.effect('renews the token once when the API refuses a token the issuer had given', () =>
  Effect.gen(function* renewal() {
    const revoked = yield* refusal({ code: 'STOREFRONT_AUTHENTICATION_FAILED' });
    const network = fakeNetwork([
      [isToken, tokenSequence()],
      [
        isProduct,
        (seen) => (seen.headers['authorization'] === 'Bearer token-1' ? revoked.clone() : json(200, detailBody)),
      ],
    ]);
    const answer = yield* readProductOn(network);
    expect(answer.outcome).toBe('DISCLOSED');
    expect(network.seen.filter(isProduct).map((seen) => seen.headers['authorization'])).toEqual([
      'Bearer token-1',
      'Bearer token-2',
    ]);
  }),
);

it.effect('repeats a read the API asked to delay by a short Retry-After, within a bounded number of attempts', () =>
  Effect.gen(function* retry() {
    const busy = yield* refusal({ code: 'REQUEST_LIMIT_EXCEEDED' }, { 'retry-after': '1' });
    const network = fakeNetwork([
      token,
      [isProduct, (_seen, attempt) => (attempt < 3 ? busy.clone() : json(200, detailBody))],
    ]);
    const fiber = yield* readProductOn(network).pipe(Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(3));
    const answer = yield* Fiber.join(fiber);
    expect(answer.outcome).toBe('DISCLOSED');
    expect(network.seen.filter(isProduct)).toHaveLength(3);
  }),
);

it.effect('gives up after three attempts, and at once when the delay asked for is longer than a page can hold', () =>
  Effect.gen(function* giveUp() {
    const short = yield* refusal({ code: 'REQUEST_LIMIT_EXCEEDED' }, { 'retry-after': '1' });
    const network = fakeNetwork([token, [isProduct, short]]);
    const fiber = yield* readProductOn(network).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(5));
    expect(yield* Fiber.join(fiber)).toBeInstanceOf(OwnerRateLimitedError);
    expect(network.seen.filter(isProduct)).toHaveLength(3);

    const long = yield* refusal({ code: 'REQUEST_LIMIT_EXCEEDED' }, { 'retry-after': '30' });
    const patient = fakeNetwork([token, [isProduct, long]]);
    const error = yield* readProductOn(patient).pipe(Effect.flip);
    expect(error).toBeInstanceOf(OwnerRateLimitedError);
    expect(error).toMatchObject({ retryAfterSeconds: 30 });
    expect(patient.seen.filter(isProduct)).toHaveLength(1);
  }),
);

it.effect('never repeats a read without a delay stated by the API', () =>
  Effect.gen(function* noRetry() {
    const { network, run } = fails(yield* refusal({ code: 'PRODUCT_DATA_UNAVAILABLE' }));
    expect(yield* run).toBeInstanceOf(OwnerUnavailableError);
    expect(network.seen.filter(isProduct)).toHaveLength(1);
  }),
);

it.effect('spends no more calls than the page was given, retries included', () =>
  Effect.gen(function* budget() {
    const network = fakeNetwork([token, product]);
    const program = Effect.gen(function* twoReads() {
      const first = yield* readProduct();
      const second = yield* readProduct().pipe(Effect.flip);
      return { first, second };
    });
    const { first, second } = yield* program.pipe(Effect.provideContext(yield* Layer.build(pageLayer(network, 1))));
    expect(first.outcome).toBe('DISCLOSED');
    expect(second).toBeInstanceOf(OwnerUnavailableError);
    expect(network.seen.filter(isProduct)).toHaveLength(1);
  }),
);

it.effect('answers an answer that does not match the contract, or is for something else, as a mismatch', () =>
  Effect.gen(function* mismatch() {
    const answers = [
      json(200, { ...detailBody, productId: '99999999-9999-4999-8999-999999999999' }),
      json(200, { ...detailBody, locale: 'sk-SK' }),
      json(200, { not: 'a product' }),
      // C2-F06: a Product with no public name is a broken answer: no title is made up for it
      json(200, { ...detailBody, name: null }),
    ];
    for (const answer of answers) {
      const { run } = fails(answer);
      expect(yield* run).toBeInstanceOf(OwnerResponseMismatchError);
    }
  }),
);

it.effect('never discloses a Product from an answer it cannot read', () =>
  Effect.gen(function* unreadable() {
    const network = fakeNetwork([token], new Response('<html>bad gateway</html>', { status: 502 }));
    const error = yield* readProductOn(network).pipe(Effect.flip);
    expect(Schema.is(Schema.Union([OwnerResponseMismatchError, OwnerUnavailableError]))(error)).toBe(true);
  }),
);

const purchase = {
  context: context(),
  productRef: productRef(),
  quantity: '2',
  unitId,
  variantRef: variantRef(),
};

it.effect('uses the exact guest purchase in the product response without calling price or availability again', () =>
  Effect.gen(function* selected() {
    const network = fakeNetwork([]);
    const market = {
      marketId: marketOne,
      selectionSource: 'BOOTSTRAP_DEFAULT',
      sellingLegalEntityId: sellerOne,
    } as const;
    const ask = { ...purchase, context: context({ market }) };
    const response = yield* Schema.decodeUnknownEffect(LocalizedProductResponseSchema)({
      _tag: 'FOUND',
      alternates: { entries: [], revision: 1, status: 'COMPLETE' },
      canonicalUrl: 'https://shop.example.test/cs/cs-product/drill',
      catalogLocale: 'cs-CZ',
      context: { channel: 'B2C', choices: [], market, status: 'RESOLVED' },
      disposition: 'CANONICAL',
      host: 'shop.example.test',
      hostRevision: 3,
      indexable: true,
      language: 'cs-CZ',
      path: '/cs/cs-product/drill',
      product: exampleBody('products.detail', 200),
      purchase: {
        availability: exampleBody('products.availability', 200, { quantity: '2' }),
        price: exampleBody('products.price', 200, { quantity: '2' }),
      },
      revision: 1,
      variantId,
    });
    const check = Effect.gen(function* checkSelection() {
      const prices = yield* PriceFacts;
      const available = yield* AvailabilityFacts;
      expect(yield* prices.read(ask)).toMatchObject({
        facts: { amount: '24.90', outcome: 'PRICED' },
        outcome: 'DISCLOSED',
      });
      expect(yield* available.read(ask)).toMatchObject({ facts: { outcome: 'INDETERMINATE' }, outcome: 'DISCLOSED' });
      expect(yield* prices.read({ ...ask, customerSession: Redacted.make('signed-in') })).toEqual({
        outcome: 'NOT_DISCLOSED',
      });
      expect(yield* prices.read({ ...ask, quantity: '3' }).pipe(Effect.flip)).toBeInstanceOf(
        OwnerResponseMismatchError,
      );
      expect(yield* available.read({ ...ask, context: context() })).toEqual({ outcome: 'NOT_DISCLOSED' });
    });
    yield* check.pipe(Effect.provideContext(yield* Layer.build(pageLayer(network, 8, undefined, response))));
    expect(network.seen).toHaveLength(0);
  }),
);

it.effect('asks the price and the availability of the exact purchase and checks each answer is for it', () =>
  Effect.gen(function* exact() {
    const network = fakeNetwork([
      token,
      [
        (seen) => seen.url.pathname.endsWith('/price'),
        json(200, exampleBody('products.price', 200, { quantity: '2' })),
      ],
      [
        (seen) => seen.url.pathname.endsWith('/availability'),
        json(200, exampleBody('products.availability', 200, { quantity: '2' })),
      ],
    ]);
    const program = Effect.all([
      Effect.flatMap(Effect.service(PriceFacts), (facts) => facts.read(purchase)),
      Effect.flatMap(Effect.service(AvailabilityFacts), (facts) => facts.read(purchase)),
    ]);
    const [price, availability] = yield* program.pipe(Effect.provideContext(yield* Layer.build(pageLayer(network))));
    expect(price).toMatchObject({ facts: { amount: '24.90', outcome: 'PRICED' }, outcome: 'DISCLOSED' });
    expect(availability).toMatchObject({ facts: { outcome: 'INDETERMINATE' }, outcome: 'DISCLOSED' });
    const priceRequest = network.seen.find((seen) => seen.url.pathname.endsWith('/price'));
    expect(priceRequest?.url.pathname).toContain(`/products/${productId}/variants/${variantId}/price`);
    expect(Object.fromEntries(priceRequest?.url.searchParams ?? [])).toEqual({
      locale: 'cs-CZ',
      quantity: '2',
      unitId,
    });
  }),
);

it.effect('does not take a price for another quantity as the price of this one', () =>
  Effect.gen(function* otherQuantity() {
    const network = fakeNetwork([
      token,
      [
        (seen) => seen.url.pathname.endsWith('/price'),
        json(200, exampleBody('products.price', 200, { quantity: '2' })),
      ],
    ]);
    const error = yield* Effect.flatMap(Effect.service(PriceFacts), (facts) =>
      facts.read({ ...purchase, quantity: '3' }),
    ).pipe(Effect.provideContext(yield* Layer.build(pageLayer(network))), Effect.flip);
    expect(error).toBeInstanceOf(OwnerResponseMismatchError);
  }),
);

it.effect('uses the token of the seller of the explicit Market, and never one seller’s token for another', () =>
  Effect.gen(function* sellers() {
    const network = fakeNetwork([
      [isToken, tokenSequence()],
      [(seen) => seen.url.pathname.endsWith('/context'), json(200, exampleBody('context.read', 200))],
    ]);
    const program = Effect.gen(function* twoSellers() {
      yield* Effect.flatMap(Effect.service(MarketFacts), (facts) => facts.read({ context: marketIn(sellerOne) }));
      yield* Effect.flatMap(Effect.service(MarketFacts), (facts) => facts.read({ context: marketIn(sellerTwo) }));
      yield* Effect.flatMap(Effect.service(MarketFacts), (facts) => facts.read({ context: marketIn(sellerOne) }));
    });
    yield* program.pipe(Effect.provideContext(yield* Layer.build(pageLayer(network))));
    const forms = network.seen.filter(isToken).map((seen) => new URLSearchParams(seen.body).get('legal_entity_id'));
    expect(forms).toEqual([sellerOne, sellerTwo]);
    const used = network.seen
      .filter((seen) => seen.url.pathname.endsWith('/context'))
      .map((seen) => seen.headers['authorization']);
    expect(used).toEqual(['Bearer token-1', 'Bearer token-2', 'Bearer token-1']);
  }),
);

it.effect(
  'asks for a Market selection with both ids or neither, and reads the choices of a context that needs one',
  () =>
    Effect.gen(function* marketSelection() {
      const choices = {
        channel: 'B2C',
        choices: [{ channel: 'B2C', marketId: marketOne, sellingLegalEntityId: sellerOne }],
        status: 'SELECTION_REQUIRED',
      };
      const network = fakeNetwork([token, [(seen) => seen.url.pathname.endsWith('/context'), json(200, choices)]]);
      const answer = yield* Effect.flatMap(Effect.service(MarketFacts), (facts) =>
        facts.read({ context: context() }),
      ).pipe(Effect.provideContext(yield* Layer.build(pageLayer(network))));
      expect(answer).toEqual({
        facts: { choices: [{ marketId: marketOne, sellingLegalEntityId: sellerOne }], status: 'SELECTION_REQUIRED' },
        outcome: 'DISCLOSED',
      });
      expect(network.seen.find((seen) => seen.url.pathname.endsWith('/context'))?.url.search).toBe('');
    }),
);

it.effect(
  'reads Content of the Tenant, the Channel or the Storefront as the scope asked, and a Category not at all',
  () =>
    Effect.gen(function* contents() {
      const network = fakeNetwork([
        token,
        [(seen) => seen.url.pathname.endsWith('/contents/about-us'), json(200, exampleBody('contents.read', 200))],
      ]);
      const pageUse = yield* Schema.decodeUnknownEffect(ContentUseSchema)({ useKey: 'about-us' });
      const read = (scope: ContentScope) =>
        Effect.flatMap(Effect.service(ContentFacts), (facts) => facts.read({ context: context(), pageUse, scope }));
      const page = Layer.build(pageLayer(network));
      const scopeSent = () => network.seen.findLast((seen) => seen.url.pathname.endsWith('/contents/about-us'));
      const tenant = yield* read({ kind: 'TENANT' }).pipe(Effect.provideContext(yield* page));
      expect(tenant).toMatchObject({ outcome: 'DISCLOSED', servedScope: { kind: 'TENANT' } });
      expect(scopeSent()?.url.searchParams.has('contentScope')).toBe(false);
      const channel = yield* read({ channel: 'B2C', kind: 'CHANNEL' }).pipe(Effect.provideContext(yield* page));
      expect(channel).toMatchObject({ outcome: 'DISCLOSED', servedScope: { channel: 'B2C', kind: 'CHANNEL' } });
      expect(scopeSent()?.url.searchParams.get('contentScope')).toBe('CHANNEL');
      const storefront = yield* read({
        channel: 'B2C',
        kind: 'STOREFRONT',
        storefrontAppId: application.storefrontAppId,
      }).pipe(Effect.provideContext(yield* page));
      expect(storefront).toMatchObject({ outcome: 'DISCLOSED', servedScope: { kind: 'STOREFRONT' } });
      expect(scopeSent()?.url.searchParams.get('contentScope')).toBe('STOREFRONT');
      expect(scopeSent()?.url.searchParams.has('storefrontAppId')).toBe(false);
      expect(scopeSent()?.url.searchParams.has('channel')).toBe(false);
      const asked = network.seen.length;
      const foreign = [
        { channel: 'B2B', kind: 'CHANNEL' },
        { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'other-shop' },
      ] as const;
      for (const scope of foreign) {
        const failure = yield* read(yield* Schema.decodeUnknownEffect(ContentScopeSchema)(scope)).pipe(
          Effect.provideContext(yield* page),
          Effect.flip,
        );
        expect(failure).toBeInstanceOf(OwnerConfigurationError);
      }
      expect(network.seen).toHaveLength(asked);
      const category = yield* Effect.flatMap(Effect.service(CategoryFacts), (facts) =>
        facts.read({ categoryRef, context: context() }),
      ).pipe(Effect.provideContext(yield* page), Effect.flip);
      expect(category).toMatchObject({ capability: 'PRODUCT_CATEGORY_PUBLIC_READ' });
      const publicRead = yield* Effect.flatMap(Effect.service(CategoryFacts), (facts) => facts.publicRead).pipe(
        Effect.provideContext(yield* page),
        Effect.flip,
      );
      expect(publicRead).toMatchObject({ capability: 'PRODUCT_CATEGORY_PUBLIC_READ' });
      expect(network.seen.filter((seen) => seen.url.pathname.includes('/contents/'))).toHaveLength(3);
      expect(
        network.seen.find((seen) => seen.url.pathname.includes('/contents/'))?.url.searchParams.get('language'),
      ).toBe('cs-CZ');
    }),
);

it.effect('states the Content read missing for a Variant or a Category subject, and calls nobody for them', () =>
  Effect.gen(function* subjects() {
    const network = fakeNetwork([token]);
    const readSubject = (subject: typeof categoryRef | ReturnType<typeof variantRef>) =>
      Effect.flatMap(Layer.build(pageLayer(network)), (page) =>
        Effect.provideContext(
          Effect.flatMap(Effect.service(ContentFacts), (facts) =>
            facts.read({
              context: context(),
              pageUse: Schema.decodeUnknownSync(ContentUseSchema)({ subject, useKey: 'about-us' }),
              scope: { kind: 'TENANT' },
            }),
          ),
          page,
        ),
      ).pipe(Effect.flip);
    expect(yield* readSubject(variantRef())).toMatchObject({ capability: 'CONTENT_VARIANT_SUBJECT_READ' });
    expect(yield* readSubject(categoryRef)).toMatchObject({ capability: 'CONTENT_CATEGORY_SUBJECT_READ' });
    expect(network.seen.filter((seen) => seen.url.pathname.includes('/contents/'))).toHaveLength(0);
  }),
);

it.effect('tells a missing language from a text that is not published, and keeps the API code', () =>
  Effect.gen(function* languageMissing() {
    const network = fakeNetwork([
      token,
      [(seen) => seen.url.pathname.includes('/contents/'), yield* refusal({ code: 'CONTENT_LANGUAGE_MISSING' })],
    ]);
    const answer = yield* Effect.flatMap(Effect.service(ContentFacts), (facts) =>
      facts.read({
        context: context(),
        pageUse: Schema.decodeUnknownSync(ContentUseSchema)({ useKey: 'about-us' }),
        scope: { kind: 'TENANT' },
      }),
    ).pipe(Effect.provideContext(yield* Layer.build(pageLayer(network))));
    expect(answer).toMatchObject({ outcome: 'LANGUAGE_MISSING', ownerCode: 'CONTENT_LANGUAGE_MISSING' });
    expect(tenantA).toBeDefined();
  }),
);
