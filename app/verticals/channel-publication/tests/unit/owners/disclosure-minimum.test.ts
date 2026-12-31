import { PublicationDisclosureResponseSchema } from '@app/assortment-contracts/publication-disclosure';
import { CatalogPublicationSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import type { CatalogPublicationSourceRequest } from '@app/catalog-selection-contracts/catalog-publication-source';
import { PublicMinimumQuantityResponseSchema } from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import type { ResolveCommerceMarketResponseSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { Context, Layer, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { OfferSelectionSchema, RouteTargetSchema } from '../../../src/domain/items.ts';
import { assortmentChangesSinceWith, disclosurePortWith } from '../../../src/owners/assortment/disclosure.ts';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import type { CatalogSourceAsk } from '../../../src/owners/catalog/source.ts';
import type { OwnerCallAcquirer } from '../../../src/owners/clients.ts';
import { minimumQuantityPortWith } from '../../../src/owners/customer-context/minimum-quantity.ts';
import type { ChangeRead } from '../../../src/ports/change-signals.ts';
import { DisclosurePort } from '../../../src/ports/disclosure.ts';
import { MinimumQuantityPort } from '../../../src/ports/minimum-quantity.ts';
import { expectTagged } from '../../support/tagged.ts';
import { application, feedContext, legalEntity, sitemapContext } from '../domain/fixtures.ts';
import { withStandInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * What Assortment, the Market Catalog, the Catalog and Customer Context answers mean for a publication (#1722, #1731,
 * #1745). Every answer is encoded by the owner's own schema. The same adapters run against the real Reads in
 * `scripts/integration/channel-publication-owner-admission.test.mts`.
 */

const id = (digit: number) =>
  `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const tenantId = id(6);
const at = '2026-12-13T10:00:00.000Z';
const marketId = id(7);
const otherSeller = id(8);
const productId = id(2);
const variantId = id(4);
const categoryId = id(9);

const commercial = { currency: 'CZK', marketId, sellingLegalEntityId: legalEntity } as const;
const feed = feedContext({ commercial });
const sitemap = sitemapContext();
const selection = Schema.decodeUnknownSync(OfferSelectionSchema)({
  productId,
  quantity: { amount: '1', unit: 'ks' },
  variantId,
});
const route = Schema.decodeUnknownSync(RouteTargetSchema);
const productRoute = route({ _tag: 'ProductRoute', productId });

const delivery: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: id(1),
  compositionRevision: 'composition',
  deliveryId: id(3),
  domainEventId: id(5),
  messageId: id(4),
  producerModuleKey: 'commerce.channel-publication',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.channel-publication.refresh-admitted.v1',
  workerKey: 'commerce.channel-publication.build-revision',
};

/** Owners that answer by the path they are asked on; what was asked and under which delegation is recorded. */
const owners = (answers: Readonly<Record<string, Schema.Json>>) => {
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
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname.split('/').at(-1) ?? '';
    return request.json().then((body) => {
      asked.push({ body, path });
      return Response.json(answers[path]);
    });
  };
  return { acquire, asked, delegated, fetch };
};

const within =
  (world: ReturnType<typeof owners>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
      Effect.provideService(FetchHttpClient.Fetch, world.fetch),
    );

const position = { generation: id(5), tenantId, validUntil: '2026-12-14T00:00:00.000Z' };

const disclosed = (outcome: 'DISCLOSED' | 'INDETERMINATE' | 'NOT_DISCLOSED', answeredProduct = productId) => {
  const answer = {
    kind: 'products' as const,
    observedAt: at,
    position,
    products: [{ outcome, productId: answeredProduct }],
  };
  Schema.decodeUnknownSync(PublicationDisclosureResponseSchema)(answer);
  return answer;
};

const tuple = (sellingLegalEntityId: string) => ({
  associationRef: {
    moduleId: 'commerce.market-catalog' as const,
    resourceId: `association-${sellingLegalEntityId}`,
    resourceType: 'commerce.market-catalog.storefront-association' as const,
    tenantId,
  },
  associationRevision: 1,
  channel: 'B2C' as const,
  marketDefinitionRevisionRef: {
    moduleId: 'commerce.market-catalog' as const,
    resourceId: 'revision-1',
    resourceType: 'commerce.market-catalog.market-definition-revision' as const,
    tenantId,
  },
  marketRef: {
    moduleId: 'commerce.market-catalog' as const,
    resourceId: marketId,
    resourceType: 'commerce.market-catalog.market' as const,
    tenantId,
  },
  sellingLegalEntityRef: {
    moduleId: 'core.identity' as const,
    resourceId: sellingLegalEntityId,
    resourceType: 'core.identity.legal-entity' as const,
    tenantId,
  },
  supportedLocales: ['cs'],
});
const twoSellers: typeof ResolveCommerceMarketResponseSchema.Encoded = {
  choices: [tuple(legalEntity), tuple(otherSeller)],
  completenessEvidence: {
    observedAt: at,
    ownerRevision: 'markets:1',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: 'market-resolution' },
  },
  effectiveAt: at,
  evaluatedAt: at,
  nextApplicabilityBoundary: '2026-12-13T12:00:00.000Z',
  outcome: 'MARKET_SELECTION_REQUIRED',
};

const disclosure = <A>(
  world: ReturnType<typeof owners>,
  question: (port: (typeof DisclosurePort)['Service']) => Effect.Effect<A>,
) =>
  within(world)(
    Layer.build(disclosurePortWith(world.acquire)).pipe(
      Effect.map(Context.get(DisclosurePort)),
      Effect.flatMap(question),
    ),
  );

const state = {
  basis: { discoveryEpoch: '7', discoveryIncarnation: id(6), publicationEpoch: '9', tenantId },
  observedAt: '2026-12-13T10:00:00.000000Z',
};
const quantified = (override: { readonly unit?: string; readonly variantId?: string } = {}) =>
  Schema.decodeUnknownSync(CatalogPublicationSourceResponseSchema)({
    ...state,
    kind: 'quantified',
    quantityBasis: { divisible: false, packageDefinitionId: id(1), step: '1', unitId: id(3), unitRuleRevision: 2 },
    selection: {
      productId,
      quantity: { amount: '1', unit: override.unit ?? 'ks' },
      variantId: override.variantId ?? variantId,
    },
  });

const permitted = (amount: string) => {
  const answer = {
    amount,
    observedAt: at,
    outcome: 'PERMITTED' as const,
    ownerRevision: 'quantity-rules:3',
    validUntil: '2026-12-13T11:00:00.000Z',
  };
  Schema.decodeUnknownSync(PublicMinimumQuantityResponseSchema)(answer);
  return answer;
};

const minimum = (
  world: ReturnType<typeof owners>,
  catalog: ReturnType<typeof quantified>,
  asked: CatalogPublicationSourceRequest[] = [],
) => {
  const ask: CatalogSourceAsk = (request) =>
    Effect.sync(() => {
      asked.push(request);
      return catalog;
    });
  return within(world)(
    Layer.build(minimumQuantityPortWith(ask, world.acquire)).pipe(
      Effect.map(Context.get(MinimumQuantityPort)),
      Effect.flatMap((port) =>
        port.minimumQuantity({
          scope: { application: feed.application, channel: feed.channel, commercial: feed.commercial },
          selection,
        }),
      ),
    ),
  );
};

describe('Assortment disclosure of a publication (#1720, #1722, #1745)', () => {
  it.effect('asks about the seller and Market of the feed and takes only a disclosure as one', () =>
    Effect.gen(function* feedDisclosure() {
      const world = owners({ 'publication-disclosure': disclosed('DISCLOSED') });
      const outcome = yield* disclosure(world, (port) => port.discloseSelection(feed, selection));
      expectTagged(outcome, 'Usable', { value: 'DISCLOSED' });
      expect(outcome).toMatchObject({ evidence: { owner: 'ASSORTMENT' } });
      expect(world.asked).toMatchObject([
        {
          body: {
            channel: 'B2C',
            kind: 'products',
            productIds: [productId],
            scopes: [{ marketId, sellingLegalEntityId: legalEntity }],
            storefrontApplicationId: application.storefrontApplicationId,
          },
          path: 'publication-disclosure',
        },
      ]);
      expect(world.delegated).toMatchObject([{ audience: 'assortment', legalEntityScope: 'tenant' }]);
      const cases = [
        [disclosed('NOT_DISCLOSED'), 'Absent', 'NOT_PUBLIC'],
        [disclosed('INDETERMINATE'), 'Unverifiable', 'INDETERMINATE'],
        [disclosed('DISCLOSED', id(1)), 'Unverifiable', 'OWNER_CONFLICT'],
        [{ ...disclosed('DISCLOSED'), position: { ...position, tenantId: id(1) } }, 'Unverifiable', 'OWNER_CONFLICT'],
        [{ kind: 'indeterminate', observedAt: at }, 'Unverifiable', 'INDETERMINATE'],
      ] as const;
      for (const [answer, tag, reason] of cases) {
        const other = yield* disclosure(owners({ 'publication-disclosure': answer }), (port) =>
          port.discloseSelection(feed, selection),
        );
        expectTagged(other, tag, { reason });
      }
    }),
  );

  it.effect('lists a sitemap address only as Assortment discloses it for every seller the Storefront serves', () =>
    Effect.gen(function* sitemapDisclosure() {
      const world = owners({
        'publication-disclosure': disclosed('DISCLOSED'),
        'resolve-commerce-market': twoSellers,
      });
      const outcome = yield* disclosure(world, (port) => port.discloseRoute(sitemap, feed.language, productRoute));
      expectTagged(outcome, 'Usable');
      // The set of sellers may change before the rules do, so the earlier bound holds.
      expect(outcome).toMatchObject({
        evidence: { validUntil: { epochMilliseconds: Date.parse('2026-12-13T12:00:00Z') } },
      });
      expect(world.asked).toMatchObject([
        { body: { channel: 'B2C', storefrontRef: { appId: application.storefrontAppId, tenantId } } },
        {
          body: {
            scopes: [
              { marketId, sellingLegalEntityId: legalEntity },
              { marketId, sellingLegalEntityId: otherSeller },
            ],
          },
        },
      ]);
      expect(world.asked[0]?.body).not.toHaveProperty('explicitSelection');
      expect(world.delegated).toMatchObject([
        { audience: 'commerce-market-catalog', legalEntityScope: 'tenant' },
        { audience: 'assortment', legalEntityScope: 'tenant' },
      ]);

      const category = owners({
        'publication-disclosure': {
          categoryId,
          kind: 'category',
          observedAt: at,
          outcome: 'NOT_DISCLOSED',
          position,
        },
        'resolve-commerce-market': twoSellers,
      });
      expectTagged(
        yield* disclosure(category, (port) =>
          port.discloseRoute(sitemap, feed.language, route({ _tag: 'ProductCategoryRoute', categoryId })),
        ),
        'Absent',
        { reason: 'NOT_PUBLIC' },
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('discloses no address where no seller serves anyone, and asks nobody without a caller', () =>
    Effect.gen(function* unserved() {
      const world = owners({
        'resolve-commerce-market': { outcome: 'MARKET_NOT_ACTIVE', reason: 'the Market is not active' },
      });
      expectTagged(
        yield* disclosure(world, (port) => port.discloseRoute(sitemap, feed.language, productRoute)),
        'Unverifiable',
        { reason: 'INDETERMINATE' },
      );
      expect(world.asked).toHaveLength(1);
      const unattributed = yield* Layer.build(disclosurePortWith(world.acquire)).pipe(
        Effect.map(Context.get(DisclosurePort)),
        Effect.flatMap((port) => port.discloseSelection(feed, selection)),
      );
      expectTagged(unattributed, 'Unverifiable', { reason: 'NOT_ADMITTED' });
      expect(world.delegated).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('signals a moved rule state once for the Tenant and keeps the position it was told', () =>
    Effect.gen(function* changeSignals() {
      const changed = (moved: boolean) => ({
        changed: moved,
        kind: 'changes' as const,
        observedAt: at,
        position,
      });
      const read: ChangeRead = {
        application: feed.application,
        channel: 'B2C',
        owner: 'ASSORTMENT',
        scope: 'TENANT',
        tenantId: PublicationTenantIdSchema.make(tenantId),
      };
      const world = owners({ 'publication-disclosure': changed(true) });
      const changes = assortmentChangesSinceWith(world.acquire);
      const first = yield* within(world)(changes(read));
      expectTagged(first, 'Usable');
      expect(first).toMatchObject({
        value: { signals: [{ owner: 'ASSORTMENT', scope: { _tag: 'ChangedApplication' } }] },
      });
      const resume = 'value' in first ? first.value.resume : undefined;
      const quiet = owners({ 'publication-disclosure': changed(false) });
      const second = yield* within(quiet)(assortmentChangesSinceWith(quiet.acquire)(read, resume));
      expect(second).toMatchObject({ value: { resume, signals: [] } });
      expect(quiet.asked).toMatchObject([{ body: { kind: 'changes', since: position } }]);
    }),
  );
});

describe('Smallest public quantity of a publication (#1722, #1731)', () => {
  it.effect('asks Customer Context in the selling company with the Unit facts the Catalog states', () =>
    Effect.gen(function* permittedQuantity() {
      const world = owners({ 'public-minimum-quantity': permitted('6') });
      const catalog: CatalogPublicationSourceRequest[] = [];
      const outcome = yield* minimum(world, quantified(), catalog);
      expectTagged(outcome, 'Usable');
      expect(outcome).toMatchObject({
        evidence: {
          owner: 'COMMERCE_CUSTOMER_CONTEXT',
          validUntil: { epochMilliseconds: Date.parse('2026-12-13T11:00:00Z') },
        },
        value: { answeredFor: { selection }, fact: { amount: '6', unit: 'ks' } },
      });
      expect(catalog).toEqual([{ kind: 'quantity', selection: { productId, variantId } }]);
      expect(world.asked).toMatchObject([
        {
          body: {
            channelId: 'B2C',
            commerceMarketId: marketId,
            packageDefinitionId: id(1),
            productId,
            storefrontId: application.storefrontAppId,
            unit: { divisible: false, ruleRevision: 2, step: '1', unitId: id(3) },
            variantId,
          },
          path: 'public-minimum-quantity',
        },
      ]);
      expect(world.delegated).toMatchObject([{ legalEntityScope: 'subject', subject: { legalEntityId: legalEntity } }]);
    }),
  );

  it.effect('offers no quantity that no owner permits, and never assumes one', () =>
    Effect.gen(function* refusedQuantity() {
      const answers = [
        [
          { observedAt: at, outcome: 'NOT_PERMITTED', ownerRevision: 'quantity-rules:3', reason: 'NO_QUANTITY_POLICY' },
          'Absent',
          'NOT_SELLABLE',
        ],
        [{ observedAt: at, outcome: 'UNVERIFIABLE' }, 'Unverifiable', 'INDETERMINATE'],
        [permitted('1234567890123'), 'Unverifiable', 'INDETERMINATE'],
      ] as const;
      for (const [answer, tag, reason] of answers) {
        const outcome = yield* minimum(owners({ 'public-minimum-quantity': answer }), quantified());
        expectTagged(outcome, tag, { reason });
      }
      const notAsked = [
        [quantified({ unit: 'kg' }), 'Absent', 'NOT_SELLABLE'],
        [quantified({ variantId: id(5) }), 'Unverifiable', 'OWNER_CONFLICT'],
        [
          yield* Schema.decodeUnknownEffect(CatalogPublicationSourceResponseSchema)({ ...state, kind: 'not_sellable' }),
          'Absent',
          'NOT_SELLABLE',
        ],
      ] as const;
      for (const [catalog, tag, reason] of notAsked) {
        const world = owners({});
        expectTagged(yield* minimum(world, catalog), tag, { reason });
        expect(world.asked).toEqual([]);
      }
    }),
  );
});
