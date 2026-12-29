import { CatalogPublicationSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import { CatalogTaxCategoryResponseSchema } from '@app/catalog-selection-contracts/catalog-tax-category';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { PublicOfferPriceResponseSchema } from '@app/pricing-contracts/public-offer-price';
import { PublicGrossPriceResponseSchema } from '@app/tax-contracts/public-gross-price';
import { Context, Layer, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { OfferSelectionSchema } from '../../../src/domain/items.ts';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import type { OwnerCallAcquirer } from '../../../src/owners/clients.ts';
import { publicPricePortWith } from '../../../src/owners/pricing/public-price.ts';
import { PublicPricePort } from '../../../src/ports/public-price.ts';
import { expectTagged } from '../../support/tagged.ts';
import { feedContext, legalEntity } from '../domain/fixtures.ts';

/*
 * What the owners' answers mean for the price of a feed item (#1722, #1730, #1731). Every answer is encoded by the
 * owner's own schema.
 */

const id = (digit: number) =>
  `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const productId = id(2);
const variantId = id(4);
const unitId = id(8);
const marketId = id(7);
const at = '2026-12-13T10:00:00.000Z';

const feed = feedContext({ commercial: { currency: 'CZK', marketId, sellingLegalEntityId: legalEntity } });
const selection = Schema.decodeUnknownSync(OfferSelectionSchema)({
  productId,
  quantity: { amount: '2', unit: 'ks' },
  variantId,
});

const delivery: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: id(1),
  compositionRevision: 'composition',
  deliveryId: id(3),
  domainEventId: id(5),
  messageId: id(4),
  producerModuleKey: 'commerce.channel-publication',
  tenantId: Schema.decodeUnknownSync(PublicationTenantIdSchema)(id(6)),
  tenantSequenceNo: 1n,
  topic: 'commerce.channel-publication.refresh-admitted.v1',
  workerKey: 'commerce.channel-publication.build-revision',
};

const quantified = (packageDefinitionId?: string, stated = true) => {
  const quantityBasis = { divisible: false, step: '1', unitId, unitRuleRevision: 3 };
  const meaning = {
    id: 'catalog-package-option:revision',
    kind: 'PACKAGE_OPTION',
    packageContent: { packageDefinitionId, revision: 2 },
  };
  const answer = {
    basis: { discoveryEpoch: '1', discoveryIncarnation: id(6), publicationEpoch: '1', tenantId: id(6) },
    kind: 'quantified',
    observedAt: '2026-12-13T10:00:00.000000Z',
    quantityBasis: packageDefinitionId === undefined ? quantityBasis : { ...quantityBasis, packageDefinitionId },
    selection: { productId, quantity: { amount: '1', unit: 'ks' }, variantId },
  };
  return Schema.decodeUnknownSync(CatalogPublicationSourceResponseSchema)(
    packageDefinitionId !== undefined && stated ? { ...answer, exactSelectionMeaning: meaning } : answer,
  );
};

const category = {
  category: 'STANDARD',
  factRef: 'commerce.catalog.attribute-value:tax:variant',
  factRevisionRef: 'commerce.catalog.attribute-value:tax:variant@2',
  observedAt: at,
  outcome: 'STATED',
  productId,
  variantId,
};
const net = {
  currencyCode: 'CZK',
  monetaryBoundary: 'PRE_TAX',
  netAmount: '30.02',
  observedAt: at,
  outcome: 'PRICED',
  ownerRevision: 'price:4',
  validUntil: '2026-12-13T12:00:00.000Z',
};
const gross = {
  currencyCode: 'CZK',
  grossAmount: '36.32',
  observedAt: at,
  outcome: 'GROSS',
  ownerRevision: 'seller-vat-regime:2',
  validUntil: '2026-12-13T11:00:00.000Z',
  vatRatePercent: '21',
};

interface Answers {
  readonly category?: Schema.Json;
  readonly gross?: Schema.Json;
  readonly net?: Schema.Json;
  readonly packageDefinitionId?: string;
  /** False where the Catalog states no meaning for the pack. */
  readonly packStated?: boolean;
}

const ask = (answers: Answers = {}) => {
  const asked: { readonly body: unknown; readonly path: string }[] = [];
  const delegated: Parameters<OwnerCallAcquirer>[0][] = [];
  const acquire: OwnerCallAcquirer = (request) =>
    Effect.sync(() => {
      delegated.push(request);
      return {
        apiBaseUrl: 'https://owner.test/api',
        authorization: 'Bearer test' as const,
        compositionRevision: 'composition',
        expiresAt: 0,
      };
    });
  const answerOf = new Map<string, readonly [Schema.Codec<unknown, unknown>, Schema.Json]>([
    ['catalog-tax-category', [CatalogTaxCategoryResponseSchema, answers.category ?? category]],
    ['public-gross-price', [PublicGrossPriceResponseSchema, answers.gross ?? gross]],
    ['public-offer-price', [PublicOfferPriceResponseSchema, answers.net ?? net]],
  ]);
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    return request.json().then((body) => {
      const path = new URL(request.url).pathname.split('/').at(-1) ?? '';
      const {
        items: [question],
      } = Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Tuple([Schema.Json]) }))(body);
      asked.push({ body: question, path });
      const [schema, answer] = answerOf.get(path) ?? [Schema.Never, null];
      Schema.decodeUnknownSync(schema)({ items: [answer] });
      return Response.json({ items: [answer] });
    });
  };
  const outcome = Layer.build(
    publicPricePortWith(() => Effect.succeed(quantified(answers.packageDefinitionId, answers.packStated)), acquire),
  ).pipe(
    Effect.map(Context.get(PublicPricePort)),
    Effect.flatMap((port) =>
      port.publicPrice({
        scope: { application: feed.application, channel: feed.channel, commercial: feed.commercial },
        selection,
      }),
    ),
    Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
  return { asked, delegated, outcome };
};

describe('Public price of a published offer (#1722, #1730, #1731)', () => {
  it.effect(
    "states Tax's gross amount of Pricing's price for the Catalog's category, asked under the feed seller",
    () =>
      Effect.gen(function* taxed() {
        const world = ask();
        const outcome = yield* world.outcome;
        expectTagged(outcome, 'Usable');
        expect(outcome).toMatchObject({
          evidence: { owner: 'PRICING', validUntil: { epochMilliseconds: Date.parse('2026-12-13T11:00:00Z') } },
          value: { fact: { currency: 'CZK', grossAmount: '36.32', vatRatePercent: '21' } },
        });
        expect(Object.fromEntries(world.asked.map(({ body, path }) => [path, body]))).toEqual({
          'catalog-tax-category': { productId, variantId },
          'public-gross-price': {
            category: 'STANDARD',
            currencyCode: 'CZK',
            factRef: category.factRef,
            factRevisionRef: category.factRevisionRef,
            netAmount: '30.02',
            productId,
            variantId,
          },
          'public-offer-price': {
            channelId: 'B2C',
            currencyCode: 'CZK',
            marketId,
            productId,
            quantity: '2',
            unitId,
            unitRuleRevision: 3,
            variantId,
          },
        });
        expect(world.delegated).toMatchObject([
          { audience: 'catalog', legalEntityScope: 'tenant' },
          { audience: 'pricing', legalEntityScope: 'subject', subject: { legalEntityId: legalEntity } },
          { audience: 'tax', legalEntityScope: 'subject', subject: { legalEntityId: legalEntity } },
        ]);
      }),
  );

  it.effect("states a declared reduction only with Tax's reference price for the 30 days before it", () =>
    Effect.gen(function* reduced() {
      const startedAt = '2026-12-01T00:00:00.000Z';
      const charges = [{ from: '2026-11-01T00:00:00.000Z', netAmount: '40', to: startedAt }];
      const declared = { ...net, reduction: { charges, startedAt } };
      const stated = { ...category, statedSince: '2026-01-01T00:00:00.000Z' };
      const world = ask({ category: stated, gross: { ...gross, referenceGrossAmount: '48.4' }, net: declared });
      const outcome = yield* world.outcome;
      expectTagged(outcome, 'Usable');
      expect(outcome).toMatchObject({
        value: { fact: { grossAmount: '36.32', reduction: { referenceAmount: '48.4' } } },
      });
      expect(world.asked.find(({ path }) => path === 'public-gross-price')?.body).toMatchObject({
        priorPrice: { categoryStatedSince: stated.statedSince, charges },
      });

      // nothing signals a withdrawal, so a reduced price is asked again within a day of being stated
      const { validUntil: _taxBound, ...unbounded } = gross;
      const { validUntil: _priceBound, ...openPrice } = declared;
      const daily = yield* ask({
        category: stated,
        gross: { ...unbounded, referenceGrossAmount: '48.4' },
        net: openPrice,
      }).outcome;
      expect(daily).toMatchObject({
        evidence: { validUntil: { epochMilliseconds: Date.parse('2026-12-14T10:00:00Z') } },
      });

      // Tax states no reference price: the current price stays stated, with no reduction.
      const unreferenced = yield* ask({ category: stated, net: declared }).outcome;
      expectTagged(unreferenced, 'Usable');
      expect(JSON.stringify(unreferenced)).not.toContain('referenceAmount');

      // The Catalog cannot say since when the category holds: no earlier price is asked for.
      const unknownSince = ask({ net: declared });
      expectTagged(yield* unknownSince.outcome, 'Usable');
      expect(unknownSince.asked.find(({ path }) => path === 'public-gross-price')?.body).not.toHaveProperty(
        'priorPrice',
      );
    }),
  );

  it.effect('prices and taxes a whole pack as that exact Package Option, never as its Variant', () =>
    Effect.gen(function* pack() {
      const packageDefinitionId = id(9);
      const world = ask({ packageDefinitionId });
      expectTagged(yield* world.outcome, 'Usable');
      const packageOption = { packageDefinitionId, revision: 2 };
      expect(Object.fromEntries(world.asked.map(({ body, path }) => [path, body]))).toMatchObject({
        'catalog-tax-category': { packageDefinitionId, productId, variantId },
        'public-gross-price': { packageOption },
        'public-offer-price': { packageOption },
      });
    }),
  );

  it.effect('leaves out an offer an owner states no price or category for, and a pack with no stated meaning', () =>
    Effect.gen(function* withheld() {
      for (const answers of [
        { net: { outcome: 'NO_PRICE', reason: 'PRICE_ABSENT' } },
        { category: { outcome: 'NOT_STATED' } },
        { packageDefinitionId: id(9), packStated: false },
        { category: { outcome: 'NOT_STATED' }, packageDefinitionId: id(9) },
      ]) {
        expectTagged(yield* ask(answers).outcome, 'Absent', { reason: 'NOT_ELIGIBLE' });
      }
    }),
  );

  it.effect('states no amount an owner cannot establish', () =>
    Effect.gen(function* unproven() {
      for (const [answers, reason] of [
        [{ net: { outcome: 'INDETERMINATE', reason: 'PRICE_UNVERIFIED' } }, 'INDETERMINATE'],
        [{ net: { outcome: 'CONFLICT', reason: 'PRICE_CONFLICT' } }, 'OWNER_CONFLICT'],
        [{ category: { outcome: 'AMBIGUOUS' } }, 'OWNER_CONFLICT'],
        [{ gross: { outcome: 'INDETERMINATE', reason: 'TAX_RULE' } }, 'INDETERMINATE'],
      ] as const) {
        expectTagged(yield* ask(answers).outcome, 'Unverifiable', { reason });
      }
    }),
  );
});
