import { Clock, Effect, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { IssuedPurchasingContextViewSchema } from '@app/commerce-customer-context-contracts/purchasing-context';
import { StorefrontCatalogPricesSchema } from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { CATALOG_PAGE_PRICES_USE_HEADER } from '@app/pricing-contracts/catalog-page-prices';
import { readOptionalPrice } from '../../api/ingress/product-price.ts';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { preparedQuantity, purchaseOwner, unitId, variantId } from './localized-purchase-owner.ts';
import { client, decodeJson, json, makeWire, STOREFRONT_ORIGIN } from './storefront-wire-edge.ts';
import type { Owners, Sent } from './storefront-wire-edge.ts';

const { tenantId } = client;
const marketId = tenantId;
const productId = '33333333-3333-4333-8333-333333333333';
const second = '66666666-6666-4666-8666-666666666666';
const priceGroupId = '77777777-7777-4777-8777-777777777777';
const observedAt = '2026-12-01T08:00:00.000Z';
const items = [variantId, second].map((id) => ({ productId, unitId, variantId: id }));
const ask = (customer = false, selected = items): Sent => ({
  body: { customer, items: selected, locale: 'cs-CZ', marketId },
  channel: 'B2C',
  headers: customer ? { origin: STOREFRONT_ORIGIN } : { 'ontos-customer-session': null, origin: STOREFRONT_ORIGIN },
  method: 'POST',
  path: '/catalog-reads/prices',
});
const ref = (kind: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${kind}`,
  tenantId,
});
const selections = items.map((item) => ({
  catalogSelection: { productRef: ref('product', productId), variantRef: ref('variant', item.variantId) },
  unitBasis: { quantity: '1', unitRef: ref('product-unit', unitId) },
}));
const page = (customer: boolean) => ({
  _tag: 'CATALOG_PAGE_PRICED',
  dealerDiscountBps: customer ? 250 : 0,
  effectiveAt: observedAt,
  prices: [
    {
      ...selections[0],
      _tag: 'PRICE_FOUND',
      channelId: 'B2C',
      priceGroupSelector: customer
        ? {
            kind: 'PRICE_GROUP',
            priceGroupRef: {
              moduleId: 'pricing.price-group-catalog',
              resourceId: priceGroupId,
              resourceType: 'pricing.price-group-catalog.price-group',
              tenantId,
            },
          }
        : { kind: 'NO_GROUP' },
      priceRef: {
        moduleId: 'commerce.pricing',
        resourceId: productId,
        resourceType: 'commerce.pricing.price',
        tenantId,
      },
      priceRevision: {
        effectiveFrom: observedAt,
        monetaryAmount: { amount: customer ? '180' : '200', currencyCode: 'CZK' },
        monetaryBoundary: 'PRE_TAX',
        revision: 1,
        revisionId: productId,
      },
      quantityTiers: {
        _tag: 'QUANTITY_TIERS_CURRENT',
        tiers: customer
          ? []
          : [
              {
                monetaryBoundary: 'PRE_TAX',
                thresholdQuantity: '10',
                unitPrice: { amount: '190', currencyCode: 'CZK' },
              },
            ],
      },
    },
    { ...selections[1], _tag: 'NO_APPLICABLE_PRICE', retryable: false },
  ],
});
const purchase = purchaseOwner(productId);
const listing = (disclosableProductIds: string[]) =>
  json(200, { channel: 'B2C', disclosableProductIds, marketId, outcome: 'EVALUATED' });
const listed = (selected: typeof items) =>
  json(200, {
    count: 1,
    items: [
      {
        catalogReady: true,
        lifecycle: 'ACTIVE',
        localized: { kind: 'PRESENT', locale: 'cs-CZ' },
        productRef: ref('product', productId),
        variants: selected.map((item) => ({
          lifecycle: 'ACTIVE',
          unit: { unitId },
          variantRef: ref('variant', item.variantId),
        })),
      },
    ],
  });
const category = (id: string) => ({
  category: 'cz-standard-goods',
  factRef: 'tax',
  factRevisionRef: '1',
  observedAt,
  outcome: 'STATED',
  productId,
  statedSince: '2026-01-01T00:00:00.000Z',
  variantId: id,
});
const net = {
  currencyCode: 'CZK',
  monetaryBoundary: 'PRE_TAX',
  netAmount: '200',
  observedAt,
  outcome: 'PRICED',
  ownerRevision: '1',
  schedule: {
    baseNetAmount: '200',
    priceId: productId,
    revisionId: productId,
    tiers: [{ netAmount: '190', thresholdQuantity: '10' }],
  },
};
const gross = {
  currencyCode: 'CZK',
  grossAmount: '242',
  observedAt,
  outcome: 'GROSS',
  ownerRevision: '1',
  vatRatePercent: '21',
};
const absent = { outcome: 'NO_PRICE', reason: 'PRICE_ABSENT' };
const ownersFor =
  (selected: typeof items, prices: Schema.Json[] = selected.map(() => net), tax: Schema.Json = gross): Owners =>
  (call) => {
    const { pathname } = call;
    if (pathname.endsWith('/storefront-product-listing')) {
      return listing([productId]);
    }
    if (pathname.endsWith('/product-page')) {
      return listed(selected);
    }
    if (pathname.endsWith('/catalog-page-prices')) {
      return json(200, page(true));
    }
    if (pathname.endsWith('/quantity-preparation')) {
      return json(200, { items: selected.map(({ variantId: id }) => preparedQuantity(productId, id)) });
    }
    if (pathname.endsWith('/catalog-tax-category')) {
      return json(200, { items: selected.map(({ variantId: id }) => category(id)) });
    }
    if (pathname.endsWith('/public-offer-price')) {
      return json(200, { items: prices });
    }
    if (pathname.endsWith('/public-gross-price')) {
      return json(200, {
        items: Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(Schema.Json) }))(call.body).items.map(
          () => tax,
        ),
      });
    }
    return purchase(call);
  };
const owners = ownersFor(items, [net, absent]);

const decodeAudience = Schema.decodeUnknownSync(Schema.Struct({ audience: Schema.String }));
/** Credentials issued for the owners of a price; the shared Current application may renew in the background. */
const ownerDelegations = (delegations: readonly Schema.Json[]) =>
  delegations.filter((body) => decodeAudience(body).audience !== 'storefront-registry').length;

describe('exact page prices', () => {
  it.live(
    'RD-04 reads a public price list once, preserving Tax, breaks, business absence and the portal admission',
    () =>
      Effect.gen(function* priced() {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        for (const customer of [false, true]) {
          const question = ask(customer);
          const answer = yield* wire.send({
            ...question,
            headers: { ...question.headers, [CATALOG_PAGE_PRICES_USE_HEADER]: 'amounts' },
          });
          expect(decodeJson(answer.text)).toMatchObject({
            currencyCode: 'CZK',
            items: [
              {
                ...items[0],
                baseNetAmount: '200',
                display: { amount: '200', taxInclusive: { amount: '242', vatRatePercent: '21' } },
                outcome: 'PRICED',
                tiers: [{ netAmount: '190', thresholdQuantity: '10' }],
              },
              { ...items[1], outcome: 'NO_PRICE' },
            ],
            marketId,
          });
          if (customer) {
            expect(decodeJson(answer.text)).toMatchObject({
              dealerDiscountBps: 250,
              items: [{ group: { netAmount: '180', priceGroupId } }, { outcome: 'NO_PRICE' }],
            });
          } else {
            expect(answer.text).not.toContain('priceGroupId');
          }
        }
        const pages = wire.calls.filter((call) => call.pathname.endsWith('/catalog-page-prices'));
        expect(pages.map((call) => call.pathname.includes('/portal-auth/'))).toEqual([true]);
        for (const call of pages) {
          expect(call.body).toEqual({ channelId: 'B2C', currencyCode: 'CZK', items: selections, marketId });
          // This route compares the Quantity Tiers, so it asks for the whole answer whatever its caller sends.
          expect(call.headers).not.toHaveProperty(CATALOG_PAGE_PRICES_USE_HEADER);
        }
      }),
  );
  it.live('ID-03 and RD-08 price nothing hidden, not listed in this Unit or on a private B2B channel', () =>
    Effect.gen(function* withheld() {
      for (const hidden of [true, false]) {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (call) => {
          if (hidden) {
            return listing([]);
          }
          if (call.pathname.endsWith('/product-page')) {
            return listed([]);
          }
          return owners(call);
        });
        expect((yield* wire.send(ask(true))).status).toBe(404);
        expect((yield* wire.send({ ...ask(), channel: 'B2B' })).status).toBe(403);
        expect(wire.calls.some(({ pathname }) => pathname.includes('pric'))).toBe(false);
      }
    }),
  );
  it.live(
    'ID-03 requires an admitted account and withholds an unverified personal price, never substituting the public amount',
    () =>
      Effect.gen(function* customerProof() {
        const denied = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (call) =>
          call.pathname.includes('/portal-auth/') ? json(401, { code: 'session_expired' }) : owners(call),
        );
        expect((yield* denied.send(ask(true))).status).toBe(401);
        const incomplete = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (call) => {
          if (!call.pathname.includes('/portal-auth/')) {
            return owners(call);
          }
          const answer = page(true);
          return json(200, {
            ...answer,
            prices: answer.prices.map((price) =>
              'priceRevision' in price
                ? { ...price, quantityTiers: { _tag: 'QUANTITY_TIERS_UNAVAILABLE', retryable: true } }
                : price,
            ),
          });
        });
        expect(decodeJson((yield* incomplete.send(ask(true))).text)).toEqual({
          currencyCode: 'CZK',
          dealerDiscountBps: 250,
          items: [
            { ...items[0], outcome: 'UNAVAILABLE' },
            { ...items[1], outcome: 'NO_PRICE' },
          ],
          marketId,
        });
      }),
  );
  it.live('RD-08 rejects a substituted owner selection before releasing any amount', () =>
    Effect.gen(function* substituted() {
      const original = page(false);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (call) =>
        call.pathname.endsWith('/catalog-page-prices')
          ? json(200, { ...original, prices: original.prices.toReversed() })
          : owners(call),
      );
      const answer = yield* wire.send(ask(true));
      expect(decodeJson(answer.text)).toMatchObject({ code: 'PRODUCT_DATA_UNAVAILABLE' });
      expect(wire.calls.some(({ pathname }) => pathname.includes('gross-price'))).toBe(false);
    }),
  );
  it.live('keeps hidden and absent out of both price lists and refuses a changed no-group revision', () =>
    Effect.gen(function* hidden() {
      const selected = items.slice(0, 1);
      const visible = ownersFor(selected);
      for (const same of [true, false]) {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (call) => {
          if (call.pathname.endsWith('/catalog-page-prices')) {
            const answer = page(false);
            return json(200, {
              ...answer,
              prices: answer.prices.slice(0, 1).map((price) =>
                'priceRevision' in price
                  ? {
                      ...price,
                      priceRevision: { ...price.priceRevision, revisionId: same ? productId : second },
                    }
                  : price,
              ),
            });
          }
          return visible(call);
        });
        const answer = yield* wire.send(ask(true));
        expect(decodeJson(answer.text)).toMatchObject({
          items: [{ outcome: same ? 'PRICED' : 'UNAVAILABLE' }, { ...items[1], outcome: 'UNAVAILABLE' }],
        });
        for (const call of wire.calls.filter(({ pathname }) => pathname.includes('pric'))) {
          expect(JSON.stringify(call.body)).not.toContain(second);
        }
      }
    }),
  );
  it.live('keeps a portal disagreement unavailable even when the public revision has disappeared', () =>
    Effect.gen(function* lostPrice() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ownersFor(items, [absent, absent]));
      const response = yield* wire.send(ask(true));
      expect(decodeJson(response.text)).toMatchObject({ items: [{ outcome: 'UNAVAILABLE' }, { outcome: 'NO_PRICE' }] });
    }),
  );
  it.live('asks every owner once per page for 1, 30 and 144 visible Variants', () =>
    Effect.gen(function* cost() {
      // One edge serves every case, as in production; each case counts only what its own pages asked.
      let current = items;
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (call) => {
        if (call.pathname.endsWith('/catalog-page-prices')) {
          const answer = page(true);
          return json(200, {
            ...answer,
            prices: current.map(({ variantId: id }) => ({
              ...answer.prices[0],
              catalogSelection: { productRef: ref('product', productId), variantRef: ref('variant', id) },
            })),
          });
        }
        return ownersFor(current)(call);
      });
      for (const customer of [false, true]) {
        for (const size of [1, 30, 144]) {
          const selected = Array.from({ length: size }, (_, i) => ({
            productId,
            unitId,
            variantId: `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`,
          }));
          const callsBefore = wire.calls.length;
          const delegationsBefore = ownerDelegations(wire.delegations);
          for (let offset = 0; offset < size; offset += 30) {
            current = selected.slice(offset, offset + 30);
            const answer = yield* wire.send(ask(customer, current));
            expect(answer.status, answer.text).toBe(200);
            const pageAnswer = yield* Schema.decodeUnknownEffect(StorefrontCatalogPricesSchema)(
              decodeJson(answer.text),
            );
            expect(pageAnswer.items.filter((item) => item.outcome === 'PRICED')).toHaveLength(current.length);
          }
          const pages = Math.ceil(size / 30);
          // The wire handles Registry separately; its Current application is shared between pages.
          expect(wire.calls.length - callsBefore).toBe((customer ? 8 : 7) * pages);
          expect(ownerDelegations(wire.delegations) - delegationsBefore).toBe((customer ? 8 : 7) * pages);
        }
      }
    }),
  );
});

it.live(
  'prices one disclosed retail Variant with six reads after session and Registry, within the ten-second route',
  () =>
    Effect.gen(function* retailSingle() {
      const profileId = '22222222-2222-4222-8222-222222222222';
      const wire = yield* makeWire(
        makeCommerceStorefrontApiApiRuntime,
        (call) => {
          if (call.pathname.endsWith('/storefront-product-visibility')) {
            return json(200, { channel: 'B2C', marketId, outcome: 'DISCLOSABLE' });
          }
          if (call.pathname.endsWith('/customer-purchasing-context')) {
            return json(200, {
              channelId: 'B2C',
              currencyCode: 'CZK',
              marketId,
              operationTime: observedAt,
              outcome: 'ISSUED',
              purchasingContext: {
                accessDecision: { decisionRef: 'access', decisionRevision: '1' },
                actor: { kind: 'PRINCIPAL', principalId: '40000000-0000-4000-8000-000000000001' },
                commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
                contextRef: 'context',
                contextRevision: '1',
                currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
                subject: {
                  authorizationSubject: { kind: 'RETAIL' },
                  kind: 'PROFILE',
                  profileRef: {
                    moduleId: 'commerce.customer-context',
                    resourceId: profileId,
                    resourceType: 'commerce.customer-context.retail-customer-profile',
                    tenantId,
                  },
                },
              },
              sellingLegalEntityId: client.sellingLegalEntityId,
              validUntil: '2026-12-01T08:15:00.000Z',
            });
          }
          return purchase(call);
        },
        { deadlineMillis: 10_000 },
      );
      const response = yield* wire.send({
        channel: 'B2C',
        method: 'GET',
        path: `/retail-profiles/${profileId}/products/${productId}/variants/${variantId}/price?locale=cs-CZ&marketId=${marketId}&quantity=1&unitId=${unitId}`,
      });
      expect(response.status, response.text).toBe(200);
      expect(decodeJson(response.text)).toMatchObject({ price: { amount: '200', outcome: 'PRICED' } });
      expect(wire.calls).toHaveLength(6);
    }),
);

const delegate = () =>
  Effect.succeed({
    apiBaseUrl: new URL('https://owner.test'),
    authorization: Redacted.make('credential'),
    compositionRevision: 'revision',
  });

/** Replay the same owner facts through the B2C product page and the set route. */
it.live('matches the B2C single display for plain, tiered, reduced, absent and zero offers', () =>
  Effect.gen(function* parity() {
    const selected = items.slice(0, 1);
    const channel = {
      correlationId: 'test',
      delegate,
      refuse: () => Effect.die('Unexpected refusal'),
      sellingLegalEntityId: client.sellingLegalEntityId,
      tenantId,
    };
    const guest = { guestEvidenceRef: 'evidence', guestSessionRef: 'session', kind: 'GUEST' };
    const purchasingContext = yield* Schema.decodeUnknownEffect(IssuedPurchasingContextViewSchema)({
      accessDecision: { decisionRef: 'access', decisionRevision: '1' },
      actor: guest,
      commercialSettingsDecision: { decisionRef: 'commercial', decisionRevision: '1' },
      contextRef: 'context',
      contextRevision: '1',
      currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
      subject: guest,
    });
    const context = { channelId: 'B2C' as const, currencyCode: 'CZK', marketId, purchasingContext };
    const startedAt = '2026-11-20T00:00:00.000Z';
    const reduction = { charges: [{ from: '2026-10-21T00:00:00.000Z', netAmount: '250', to: startedAt }], startedAt };
    let pageOwners: Owners;
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (call) => pageOwners(call));
    for (const [offer, tax, amount] of [
      [{ ...net, schedule: { ...net.schedule, tiers: [] } }, gross, '200'],
      [
        { ...net, netAmount: '10.01', schedule: { ...net.schedule, baseNetAmount: '10.005', tiers: [] } },
        { ...gross, grossAmount: '12.11' },
        '10.01',
      ],
      [
        {
          ...net,
          netAmount: '190',
          schedule: { ...net.schedule, tiers: [{ netAmount: '190', thresholdQuantity: '1' }] },
        },
        { ...gross, grossAmount: '229.9' },
        '190',
      ],
      [{ ...net, reduction }, { ...gross, referenceGrossAmount: '302.5' }, '200'],
      [absent, gross, undefined],
      [
        { ...net, netAmount: '0', schedule: { ...net.schedule, baseNetAmount: '0', tiers: [] } },
        { ...gross, grossAmount: '0' },
        '0',
      ],
    ] as const) {
      const script = ownersFor(selected, [offer], tax);
      pageOwners = script;
      const response = yield* wire.send(ask(false, selected));
      const [pageItem] = (yield* Schema.decodeUnknownEffect(StorefrontCatalogPricesSchema)(decodeJson(response.text)))
        .items;
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (!pathname.endsWith('/current-pricing-decision')) {
          return (
            script({ body: await request.json(), method: request.method, pathname }) ??
            new Response('', { status: 599 })
          );
        }
        const occurrenceId = 'storefront-display';
        const common = {
          candidate: { occurrenceIds: [occurrenceId] },
          projectionVersion: 'CURRENT_PRICING_DECISION_CUSTOMER_V1',
          retryable: false,
        };
        if (amount === undefined) {
          return Response.json({ ...common, outcome: 'NO_APPLICABLE_PRICE' });
        }
        const total = { amount, currencyCode: 'CZK' };
        return Response.json({
          ...common,
          outcome: 'PRICE_RESOLVED',
          result: {
            currencyCode: 'CZK',
            lines: [{ occurrenceId, publishedPreTaxAmount: total }],
            monetaryBoundary: 'PRE_TAX',
            total,
            totalMethod: 'EXACT_SUM_OF_ROUNDED_LINES',
          },
        });
      };
      const single = yield* readOptionalPrice(
        channel,
        { productId, quantity: '1', unitId, variantId },
        Effect.succeed(Option.some(context)),
        delegate(),
        (yield* Clock.currentTimeMillis) + 7500,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
      expect(single.price.outcome).toBe(amount === undefined ? 'NO_PRICE' : 'PRICED');
      expect(pageItem?.outcome).toBe(single.price.outcome);
      if (pageItem?.outcome === 'PRICED') {
        expect(pageItem.display).toEqual(single.price);
        if ('reduction' in offer) {
          expect(pageItem.display).toMatchObject({
            taxInclusive: { reduction: { referenceAmount: '302.5', startedAt } },
          });
        }
      }
    }
  }),
);
