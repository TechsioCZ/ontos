import {
  PublicationDisclosureRequestSchema,
  PublicationDisclosureResponseSchema,
} from '@app/assortment-contracts/publication-disclosure';
import type { PublicationDisclosureRequest } from '@app/assortment-contracts/publication-disclosure';
import type { ResolveCommerceMarketResponseSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { Layer, Effect, Option, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { LanguageTagSchema } from '../../../src/domain/identifiers.ts';
import { OfferSelectionSchema, RouteTargetSchema } from '../../../src/domain/items.ts';
import { disclosurePortWith } from '../../../src/owners/assortment/disclosure.ts';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import type { OwnerCallAcquirer } from '../../../src/owners/clients.ts';
import { DisclosurePort, DisclosurePrefetch } from '../../../src/ports/disclosure.ts';
import { withReadScope } from '../../../src/owners/read-memos.ts';
import { feedContext, legalEntity, sitemapContext } from '../domain/fixtures.ts';
import { withStandInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * What Assortment is asked once for a whole build (#2244). Its batch read takes up to 50 Products; what it states for
 * each is the answer of that Product, and anything short of exactly the asked Products leaves each one to be asked for by
 * itself, as it always was.
 */

const id = (digit: number) =>
  `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const tenantId = id(6);
const at = '2026-12-13T10:00:00.000Z';
const marketId = id(7);
const productIdOf = (n: number) => `aaaaaaaa-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const categoryId = id(9);

const feed = feedContext({ commercial: { currency: 'CZK', marketId, sellingLegalEntityId: legalEntity } });
const sitemap = sitemapContext();
const selectionOf = (n: number) =>
  Schema.decodeUnknownSync(OfferSelectionSchema)({
    productId: productIdOf(n),
    quantity: { amount: '1', unit: 'ks' },
    variantId: id(4),
  });
const route = Schema.decodeUnknownSync(RouteTargetSchema);
const productRoute = (n: number) => route({ _tag: 'ProductRoute', productId: productIdOf(n) });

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

const position = { generation: id(5), tenantId, validUntil: '2026-12-14T00:00:00.000Z' };
/** Assortment keeps every Product whose number is a multiple of three out of public use. */
const outcomeOf = (productId: string) =>
  Number.parseInt(productId.slice(-12), 16) % 3 === 0 ? 'NOT_DISCLOSED' : 'DISCLOSED';

const tuple = (resourceId: string) => ({
  associationRef: {
    moduleId: 'commerce.market-catalog' as const,
    resourceId: `association-${resourceId}`,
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
    resourceId,
    resourceType: 'core.identity.legal-entity' as const,
    tenantId,
  },
  supportedLocales: ['cs'],
});
const markets: typeof ResolveCommerceMarketResponseSchema.Encoded = {
  choices: [tuple(legalEntity), tuple(id(8))],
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

const acquire: OwnerCallAcquirer = () =>
  Effect.succeed({
    apiBaseUrl: 'https://owner.test/api',
    authorization: 'Bearer test' as const,
    compositionRevision: 'composition',
    expiresAt: 0,
  });

/** What the harness answers Assortment for a question; the answer is the wire's JSON and its own schema accepts it. */
type JsonObject = Readonly<Record<string, Schema.Json>>;
type Disclosure = (question: PublicationDisclosureRequest) => JsonObject;

const productIdsOf = (question: PublicationDisclosureRequest): readonly string[] =>
  question.kind === 'products' ? question.productIds : [];

/** Owners that answer Assortment by the function given and the Market Catalog by one fixed answer; every question is kept. */
const owners = (disclose: Disclosure) => {
  const asked: { readonly path: string; readonly question: PublicationDisclosureRequest }[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname.split('/').at(-1) ?? '';
    return request.json().then((body) => {
      if (path === 'resolve-commerce-market') {
        asked.push({ path, question: { kind: 'changes' } });
        return Response.json(markets);
      }
      const question = Schema.decodeUnknownSync(PublicationDisclosureRequestSchema)(body);
      asked.push({ path, question });
      return Response.json(disclose(question));
    });
  };
  return { acquire, asked, fetch };
};

const honest: Disclosure = (question) => {
  const answer =
    question.kind === 'category'
      ? { categoryId: question.categoryId, kind: 'category', observedAt: at, outcome: 'DISCLOSED', position }
      : {
          kind: 'products',
          observedAt: at,
          position,
          products: productIdsOf(question).map((productId) => ({ outcome: outcomeOf(productId), productId })),
        };
  Schema.decodeUnknownSync(PublicationDisclosureResponseSchema)(answer);
  return answer;
};

const within =
  (world: ReturnType<typeof owners>, scoped: boolean) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Layer.build(disclosurePortWith(world.acquire)).pipe(
      Effect.flatMap((ports) => Effect.provideContext(scoped ? withReadScope(effect) : effect, ports)),
      Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
      Effect.provideService(FetchHttpClient.Fetch, world.fetch),
    );

/** The feed's builder: say which Products it is about to judge, then judge each of them. */
const judgeFeed = (numbers: readonly number[]) =>
  Effect.gen(function* judge() {
    const prefetch = yield* DisclosurePrefetch;
    const port = yield* DisclosurePort;
    yield* prefetch(
      feed,
      numbers.map((n) => productIdOf(n)),
    );
    return yield* Effect.forEach(numbers, (n) => port.discloseSelection(feed, selectionOf(n)), { concurrency: 1 });
  });

const DISCLOSURE = 'publication-disclosure';
const calls = (world: ReturnType<typeof owners>, path: string) => world.asked.filter((call) => call.path === path);
/** How many Products each question to Assortment named; a question of a Category names none. */
const productsAsked = (world: ReturnType<typeof owners>) =>
  calls(world, DISCLOSURE).map(({ question }) => productIdsOf(question).length);

const numbers = Array.from({ length: 120 }, (_, index) => index + 1);
const cs = Schema.decodeUnknownSync(LanguageTagSchema)('cs');
const en = Schema.decodeUnknownSync(LanguageTagSchema)('en');

/** A batch is any question that names more than one Product; the answer to a question of one Product stays honest. */
const dishonestInBatches =
  (answerBatch: (question: PublicationDisclosureRequest, ids: readonly string[]) => JsonObject): Disclosure =>
  (question) => {
    const ids = productIdsOf(question);
    return ids.length > 1 ? answerBatch(question, ids) : honest(question);
  };

const productsOf = (ids: readonly string[]) => ({
  kind: 'products',
  observedAt: at,
  position,
  products: ids.map((productId) => ({ outcome: 'DISCLOSED', productId })),
});

describe('Assortment is asked for a build in batches (#2244)', () => {
  it.effect('asks for 120 Products in three questions and judges each as its own question would', () =>
    Effect.gen(function* batched() {
      const batch = owners(honest);
      const batchedAnswers = yield* within(batch, true)(judgeFeed(numbers));
      expect(productsAsked(batch)).toEqual([50, 50, 20]);

      const single = owners(honest);
      const singleAnswers = yield* within(single, false)(judgeFeed(numbers));
      expect(calls(single, DISCLOSURE)).toHaveLength(120);
      expect(batchedAnswers).toEqual(singleAnswers);
      expect(batchedAnswers.filter(Predicate.isTagged('Absent'))).toHaveLength(40);
    }),
  );

  it.effect('asks nothing ahead without the scope of a build, and takes nothing from one build into the next', () =>
    Effect.gen(function* unscoped() {
      const world = owners(honest);
      yield* within(world, false)(judgeFeed([1, 2]));
      expect(productsAsked(world)).toEqual([1, 1]);
      yield* within(world, true)(judgeFeed([1, 2]));
      yield* within(world, true)(judgeFeed([1, 2]));
      // Each build asks for itself: nothing of one is taken into the next.
      expect(productsAsked(world)).toEqual([1, 1, 2, 2]);
    }),
  );

  const dishonest: readonly (readonly [string, Disclosure])[] = [
    ['omits one of the Products', dishonestInBatches((_question, ids) => productsOf(ids.slice(1)))],
    [
      'names one Product twice',
      dishonestInBatches((_question, ids) => productsOf([...ids.slice(1), ...ids.slice(1, 2)])),
    ],
    [
      'answers for another Tenant',
      dishonestInBatches((question) => ({ ...honest(question), position: { ...position, tenantId: id(1) } })),
    ],
    ['cannot tell', dishonestInBatches(() => ({ kind: 'indeterminate', observedAt: at }))],
  ];

  for (const [name, disclose] of dishonest) {
    it.effect(`keeps nothing of a batch whose answer ${name}, and asks each Product for itself`, () =>
      Effect.gen(function* failedClosed() {
        const world = owners(disclose);
        const answers = yield* within(world, true)(judgeFeed([1, 2, 3]));
        expect(productsAsked(world)).toEqual([3, 1, 1, 1]);
        const single = owners(honest);
        expect(answers).toEqual(yield* within(single, false)(judgeFeed([1, 2, 3])));
      }).pipe(withStandInDatabaseClock),
    );
  }

  it.effect('asks the Market Catalog and each Product or Category of a sitemap once, however many languages', () =>
    Effect.gen(function* sitemapReads() {
      const world = owners(honest);
      const answers = yield* within(
        world,
        true,
      )(
        Effect.gen(function* judge() {
          const port = yield* DisclosurePort;
          const prefetch = yield* DisclosurePrefetch;
          yield* prefetch(sitemap, [productIdOf(1), productIdOf(2)]);
          const category = route({ _tag: 'ProductCategoryRoute', categoryId });
          return yield* Effect.forEach(
            [
              [productRoute(1), cs],
              [productRoute(1), en],
              [productRoute(2), cs],
              [productRoute(2), en],
              [category, cs],
              [category, en],
            ] as const,
            ([target, language]) => port.discloseRoute(sitemap, language, target),
            { concurrency: 1 },
          );
        }),
      );
      expect(calls(world, 'resolve-commerce-market')).toHaveLength(1);
      expect(productsAsked(world)).toEqual([2, 0]);
      expect(calls(world, DISCLOSURE).map(({ question }) => question.kind)).toEqual(['products', 'category']);
      expect(answers.every(Predicate.isTagged('Usable'))).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
});
