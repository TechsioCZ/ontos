import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts/problems';
import type { Schema } from 'effect';
import { Clock, Effect, Layer, Option, Redacted } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { readPublicB2bPrice } from '../../api/ingress/public-b2b-price.ts';

/*
 * The public price of a public B2B Channel (D27 #1720, ADR-0038 proposed amendment) over scripted owner answers in
 * their wire form: the Catalog's quantity, Pricing's public amount with a declared reduction, and Tax.
 */

const tenantId = '2a7b7c74-be2a-4c75-9a5b-5b8b2b5bee33';
const productId = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11';
const variantId = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44';
const unitId = '4fad9e96-db4c-4e97-9fbc-7dad4d7fde55';
const observedAt = '2026-12-01T08:00:00.000Z';
const startedAt = '2026-11-20T00:00:00.000Z';
const categoryStatedSince = '2026-01-01T00:00:00.000Z';
const charges = [{ from: '2026-10-21T00:00:00.000Z', netAmount: '250', to: startedAt }];

const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const productRef = catalogRef('commerce.catalog.product', productId);
const variantRef = catalogRef('commerce.catalog.variant', variantId);
const unitRef = catalogRef('commerce.catalog.product-unit', unitId);
const selection = { productRef, variantRef };
const product = { resourceRef: productRef, revision: 1 };
const variant = { resourceRef: variantRef, revision: 2 };

const preparedQuantity = {
  completeness: {
    nextApplicabilityBoundary: '2027-01-01T00:00:00.000Z',
    observedAt,
    ownerRevision: 'catalog-quantity:1',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: 'commerce.catalog.quantity-basis-predicate:test' },
  },
  divisible: false,
  equivalentSelectionKey: `pricing-purpose:${variantId}`,
  evidence: {
    assessedAt: observedAt,
    basis: [
      { role: 'PRODUCT', source: product },
      { role: 'VARIANT', source: variant },
      {
        provenance: 'CATALOG_OWNER_CONFIRMED_UNTYPED_DECISION',
        role: 'PRODUCT_TYPE_UNTYPED_DECISION',
        source: product,
      },
    ],
    membership: {
      attestationId: '77777777-7777-4777-8777-777777777777',
      observedAt,
      productRef,
      source: 'CATALOG_OWNER_CURRENT_READ',
      variant,
    },
    purpose: 'PRICING',
    selection,
    status: 'VALID',
    validUntil: '2027-01-01T00:00:00.000Z',
  },
  hierarchyRevision: 'catalog-hierarchy:1',
  ownerRevision: 'catalog-quantity:1',
  quantity: {
    changed: false,
    notice: null,
    requested: '1',
    resulting: '1',
    rounding: 'HALF_UP',
    status: 'VALID',
    step: '1',
    targetId: variantId,
    tenantId,
    unitId,
    unitRuleRevision: 1,
  },
  quantityBasis: { targetDivisibilityRevision: 1, targetRef: variantRef, unitRef, unitRuleRevision: 1 },
  selection,
  status: 'READY',
  unitRef,
};

const owners = new Map<string, Schema.JsonObject>([
  ['quantity-preparation', preparedQuantity],
  [
    'public-offer-price',
    {
      currencyCode: 'CZK',
      monetaryBoundary: 'PRE_TAX',
      netAmount: '200',
      observedAt,
      outcome: 'PRICED',
      ownerRevision: 'revision',
      reduction: { charges, startedAt },
    },
  ],
  [
    'catalog-tax-category',
    {
      category: 'cz-standard-goods',
      factRef: 'fact',
      factRevisionRef: '1',
      observedAt,
      outcome: 'STATED',
      productId,
      statedSince: categoryStatedSince,
      variantId,
    },
  ],
  [
    'public-gross-price',
    {
      currencyCode: 'CZK',
      grossAmount: '242',
      observedAt,
      outcome: 'GROSS',
      ownerRevision: 'revision',
      referenceGrossAmount: '302.5',
      vatRatePercent: '21',
    },
  ],
]);

const channel = {
  correlationId: 'correlation',
  delegate: () =>
    Effect.succeed({
      apiBaseUrl: new URL('http://127.0.0.1:1'),
      authorization: Redacted.make('credential'),
      compositionRevision: 'revision',
    }),
  refuse: (cause: StorefrontProblemCause) =>
    makeStorefrontProblem(cause, 'correlation').pipe(Effect.flatMap(Effect.fail)),
  sellingLegalEntityId: '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e',
  tenantId,
};

it.live('states the declared reduction of the public B2B price with the reference amount Tax computes', () =>
  Effect.gen(function* reduced() {
    const sent = new Map<string, unknown>();
    const fetch: typeof globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      const read = request.url.split('/reads/')[1] ?? '';
      return request.json().then((body) => {
        sent.set(read, body);
        return Response.json({ items: [owners.get(read)] });
      });
    };
    const priced = yield* readPublicB2bPrice(
      channel,
      { productId, quantity: '1', unitId, variantId },
      'ELIGIBLE',
      Effect.succeed(Option.some({ channelId: 'B2B', currencyCode: 'CZK', marketId: 'cz-market' })),
      (yield* Clock.currentTimeMillis) + 60_000,
    ).pipe(Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)));
    expect(priced.price).toMatchObject({
      amount: '200',
      outcome: 'PRICED',
      taxInclusive: {
        amount: '242',
        reduction: { referenceAmount: '302.5', startedAt },
        vatRatePercent: '21',
      },
    });
    expect(sent.get('public-gross-price')).toMatchObject({ items: [{ priorPrice: { categoryStatedSince, charges } }] });
  }),
);

const noOwner: typeof globalThis.fetch = () => Promise.reject(new Error('No owner may be asked'));

it.live('states no public B2B amount and asks no owner unless anyone may buy the offer', () =>
  Effect.gen(function* withheld() {
    const finishBy = (yield* Clock.currentTimeMillis) + 60_000;
    const read = (eligibility?: 'INDETERMINATE' | 'NOT_ELIGIBLE') =>
      readPublicB2bPrice(
        channel,
        { productId, quantity: '1', unitId, variantId },
        eligibility,
        Effect.succeed(Option.some({ channelId: 'B2B', currencyCode: 'CZK', marketId: 'cz-market' })),
        finishBy,
      ).pipe(Effect.provide(Layer.succeed(FetchHttpClient.Fetch, noOwner)));
    const answers = yield* Effect.all([read('NOT_ELIGIBLE'), read('INDETERMINATE'), read()], {
      concurrency: 1,
    });
    expect(answers.map(({ price, suppliedBy }) => [price.outcome, 'amount' in price, suppliedBy])).toEqual([
      ['NO_PRICE', false, undefined],
      ['INDETERMINATE', false, undefined],
      ['INDETERMINATE', false, undefined],
    ]);
  }),
);
