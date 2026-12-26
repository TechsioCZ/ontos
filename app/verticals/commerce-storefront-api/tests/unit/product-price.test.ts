import { makeStorefrontProblem, storefrontNotice } from '@app/commerce-storefront-api-contracts';
import type { StorefrontOwnerDelegation } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontProblem, StorefrontProblemCause } from '@app/commerce-storefront-api-contracts/problems';
import { IssuedPurchasingContextViewSchema } from '@app/commerce-customer-context-contracts/purchasing-context';
import { StorefrontPriceSchema } from '@app/commerce-storefront-api-contracts/price';
import { STOREFRONT_OWNER_CAPABILITIES } from '@app/commerce-storefront-api-contracts/provenance';
import { CurrentPricingDecisionResponseSchema } from '@app/pricing-contracts/current-pricing-decision';
import { Clock, Context, Effect, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { ChannelRequestState } from '../../api/ingress/channel-gateway.ts';
import { readTaxInclusivePrice } from '../../api/ingress/product-price-tax.ts';
import {
  classifyQuantityPreparation,
  projectPricingDecision,
  readOptionalPrice,
  readStandalonePrice,
} from '../../api/ingress/product-price.ts';
import type { ChannelRequestRecord, OwnerTrail } from '../../api/ingress/channel-telemetry.ts';
import type { ExactPurchase, IssuedPriceContext } from '../../api/ingress/product-price.ts';

const productId = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11';
const variantId = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44';
const unitId = '4fad9e96-db4c-4e97-9fbc-7dad4d7fde55';
const purchase: ExactPurchase = { productId, quantity: '2', unitId, variantId };
const evaluatedAt = '2026-12-01T08:00:00.000Z';
const candidate = { occurrenceIds: ['storefront-display'] };
const decided = (outcome: string, retryable = false) =>
  Schema.decodeUnknownSync(CurrentPricingDecisionResponseSchema)({
    candidate,
    outcome,
    projectionVersion: 'CURRENT_PRICING_DECISION_CUSTOMER_V1',
    retryable,
  });
const resolvedWire = (occurrenceId: string) => ({
  candidate: { occurrenceIds: [occurrenceId] },
  outcome: 'PRICE_RESOLVED',
  projectionVersion: 'CURRENT_PRICING_DECISION_CUSTOMER_V1',
  result: {
    currencyCode: 'CZK',
    lines: [{ occurrenceId, publishedPreTaxAmount: { amount: '200', currencyCode: 'CZK' } }],
    monetaryBoundary: 'PRE_TAX',
    total: { amount: '200', currencyCode: 'CZK' },
    totalMethod: 'EXACT_SUM_OF_ROUNDED_LINES',
  },
  retryable: false,
});
const resolved = (occurrenceId = 'storefront-display') =>
  Schema.decodeUnknownSync(CurrentPricingDecisionResponseSchema)(resolvedWire(occurrenceId));
const resolvedAt = (decidedAt: string) =>
  Schema.decodeUnknownSync(CurrentPricingDecisionResponseSchema)({
    ...resolvedWire('storefront-display'),
    evaluatedAt: decidedAt,
  });

describe('Pricing outcome on the public price', () => {
  const unpriced = [
    ['NO_APPLICABLE_PRICE', 'NO_PRICE', 'PRICE_NOT_APPLICABLE', false],
    ['PRICING_STALE', 'STALE', 'PRICE_STALE', true],
    ['PRICING_CONFIGURATION_ERROR', 'CONFIGURATION_ERROR', 'PRICE_CONFIGURATION_ERROR', false],
    ['PRICING_CONFLICT', 'CONFLICT', 'PRICE_CONTEXT_CONFLICT', false],
    ['PRICING_INDETERMINATE', 'INDETERMINATE', 'PRICE_TEMPORARILY_UNAVAILABLE', true],
  ] as const;

  for (const [owner, outcome, notice, retryable] of unpriced) {
    it(`keeps ${owner} as ${outcome} with ${notice} and no amount`, () => {
      const answer = projectPricingDecision(purchase, evaluatedAt, decided(owner, retryable));
      expect(answer.price).toStrictEqual({ authority: 'DISPLAY_ONLY', outcome, quantity: '2', unitId, variantId });
      expect(answer.notices).toStrictEqual([storefrontNotice(notice)]);
      expect(Schema.is(StorefrontPriceSchema)(answer.price)).toBe(true);
      // Pricing's own "cannot be verified now" supplies no value; every other outcome it states is its answer.
      expect(answer.suppliedBy).toBe(outcome === 'INDETERMINATE' ? undefined : STOREFRONT_OWNER_CAPABILITIES.price);
    });
  }

  it('states an amount only for the one line asked, and anything else as unverified', () => {
    expect(projectPricingDecision(purchase, evaluatedAt, resolved()).price).toMatchObject({
      amount: '200',
      currencyCode: 'CZK',
      evaluatedAt,
      outcome: 'PRICED',
      taxBasis: 'PRE_TAX',
    });
    // Pricing's own instant wins; without one the operation time Pricing was asked to decide at stays.
    const decidedAt = '2026-12-01T08:00:01.250Z';
    expect(projectPricingDecision(purchase, evaluatedAt, resolvedAt(decidedAt)).price).toMatchObject({
      evaluatedAt: decidedAt,
      outcome: 'PRICED',
    });
    expect(projectPricingDecision(purchase, evaluatedAt, resolved()).suppliedBy).toBe(
      STOREFRONT_OWNER_CAPABILITIES.price,
    );
    expect(projectPricingDecision(purchase, evaluatedAt, resolved('another-line'))).toStrictEqual({
      notices: [storefrontNotice('PRICE_TEMPORARILY_UNAVAILABLE')],
      price: { authority: 'DISPLAY_ONLY', outcome: 'INDETERMINATE', quantity: '2', unitId, variantId },
    });
  });
});

describe('Catalog quantity preparation for the price', () => {
  it.effect('is no price, not a retry hint, for a quantity Catalog finds invalid', () =>
    Effect.gen(function* invalid() {
      const classified = yield* classifyQuantityPreparation(
        { reason: 'Quantity is not a step', status: 'INVALID' },
        purchase,
      );
      expect(classified).toStrictEqual({ status: 'UNPRICEABLE' });
    }),
  );

  for (const status of ['UNVERIFIABLE', 'STALE'] as const) {
    it.effect(`stays unverified, which a later read may settle, when Catalog says ${status}`, () =>
      Effect.gen(function* unverifiedQuantity() {
        const classified = yield* classifyQuantityPreparation({ reason: 'Catalog cannot say now', status }, purchase);
        expect(classified).toStrictEqual({ status: 'UNVERIFIED' });
      }),
    );
  }
});

const guestContext = Schema.decodeUnknownSync(IssuedPurchasingContextViewSchema)({
  accessDecision: { decisionRef: 'access', decisionRevision: '1' },
  actor: { guestEvidenceRef: 'evidence', guestSessionRef: 'session', kind: 'GUEST' },
  commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
  contextRef: 'context',
  contextRevision: '1',
  currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
  subject: { guestEvidenceRef: 'evidence', guestSessionRef: 'session', kind: 'GUEST' },
});
const issued: IssuedPriceContext = {
  channelId: 'B2C',
  currencyCode: 'CZK',
  marketId: '6a9b9f1e-8e3d-4f3c-8d2e-0c1d2e3f4a5b',
  purchasingContext: guestContext,
};

/** A channel whose owners cannot be reached, or whose credential is refused by the Shell, as the case needs. */
const channelWith = (delegate: (audience: string) => Effect.Effect<StorefrontOwnerDelegation, StorefrontProblem>) => ({
  correlationId: 'correlation',
  delegate,
  refuse: (cause: StorefrontProblemCause) =>
    makeStorefrontProblem(cause, 'correlation').pipe(Effect.flatMap(Effect.fail)),
  sellingLegalEntityId: '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e',
  tenantId: '2a7b7c74-be2a-4c75-9a5b-5b8b2b5bee33',
});
const nothingListens: StorefrontOwnerDelegation = {
  apiBaseUrl: new URL('http://127.0.0.1:1'),
  authorization: Redacted.make('credential'),
  compositionRevision: 'revision',
};
const unreachable = channelWith(() => Effect.succeed(nothingListens));
const refusedCredential = channelWith(() =>
  makeStorefrontProblem({ code: 'AUTHORIZATION_UNAVAILABLE' }, 'correlation').pipe(Effect.flatMap(Effect.fail)),
);
const finishIn = (millis: number) => Clock.currentTimeMillis.pipe(Effect.map((now) => now + millis));
const unverified = {
  notices: [storefrontNotice('PRICE_TEMPORARILY_UNAVAILABLE')],
  price: { authority: 'DISPLAY_ONLY', outcome: 'INDETERMINATE', quantity: '2', unitId, variantId },
};

describe('The price beside a Product', () => {
  it.live('is optional: an owner that cannot be reached leaves the price unverified', () =>
    Effect.gen(function* optional() {
      const plenty = yield* finishIn(60_000);
      const priced = yield* readOptionalPrice(
        unreachable,
        purchase,
        Effect.succeed(Option.some(issued)),
        unreachable.delegate('pricing'),
        plenty,
      );
      expect(priced).toStrictEqual(unverified);
      const refused = yield* readOptionalPrice(
        refusedCredential,
        purchase,
        Effect.succeed(Option.some(issued)),
        refusedCredential.delegate('pricing'),
        plenty,
      );
      expect(refused).toStrictEqual(unverified);
    }),
  );
});

describe('The standalone price read', () => {
  it.live('is a declared refusal, not a degraded answer, when an owner cannot be reached', () =>
    Effect.gen(function* unavailable() {
      const plenty = yield* finishIn(60_000);
      const failure = yield* readStandalonePrice(
        unreachable,
        purchase,
        issued,
        unreachable.delegate('pricing'),
        plenty,
      ).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: 'CUSTOMER_DATA_UNAVAILABLE', status: 503 });
    }),
  );

  it.live('names the owner and its failure on the request trail when an owner cannot be reached', () =>
    Effect.gen(function* trailed() {
      const owners = yield* Ref.make<OwnerTrail>({ called: ['pricing'] });
      const answered = yield* Ref.make<
        Pick<ChannelRequestRecord, 'invocationId' | 'noticeCodes' | 'outcomeCode' | 'status'>
      >({ outcomeCode: 'SUCCESS', status: 200 });
      const failure = yield* readStandalonePrice(
        unreachable,
        purchase,
        issued,
        unreachable.delegate('pricing'),
        yield* finishIn(60_000),
      ).pipe(Effect.provideContext(Context.make(ChannelRequestState, { answered, owners })), Effect.flip);
      expect(failure).toMatchObject({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
      expect((yield* Ref.get(owners)).failed).toStrictEqual({ code: 'CUSTOMER_DATA_UNAVAILABLE', owner: 'pricing' });
    }),
  );

  it.live('keeps the refusal of its own credential', () =>
    Effect.gen(function* refused() {
      const plenty = yield* finishIn(60_000);
      const failure = yield* readStandalonePrice(
        refusedCredential,
        purchase,
        issued,
        refusedCredential.delegate('pricing'),
        plenty,
      ).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: 'AUTHORIZATION_UNAVAILABLE' });
    }),
  );

  it.live('is unverified only when an owner did not answer in time', () =>
    Effect.gen(function* late() {
      const slow = channelWith(() => Effect.never);
      const priced = yield* readStandalonePrice(slow, purchase, issued, slow.delegate('pricing'), yield* finishIn(50));
      expect(priced).toStrictEqual(unverified);
    }),
  );
});

const observedAt = '2026-12-01T08:00:00.000Z';
const statedCategory = {
  category: 'cz-standard-goods',
  factRef: 'fact',
  factRevisionRef: '1',
  observedAt,
  outcome: 'STATED',
  productId,
  variantId,
};
const publicNet = {
  currencyCode: 'CZK',
  monetaryBoundary: 'PRE_TAX',
  netAmount: '200',
  observedAt,
  outcome: 'PRICED',
  ownerRevision: 'revision',
};
const gross = {
  currencyCode: 'CZK',
  grossAmount: '242',
  observedAt,
  outcome: 'GROSS',
  ownerRevision: 'revision',
  vatRatePercent: '21',
};

/** The owners' Reads, each answering as told and recording what was asked. */
const answeringOwners =
  (
    owners: Readonly<Record<string, Schema.JsonObject>>,
    asked: string[],
    sent: Map<string, unknown>,
  ): typeof globalThis.fetch =>
  (input, init) => {
    const request = new Request(input, init);
    const read = request.url.split('/reads/')[1] ?? '';
    asked.push(read);
    return request.json().then((body) => {
      sent.set(read, body);
      return Response.json({ items: [Object.entries(owners).find(([name]) => name === read)?.[1]] });
    });
  };

/** The price with Tax of a shown `200 CZK`, when the owners answer these; and which of them were asked. */
const taxed = (answers: {
  readonly category?: Schema.JsonObject;
  readonly gross?: Schema.JsonObject;
  readonly net?: Schema.JsonObject;
}) =>
  Effect.gen(function* askTax() {
    const asked: string[] = [];
    const sent = new Map<string, unknown>();
    const owners = {
      'catalog-tax-category': answers.category ?? statedCategory,
      'public-gross-price': answers.gross ?? gross,
      'public-offer-price': answers.net ?? publicNet,
    };
    const fetch = answeringOwners(owners, asked, sent);
    const stated = yield* readTaxInclusivePrice(
      channelWith(() => Effect.succeed(nothingListens)),
      purchase,
      issued,
      { quantity: { resulting: '2' }, quantityBasis: { unitRuleRevision: 1 } },
      { amount: '200.00', currencyCode: 'CZK' },
    ).pipe(Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)));
    return { asked: asked.toSorted((left, right) => left.localeCompare(right)), sent, stated };
  });

describe('The price with Tax of a shown price', () => {
  it.effect("is Tax's amount of the public price before Tax the page shows", () =>
    Effect.gen(function* same() {
      const { stated } = yield* taxed({});
      expect(Option.getOrThrow(stated)).toStrictEqual({ amount: '242', currencyCode: 'CZK', vatRatePercent: '21' });
    }),
  );

  it.effect("states a declared reduction with Tax's reference amount, and without one states none", () =>
    Effect.gen(function* reduced() {
      const startedAt = '2026-11-20T00:00:00.000Z';
      const charges = [{ from: '2026-10-21T00:00:00.000Z', netAmount: '250', to: startedAt }];
      const answers = {
        category: { ...statedCategory, statedSince: '2026-01-01T00:00:00.000Z' },
        net: { ...publicNet, reduction: { charges, startedAt } },
      };
      const referenced = yield* taxed({ ...answers, gross: { ...gross, referenceGrossAmount: '302.5' } });
      expect(Option.getOrThrow(referenced.stated)).toStrictEqual({
        amount: '242',
        currencyCode: 'CZK',
        reduction: { referenceAmount: '302.5', startedAt },
        vatRatePercent: '21',
      });
      expect(referenced.sent.get('public-gross-price')).toMatchObject({
        items: [{ priorPrice: { categoryStatedSince: '2026-01-01T00:00:00.000Z', charges } }],
      });
      const unreferenced = yield* taxed(answers);
      expect(Option.getOrThrow(unreferenced.stated)).not.toHaveProperty('reduction');
    }),
  );

  it.effect('is not stated, and Tax is not asked, when the public price is another or no category is stated', () =>
    Effect.gen(function* withheld() {
      for (const answers of [
        { net: { ...publicNet, netAmount: '199' } },
        { net: { outcome: 'NO_PRICE', reason: 'PRICE_ABSENT' } },
        { category: { outcome: 'NOT_STATED' } },
      ]) {
        const { asked, stated } = yield* taxed(answers);
        expect(Option.isNone(stated)).toBe(true);
        expect(asked).toStrictEqual(['catalog-tax-category', 'public-offer-price']);
      }
    }),
  );
});
