// The product feeds on PostgreSQL, through the owner's write and read path on the runtime role: each feed of each market
// keeps its own settings, revision and runs, and none of it moves the company's catalog revision.
import { randomUUID } from 'node:crypto';

import {
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { defaultFeedSettings, isInvalidFeedSettings } from '@app/merchandise-storefront-contracts/feed-settings';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import { RecordsRequestSchema } from '../../shared/apis/records.ts';
import { merchandiseRelations, storefrontFeeds } from '../../src/database/schema.ts';
import { loadHead, whereScope } from '../../src/services/merchandise-store.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { TEST_FETCHED_TAX } from '../support/tax-fixtures.ts';
import { catalogState, withMerchandise } from './support/merchandise-database.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';

type Command = typeof MerchandiseCommandSchema.Encoded;
type Settings = Extract<Command, { readonly _tag: 'ConfigureFeedSettings' }>['settings'];
type FeedName = Extract<Command, { readonly _tag: 'RequestFeedRun' }>['feed'];

const APP = 'akros-storefront';
const MARKET_ID = randomUUID();
const grants = {
  catalog: true,
  cleanup: false,
  createProduct: true,
  images: false,
  markets: false,
  proposeOrderChanges: false,
  readAll: true,
  reviewOrderChanges: false,
  status: false,
  stock: false,
  storefrontOrder: false,
  writeAll: true,
};

const ownerOf = Effect.fn('StorefrontFeedsTest.ownerOf')(function* ownerOf({ scope: company }: MerchandiseFixture) {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 1 }),
    merchandiseRelations,
  );
  const scope: OperationalScope = {
    ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: randomUUID(),
      authContextRef: 'session:storefront-feeds',
      authMethod: 'session',
      ...company,
      principalId: randomUUID(),
    })),
    correlationId: 'storefront-feeds',
  };
  const apply = Effect.fn('StorefrontFeedsTest.apply')(function* apply(command: Command, expectedRevision = 0) {
    const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({ command, expectedRevision });
    const actionInvocationId = randomUUID();
    const tax = { fetched: TEST_FETCHED_TAX, refused: false };
    const result = yield* runtime.transaction((tx) =>
      installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((scoped) =>
          persistenceService(scoped, { prepared: { actionInvocationId, payload, tax }, scope }),
        ),
        Effect.flatMap((services) => services.apply(payload.command, expectedRevision, actionInvocationId)),
      ),
    );
    return result.revision;
  });
  const records = Effect.fn('StorefrontFeedsTest.records')(function* records(
    view: NonNullable<(typeof RecordsRequestSchema.Encoded)['view']>,
  ) {
    const request = yield* Schema.decodeEffect(RecordsRequestSchema)({ view });
    return yield* runtime.transaction((tx) =>
      installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((scoped) => persistenceService(scoped, { scope })),
        Effect.flatMap((services) => services.records(request, { grants })),
      ),
    );
  });
  const feeds = (marketId = MARKET_ID) =>
    records({ feeds: { marketId, storefrontAppId: APP } }).pipe(Effect.map((answer) => answer.feeds ?? []));
  const configure = (settings: Settings, expectedRevision: number, feed: FeedName = 'google.xml', app = APP) =>
    apply(
      { _tag: 'ConfigureFeedSettings', feed, marketId: MARKET_ID, settings, storefrontAppId: app },
      expectedRevision,
    );
  return { apply, configure, feeds, records };
});

const defaults = defaultFeedSettings(APP);
const excludedItems = [{ productId: 'p1', variantId: 'v1' }, { productId: 'p2' }];
const categoryMapping = [{ categoryId: 'c', channelCategory: 'Hardware > Bolts' }];

const feedSettings = Effect.fn('StorefrontFeedsTest.feedSettings')(function* feedSettings(fixture: MerchandiseFixture) {
  const { configure, feeds, records } = yield* ownerOf(fixture);
  const untouched = yield* feeds();
  expect(untouched).toMatchObject(
    ['google.xml', 'heureka.xml', 'zbozi.xml'].map((feed) => ({
      ...defaults,
      feed,
      revision: 0,
      sourceOrigin: 'https://akros.cz',
    })),
  );

  expect(yield* configure({ categoryMapping, excludedItems, refreshMinutes: 60 }, 0)).toBe(1);
  expect(yield* configure({ sourceDomain: 'environment' }, 1)).toBe(2);
  // The same settings again write nothing; another feed still saves at its own first revision.
  expect(yield* configure({ refreshMinutes: 60 }, 2)).toBe(2);
  expect(yield* configure({ active: false }, 0, 'zbozi.xml')).toBe(1);
  const google = { active: true, categoryMapping, excludedItems, refreshMinutes: 60, sourceDomain: 'environment' };
  const [savedGoogle, savedHeureka, savedZbozi] = yield* feeds();
  expect(savedGoogle).toMatchObject({ ...google, revision: 2 });
  expect(savedHeureka).toEqual(untouched[1]);
  expect(savedZbozi).toMatchObject({ ...defaults, active: false, revision: 1 });
  expect(yield* feeds(randomUUID())).toEqual(untouched);

  const answer = yield* records({
    storefront: true,
    storefrontFeeds: { marketId: MARKET_ID, storefrontAppId: APP },
  });
  expect(answer.storefrontFeeds?.[0]).toEqual({ ...google, feed: 'google.xml' });
  expect(answer.storefrontFeeds).toHaveLength(3);
  expect(answer.feeds).toBeUndefined();
  expect(answer.revision).toBe(fixture.revision);

  for (const [tag, attempt] of [
    ['MerchandiseRevisionConflict', configure({ active: false }, 1)],
    ['MerchandiseNotFound', configure({ excludedItems: [{ productId: 'nope' }] }, 2)],
    ['MerchandiseNotFound', configure({ excludedItems: [{ productId: 'p2', variantId: 'v1' }] }, 2)],
    ['MerchandiseNotFound', configure({ categoryMapping: [{ categoryId: 'nope', channelCategory: '1' }] }, 2)],
    ['MerchandiseLifecycleConflict', configure({ sourceDomain: 'public' }, 0, 'google.xml', 'sroubshop-storefront')],
  ] as const) {
    expect(Predicate.isTagged(yield* Effect.flip(attempt), tag), tag).toBe(true);
  }
  expect((yield* loadHead(fixture.db, fixture.scope))?.revision).toBe(fixture.revision);
}, Effect.scoped);

const feedRuns = Effect.fn('StorefrontFeedsTest.feedRuns')(function* feedRuns(fixture: MerchandiseFixture) {
  const { apply, configure, feeds } = yield* ownerOf(fixture);
  const request = (feed: FeedName) =>
    apply({ _tag: 'RequestFeedRun', feed, marketId: MARKET_ID, storefrontAppId: APP });
  const record = (startedAt: string, offers: number) =>
    apply({
      _tag: 'RecordFeedRun',
      feed: 'google.xml',
      marketId: MARKET_ID,
      run: {
        counts: { excluded: 2, offers, problems: 1, products: 4 },
        finishedAt: '2027-01-01T11:00:00.000Z',
        notes: ['SOURCE_DOMAIN_NOT_APPROVED'],
        problems: [{ name: 'Šroub', productId: 'p3', reason: 'NO_PUBLIC_PRICE' }],
        result: 'SUCCEEDED',
        startedAt,
      },
      storefrontAppId: APP,
    });
  yield* configure({ refreshMinutes: 60 }, 0);
  yield* configure({ active: false }, 0, 'zbozi.xml');

  yield* record('2027-01-01T10:10:00.000Z', 7);
  // A slower process reports an older build afterwards.
  yield* record('2027-01-01T10:09:00.000Z', 3);
  const [recorded, untouched] = yield* feeds();
  expect(recorded).toMatchObject({
    lastRun: { counts: { offers: 7 }, notes: ['SOURCE_DOMAIN_NOT_APPROVED'], problems: [{ productId: 'p3' }] },
    nextRunAt: DateTime.makeUnsafe('2027-01-01T11:10:00Z'),
    refreshMinutes: 60,
    revision: 1,
  });
  expect(untouched).toMatchObject({ ...defaults, revision: 0 });
  expect(untouched).not.toHaveProperty('lastRun');

  expect(yield* request('heureka.xml')).toBe(0);
  const [, requested] = yield* feeds();
  const requestedAt =
    requested === undefined || isInvalidFeedSettings(requested) ? undefined : requested.runRequestedAt;
  expect(requestedAt).toBeDefined();
  expect(requested).toMatchObject({ nextRunAt: requestedAt });
  expect(Predicate.isTagged(yield* Effect.flip(request('zbozi.xml')), 'MerchandiseLifecycleConflict')).toBe(true);
}, Effect.scoped);

const corruptedRow = Effect.fn('StorefrontFeedsTest.corruptedRow')(function* corruptedRow(fixture: MerchandiseFixture) {
  const { configure, feeds, records } = yield* ownerOf(fixture);
  const shopFeeds = records({
    storefront: true,
    storefrontFeeds: { marketId: MARKET_ID, storefrontAppId: APP },
  }).pipe(Effect.map((answer) => answer.storefrontFeeds ?? []));
  const corrupt = (values: Partial<typeof storefrontFeeds.$inferInsert>) =>
    fixture.db
      .update(storefrontFeeds)
      .set(values)
      .where(and(whereScope(storefrontFeeds, fixture.scope), eq(storefrontFeeds.feed, 'heureka.xml')));
  yield* configure({ excludedItems }, 0);
  yield* configure({ refreshMinutes: 60 }, 0, 'heureka.xml');
  yield* configure({ active: false }, 0, 'zbozi.xml');
  const [staffGoogle, staffHeureka, staffZbozi] = yield* feeds();
  const shop = yield* shopFeeds;
  expect(shop).toMatchObject([{ excludedItems }, { refreshMinutes: 60 }, { active: false }]);

  // An unreadable last run costs no feed its settings.
  yield* corrupt({ lastRun: { result: 'UNKNOWN' } });
  expect(yield* feeds()).toEqual([staffGoogle, { ...staffHeureka, lastRunInvalid: true }, staffZbozi]);
  expect(yield* shopFeeds).toEqual(shop);

  yield* corrupt({ settings: { ...defaults, refreshMinutes: 1 } });
  const invalid = { feed: 'heureka.xml', settingsInvalid: true };
  expect(yield* feeds()).toEqual([staffGoogle, invalid, staffZbozi]);
  expect(yield* shopFeeds).toEqual([shop[0], invalid, shop[2]]);
}, Effect.scoped);

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('keeps the settings of each feed apart from the other feeds, markets and the catalog', () =>
    withMerchandise(catalogState, feedSettings),
  );
  suite.effect('keeps the run that started last, and makes a feed due when staff ask for it', () =>
    withMerchandise(catalogState, feedRuns),
  );
  suite.effect('marks a feed whose stored row does not decode and answers the other two unchanged', () =>
    withMerchandise(catalogState, corruptedRow),
  );
});
