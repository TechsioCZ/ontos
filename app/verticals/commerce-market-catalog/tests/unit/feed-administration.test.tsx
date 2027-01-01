// @rstest-environment happy-dom
// The Feedy page with its real clients: Merchandise answers in process and keeps one revision per feed, as its owner
// does. Every control of a feed sends a command for that feed only, and none of them touches the link lock.
import { acted, buttons, settle, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import {
  ManageCatalogActionApi,
  ManageCatalogActionConflictProblemSchema,
  ManageCatalogActionInvalidProblemSchema,
  ManageCatalogActionSchemaErrorMiddleware,
} from '@app/merchandise/apis/manage-catalog-action';
import type { ManageCatalogPayloadSchema } from '@app/merchandise/apis/manage-catalog-action';
import { RecordsApi, RecordsResponseSchema } from '@app/merchandise/apis/records';
import type { RecordsRequest } from '@app/merchandise/apis/records';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { saveLabelsFor } from '@app/admin-ui';
import type { InvalidFeedSettings } from '@app/merchandise-storefront-contracts/feed-settings';
import { HttpApiBuilder, HttpApiMiddleware } from '@modern-js/bff-effect/effect-edge';
import { toaster } from '@techsio/ui-kit/molecules/toast';
import { Effect, Layer, Option, Predicate, Schema } from 'effect';
import { afterEach, beforeEach, expect, it, rs } from 'effect-rstest';
import {
  StorefrontApplicationsApi,
  StorefrontApplicationsResponseSchema,
} from '../../../storefront-registry/shared/apis/storefront-applications.ts';
import {
  CurrentMarketCatalogApi,
  CurrentMarketCatalogResponseSchema,
} from '../../shared/apis/current-market-catalog.ts';
import {
  feedCategoryData,
  feedProductData,
  feedsData,
  marketCatalogData,
  marketSettingsData,
  storefrontsData,
} from '../../src/market-admin/page-data.ts';
import { FeedsPage } from '../../src/routes/[lang]/prodej/feedy/page.tsx';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const czech = moduleText('cs');
const copy = (path: string, values?: Record<string, string | number>) =>
  czech(`commerce-market-catalog.pages.feeds.${path}`, values);
const labels = saveLabelsFor('cs');

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7';
const marketId = '30000000-0000-4000-8000-000000000001';
const storefrontAppId = 'akros-storefront';
const instant = '2026-12-01T00:00:00.000Z';
const target = { marketId, storefrontAppId };
const ref = (moduleId: string, name: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${name}`,
  tenantId,
});
const catalogRef = (name: string, resourceId: string) => ref('commerce.market-catalog', name, resourceId);

const catalog = Schema.decodeUnknownSync(CurrentMarketCatalogResponseSchema)({
  associations: [
    {
      associationRef: catalogRef('storefront-association', '40000000-0000-4000-8000-000000000001'),
      channel: 'B2C',
      effectivePeriod: { startsAt: instant },
      marketDefinitionRevisionRef: catalogRef('market-definition-revision', '66666666-6666-4666-8666-666666666666'),
      marketRef: catalogRef('market', marketId),
      provenance: { kind: 'CONFIGURATION_ACTION', reference: 'test' },
      revision: 1,
      sellingLegalEntityRef: ref('core.identity', 'legal-entity', legalEntityId),
      storefrontRef: { appId: storefrontAppId, tenantId },
    },
  ],
  completenessEvidence: {
    observedAt: instant,
    ownerRevision: 'commerce.market-catalog.current:v1:generation:1',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: 'commerce.market-catalog.current:v1:test' },
  },
  markets: [
    {
      channels: ['B2C'],
      definitionRevisionRef: catalogRef('market-definition-revision', '66666666-6666-4666-8666-666666666666'),
      effectivePeriod: { startsAt: instant },
      jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
      lifecycle: 'ACTIVE',
      marketCode: 'AKROS-CZ',
      marketRef: catalogRef('market', marketId),
      purpose: 'Czech retail commerce',
      revision: 1,
      sellingLegalEntityRef: ref('core.identity', 'legal-entity', legalEntityId),
      supportedLocales: ['cs-CZ'],
    },
  ],
  observedAt: instant,
});
const storefronts = Schema.decodeUnknownSync(StorefrontApplicationsResponseSchema)({
  applications: [
    {
      allowedChannels: ['B2C'],
      allowedOrigins: ['https://akros.dev.example'],
      effectiveInterval: { effectiveFrom: instant },
      lifecycle: 'ACTIVE',
      revision: 1,
      storefrontAppId,
      storefrontApplicationRef: ref('commerce.storefront-registry', 'storefront-application', storefrontAppId),
    },
  ],
  observedAt: instant,
});

type Answer = typeof RecordsResponseSchema.Encoded;
type AnsweredFeed = NonNullable<Answer['feeds']>[number];
type Feed = Exclude<AnsweredFeed, InvalidFeedSettings>;
const feedOf = (feed: Feed['feed'], revision: number): Feed => ({
  active: true,
  categoryMapping: [],
  excludedItems: [],
  feed,
  refreshMinutes: 15,
  revision,
  sourceDomain: 'public',
  sourceDomains: [
    { domain: 'public', origin: 'https://akros.cz' },
    { domain: 'environment', origin: 'https://akros.dev.example' },
  ],
  sourceOrigin: 'https://akros.cz',
});
/** What Merchandise holds: the three feeds with revisions unlike the catalogue's, and the link locks. */
const initialFeeds = () => ({
  'google.xml': feedOf('google.xml', 4),
  'heureka.xml': feedOf('heureka.xml', 0),
  'zbozi.xml': feedOf('zbozi.xml', 9),
});
let feeds = initialFeeds();
/** The feed Merchandise answers as one whose saved settings do not decode. */
let invalidFeed: Feed['feed'] | null = null;
type Locks = NonNullable<NonNullable<Answer['storefrontCatalogSettings']>[string]['feedLocks']>;
let feedLocks: Locks = [];
const CATALOG_REVISION = 17;
const commands: (typeof ManageCatalogPayloadSchema.Encoded)[] = [];
let feedReads = 0;

const bolt = {
  active: true,
  category: 'Šrouby',
  createdAt: instant,
  currentPriceMinor: 100,
  id: 'p-1',
  lowStock: false,
  lowStockThreshold: 0,
  name: 'Šroub A',
  priceHistory: [],
  sku: 'SKU-1',
  stockOnHand: 0,
  stockValueMinor: 0,
  unit: 'ks' as const,
  updatedAt: instant,
};
const trail = { id: 'c-1', trail: 'Šrouby › DIN 912' };
const answerRecords = ({ view }: RecordsRequest) => {
  if (view?.feeds !== undefined) {
    feedReads += 1;
  }
  const answer: Answer = {
    actorPrincipalRef: { principalId: '20000000-0000-4000-8000-000000000002', tenantId },
    canManageCatalog: true,
    canWrite: true,
    categoryMatches: [trail],
    categoryTrails: [trail],
    feeds: Object.values(feeds).map((feed): AnsweredFeed =>
      feed.feed === invalidFeed ? { feed: feed.feed, settingsInvalid: true } : feed,
    ),
    markets: [],
    movements: [],
    orders: [],
    products: [bolt],
    revision: CATALOG_REVISION,
    storefrontCatalogSettings: { [storefrontAppId]: { feedLocks, mainSourceProductsOnly: true } },
  };
  return Schema.decodeEffect(RecordsResponseSchema)(answer).pipe(Effect.orDie);
};

const conflict = Schema.decodeUnknownSync(ManageCatalogActionConflictProblemSchema)({
  _tag: 'ManageCatalogActionConflictProblem',
  code: 'merchandise_revision_conflict',
  detail: 'The feed settings changed; refresh before another change',
  status: 409,
  title: 'Conflict',
  type: 'https://ontos.dev/problems/conflict',
});
/** The owner's rules: a feed is saved against its own revision, a lock against the catalogue's. */
const apply = Effect.fn('Test.applyFeedCommand')(function* apply(payload: typeof ManageCatalogPayloadSchema.Encoded) {
  commands.push(payload);
  const { command, expectedRevision } = payload;
  if (Predicate.isTagged(command, 'ConfigureFeed')) {
    feedLocks = command.access === 'public' ? [] : [{ feed: command.feed, marketId, tokenDigest: command.access }];
    return { entityIds: [], revision: CATALOG_REVISION };
  }
  if (Predicate.isTagged(command, 'RequestFeedRun')) {
    feeds[command.feed] = { ...feeds[command.feed], runRequestedAt: '2026-12-01T10:00:00.000Z' };
  }
  if (Predicate.isTagged(command, 'ConfigureFeedSettings')) {
    if (feeds[command.feed].revision !== expectedRevision) {
      return yield* Effect.fail(conflict);
    }
    feeds[command.feed] = { ...feeds[command.feed], ...command.settings, revision: expectedRevision + 1 };
    return { entityIds: [], revision: expectedRevision + 1 };
  }
  return { entityIds: [], revision: expectedRevision };
});

const CatalogApi = CurrentMarketCatalogApi.prefix('/commerce-market-catalog-api');
const StorefrontsApi = StorefrontApplicationsApi.prefix('/storefront-registry-api');
const OwnerRecordsApi = RecordsApi.prefix('/merchandise-api');
const OwnerActionApi = ManageCatalogActionApi.prefix('/merchandise-api');
const network = browserNetwork(
  shellGatewayIssuer({
    'commerce-market-catalog': '/commerce-market-catalog-api',
    merchandise: '/merchandise-api',
    'storefront-registry': '/storefront-registry-api',
  }).application,
  serveApi(
    CatalogApi,
    HttpApiBuilder.group(CatalogApi, 'currentMarketCatalog', (group) =>
      group.handle('execute', () => Effect.succeed(catalog)),
    ),
  ),
  serveApi(
    StorefrontsApi,
    HttpApiBuilder.group(StorefrontsApi, 'storefrontApplications', (group) =>
      group.handle('execute', () => Effect.succeed(storefronts)),
    ),
  ),
  serveApi(
    OwnerRecordsApi,
    HttpApiBuilder.group(OwnerRecordsApi, 'records', (group) =>
      group.handle('execute', ({ payload }) => Effect.suspend(() => answerRecords(payload))),
    ),
  ),
  serveApi(
    OwnerActionApi,
    HttpApiBuilder.group(OwnerActionApi, 'manageCatalogAction', (group) =>
      group.handle('execute', ({ payload }) => apply(payload)),
    ).pipe(
      Layer.provide(
        HttpApiMiddleware.layerSchemaErrorTransform(ManageCatalogActionSchemaErrorMiddleware, () =>
          Effect.fail(
            ManageCatalogActionInvalidProblemSchema.make({
              detail: 'The test endpoint received an invalid request.',
              status: 400,
              title: 'Invalid request',
              type: 'https://ontos.dev/problems/action-invalid',
            }),
          ),
        ),
      ),
    ),
  ),
);

const idle = networkIdle.pipe(Effect.andThen(settle));
const mount = Effect.gen(function* mountFeeds() {
  yield* Layer.build(network);
  yield* pinTestDocument;
  const { router } = yield* mountInRoute(<FeedsPage context={{ legalEntityId, principalId: 'user', tenantId }} />, {
    url: '/cs/prodej/feedy',
  });
  yield* waitUntil(() => buttons(copy('run')).length === (invalidFeed === null ? 3 : 2));
  yield* idle;
  return router;
});
/** The nth button of that name: the page lists Google, Zboží.cz and Heureka in this order. */
const click = (name: string, index = 0) =>
  acted(() => Option.getOrThrow(Option.fromUndefinedOr(buttons(name)[index])).click()).pipe(Effect.andThen(idle));
const field = (name: string) =>
  Option.getOrThrow(Option.fromNullOr(document.querySelector<HTMLInputElement>(`input[name="${name}"]`)));
const type = (name: string, value: string) =>
  acted(() => {
    const input = field(name);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const downloads = () => [...document.querySelectorAll<HTMLAnchorElement>('a[download]')].map(({ href }) => href);

beforeEach(() => {
  rs.stubGlobal('ULTRAMODERN_PUBLIC_URL_AKROS_STOREFRONT', 'https://akros.dev.example');
  commands.length = 0;
  feedReads = 0;
  feedLocks = [];
  feeds = initialFeeds();
  invalidFeed = null;
  for (const store of [
    feedCategoryData,
    feedProductData,
    feedsData,
    marketCatalogData,
    marketSettingsData,
    storefrontsData,
  ]) {
    store.invalidate();
  }
  toaster.remove();
});
afterEach(() => {
  unmountAll();
  toaster.remove();
  rs.unstubAllGlobals();
});

it.live('turns one feed off against its own revision and leaves the others and every lock alone', () =>
  Effect.gen(function* deactivate() {
    yield* mount;
    expect(buttons(copy('deactivate'))).toHaveLength(3);
    yield* click(copy('deactivate'), 1);
    yield* waitUntil(() => buttons(copy('activate')).length === 1);
    expect(commands).toEqual([
      {
        command: { _tag: 'ConfigureFeedSettings', feed: 'zbozi.xml', settings: { active: false }, ...target },
        expectedRevision: 9,
      },
    ]);
    expect(buttons(copy('deactivate'))).toHaveLength(2);
    expect(buttons(copy('lock'))).toHaveLength(3);
    expect(text()).toContain(copy('downloadInactive'));
    expect(downloads()).toEqual([
      'https://akros.dev.example/api/feeds/cs/google.xml?download=1',
      'https://akros.dev.example/api/feeds/cs/heureka.xml?download=1',
    ]);
    // The page read the new revision, so the next change of the same feed is accepted.
    yield* click(copy('activate'));
    yield* waitUntil(() => buttons(copy('deactivate')).length === 3);
    expect(commands[1]).toMatchObject({ command: { settings: { active: true } }, expectedRevision: 10 });
  }),
);

it.live('excludes an item and maps a category for one feed, and sends only these settings after Save', () =>
  Effect.gen(function* saveLists() {
    yield* mount;
    yield* click(copy('settings.show'));
    yield* type('feed-item-search-Google', 'šroub');
    yield* waitUntil(() => buttons(copy('items.exclude')).length === 1);
    yield* click(copy('items.exclude'));
    yield* type('feed-category-search-Google', 'din');
    yield* waitUntil(() => buttons(copy('categories.add')).length === 1);
    yield* click(copy('categories.add'));
    expect(buttons(labels.save)[0]?.disabled).toBe(true);
    yield* type('feed-category-Google-c-1', 'Hardware > Bolts');
    expect(commands).toEqual([]);
    yield* click(labels.save);
    yield* waitUntil(() => commands.length === 1 && text().includes(copy('saved')));
    expect(commands).toEqual([
      {
        command: {
          _tag: 'ConfigureFeedSettings',
          feed: 'google.xml',
          settings: {
            categoryMapping: [{ categoryId: 'c-1', channelCategory: 'Hardware > Bolts' }],
            excludedItems: [{ productId: 'p-1' }],
          },
          ...target,
        },
        expectedRevision: 4,
      },
    ]);
    yield* idle;
    yield* click(copy('items.include'));
    yield* click(labels.save);
    yield* waitUntil(() => commands.length === 2);
    expect(commands[1]).toMatchObject({ command: { settings: { excludedItems: [] } }, expectedRevision: 5 });
  }),
);

it.live('reports a stale revision, reads the feeds again and lets the person take the latest version', () =>
  Effect.gen(function* staleRevision() {
    yield* mount;
    yield* click(copy('settings.show'), 2);
    yield* type('feed-item-search-Heureka', 'šroub');
    yield* waitUntil(() => buttons(copy('items.exclude')).length === 1);
    yield* click(copy('items.exclude'));
    // Someone else saved this feed after the page read it.
    feeds['heureka.xml'] = { ...feeds['heureka.xml'], refreshMinutes: 60, revision: 1 };
    const reads = feedReads;
    yield* click(labels.save);
    yield* waitUntil(() => text().includes(labels.conflict));
    yield* idle;
    expect(feedReads).toBeGreaterThan(reads);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.expectedRevision).toBe(0);
    yield* click(labels.reloadLatest);
    expect(text()).not.toContain(labels.conflict);
    expect(text()).toContain(copy('items.empty'));
    expect(document.querySelector<HTMLSelectElement>('select[name="feed-interval-heureka.xml"]')?.value).toBe('60');

    feeds['google.xml'] = { ...feeds['google.xml'], active: false, revision: 5 };
    yield* click(copy('deactivate'));
    yield* waitUntil(() => text().includes(copy('conflict')));
    yield* waitUntil(() => buttons(copy('activate')).length === 1);
  }),
);

it.live('requests a run of one feed and shows its result and problem items after a refresh', () =>
  Effect.gen(function* requestRun() {
    yield* mount;
    expect(text()).toContain(copy('status.never'));
    yield* click(copy('run'), 2);
    yield* waitUntil(() => text().includes(copy('runRequested', { name: 'Heureka' })));
    expect(commands).toEqual([
      { command: { _tag: 'RequestFeedRun', feed: 'heureka.xml', ...target }, expectedRevision: 0 },
    ]);
    yield* waitUntil(() => text().includes('Co nejdříve, vyžádáno'));
    feeds['heureka.xml'] = {
      ...feeds['heureka.xml'],
      lastRun: {
        counts: { excluded: 2, offers: 120, problems: 130, products: 90 },
        failure: 'Katalog se nepodařilo načíst celý.',
        finishedAt: '2026-12-01T10:02:00.000Z',
        problems: [{ name: 'Matice B', productId: 'p-2', reason: 'NO_IMAGE', sku: 'SKU-2' }],
        result: 'FAILED',
        startedAt: '2026-12-01T10:01:00.000Z',
      },
    };
    yield* click(copy('refresh'));
    yield* waitUntil(() => text().includes(copy('status.FAILED')));
    expect(text()).toContain('Katalog se nepodařilo načíst celý.');
    expect(text()).toContain(`${copy('status.offers')}: 120`);
    // Staff asked before this run, and the shop retries it sooner than the interval says.
    expect(text()).toContain(copy('status.nextRetry'));
    expect(text()).not.toContain('Co nejdříve, vyžádáno');
    yield* click(copy('problems.show', { total: 130 }));
    expect(text()).toContain('Matice B');
    expect(text()).toContain(copy('problems.NO_IMAGE'));
    expect(text()).toContain(copy('problems.truncated', { shown: 1, total: 130 }));
  }),
);

it.live('shows the notes of a successful run as warnings, never as its failure', () =>
  Effect.gen(function* runNotes() {
    feeds['google.xml'] = {
      ...feeds['google.xml'],
      lastRun: {
        counts: { excluded: 0, offers: 120, problems: 0, products: 90 },
        finishedAt: '2026-12-01T10:02:00.000Z',
        notes: ['SOURCE_DOMAIN_NOT_APPROVED'],
        problems: [],
        result: 'SUCCEEDED',
        startedAt: '2026-12-01T10:01:00.000Z',
      },
      nextRunAt: '2099-12-01T10:16:00.000Z',
    };
    yield* mount;
    expect(text()).toContain(copy('status.SUCCEEDED'));
    expect(text()).toContain('1. 12. 2099');
    expect(text()).not.toContain(copy('status.nextRetry'));
    expect(text()).toContain(copy('notes.SOURCE_DOMAIN_NOT_APPROVED'));
    expect(text()).not.toContain(copy('status.FAILED'));
    expect(text()).not.toContain(copy('notes.SETTINGS_NOT_VALID'));
  }),
);

it.live('says which feed has unreadable settings and keeps the other two and every lock usable', () =>
  Effect.gen(function* unreadableSettings() {
    invalidFeed = 'zbozi.xml';
    yield* mount;
    expect(text()).toContain(copy('settingsInvalid'));
    expect(text()).not.toContain(copy('loadFailed'));
    expect(buttons(copy('settings.show'))).toHaveLength(2);
    expect(buttons(copy('deactivate'))).toHaveLength(2);
    expect(buttons(copy('lock'))).toHaveLength(3);
  }),
);

it.live(
  'still locks a feed against the catalogue revision and offers the file only through the shown private link',
  () =>
    Effect.gen(function* lockFeed() {
      yield* mount;
      yield* click(copy('lock'));
      yield* waitUntil(() => buttons(copy('publish')).length === 1);
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({
        command: { _tag: 'ConfigureFeed', feed: 'google.xml', marketId, storefrontAppId },
        expectedRevision: CATALOG_REVISION,
      });
      expect(downloads()[0]).toMatch(/google\.xml\?token=[\da-f-]{36}&download=1$/u);
      expect(buttons(copy('deactivate'))).toHaveLength(3);
      // Another visit knows only the digest.
      unmountAll();
      yield* mountInRoute(<FeedsPage context={{ legalEntityId, principalId: 'user', tenantId }} />, {
        url: '/cs/prodej/feedy',
      });
      yield* waitUntil(() => buttons(copy('publish')).length === 1);
      yield* idle;
      expect(downloads()).toHaveLength(2);
      expect(text()).toContain(copy('downloadLocked'));
      yield* click(copy('publish'));
      yield* waitUntil(() => downloads().length === 3);
      expect(commands[1]).toMatchObject({ command: { _tag: 'ConfigureFeed', access: 'public' } });
    }),
);

it.live('asks before the page is left with unsaved settings, and leaves once they are discarded', () =>
  Effect.gen(function* leaveUnsaved() {
    const router = yield* mount;
    yield* click(copy('settings.show'));
    yield* type('feed-item-search-Google', 'šroub');
    yield* waitUntil(() => buttons(copy('items.exclude')).length === 1);
    yield* click(copy('items.exclude'));
    yield* acted(() => {
      void router.navigate({ to: '/cs/eshopy' });
    });
    yield* waitUntil(() => buttons(labels.discard).length === 1);
    expect(router.state.location.pathname).toBe('/cs/prodej/feedy');
    yield* click(labels.discard);
    yield* waitUntil(() => router.state.location.pathname === '/cs/eshopy');
    expect(commands).toEqual([]);
  }),
);
