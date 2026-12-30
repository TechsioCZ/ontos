// @rstest-environment happy-dom
// The market detail reads the market's revisions only when somebody opens them, or when the company's current catalog
// does not hold the market. The real page, stores and generated clients run; the owners answer in process.
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { RecordsApi, RecordsResponseSchema } from '@app/merchandise/apis/records';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { StorefrontApplicationsApi } from '../../../storefront-registry/shared/apis/storefront-applications.ts';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Schema } from 'effect';
import { afterEach, beforeEach, expect, it } from 'effect-rstest';
import {
  CurrentMarketCatalogApi,
  CurrentMarketCatalogResponseSchema,
} from '../../shared/apis/current-market-catalog.ts';
import { MarketAdministrationApi } from '../../shared/apis/market-administration.ts';
import { MarketHistoryApi, MarketHistoryResponseSchema } from '../../shared/apis/market-history.ts';
import { MarketDetailPage, preloadPage } from '../../src/routes/[lang]/prodej/eshopy/trhy/[marketId]/page.tsx';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const instant = '2030-01-01T00:00:00.000Z';
const listedMarketId = '44444444-4444-4444-8444-444444444444';
const unlistedMarketId = '55555555-5555-4555-8555-555555555555';
const definitionOf = (marketId: string) => ({
  channels: ['B2C'],
  definitionRevisionRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: '66666666-6666-4666-8666-666666666666',
    resourceType: 'commerce.market-catalog.market-definition-revision',
    tenantId,
  },
  effectivePeriod: { startsAt: instant },
  jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
  lifecycle: 'ACTIVE',
  marketCode: 'CZ_MAIN',
  marketRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: marketId,
    resourceType: 'commerce.market-catalog.market',
    tenantId,
  },
  purpose: 'Czech commerce',
  revision: 1,
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: '33333333-3333-4333-8333-333333333333',
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  supportedLocales: ['cs-CZ'],
});
const catalog = Schema.decodeUnknownSync(CurrentMarketCatalogResponseSchema)({
  associations: [],
  completenessEvidence: {
    observedAt: instant,
    ownerRevision: 'commerce.market-catalog.current:v1:generation:1',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: 'commerce.market-catalog.current:v1:test' },
  },
  markets: [definitionOf(listedMarketId)],
  observedAt: instant,
});
const records = Schema.decodeUnknownSync(RecordsResponseSchema)({
  actorPrincipalRef: { principalId: '20000000-0000-4000-8000-000000000002', tenantId },
  canManageMarkets: false,
  canWrite: false,
  indicators: { lowStockCount: 0, openOrderValueMinor: 0, orderCount: 0, productCount: 0, stockValueMinor: 0 },
  markets: [],
  movements: [],
  orders: [],
  products: [],
  revision: 3,
});

const historyReads: string[] = [];
const CatalogApi = CurrentMarketCatalogApi.prefix('/commerce-market-catalog-api');
const AdministrationApi = MarketAdministrationApi.prefix('/commerce-market-catalog-api');
const HistoryApi = MarketHistoryApi.prefix('/commerce-market-catalog-api');
const OwnerRecordsApi = RecordsApi.prefix('/merchandise-api');
const StorefrontsApi = StorefrontApplicationsApi.prefix('/storefront-registry-api');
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
    AdministrationApi,
    HttpApiBuilder.group(AdministrationApi, 'marketAdministration', (group) =>
      group.handle('execute', () => Effect.succeed({ canCreateMarket: false })),
    ),
  ),
  serveApi(
    HistoryApi,
    HttpApiBuilder.group(HistoryApi, 'marketHistory', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.suspend(() => {
          const { resourceId } = payload.marketRef;
          historyReads.push(resourceId);
          const definition = definitionOf(resourceId);
          return Schema.decodeUnknownEffect(MarketHistoryResponseSchema)({
            associations: [],
            definitions: [definition],
            marketRef: definition.marketRef,
          }).pipe(Effect.orDie);
        }),
      ),
    ),
  ),
  serveApi(
    StorefrontsApi,
    HttpApiBuilder.group(StorefrontsApi, 'storefrontApplications', (group) =>
      group.handle('execute', () => Effect.succeed({ applications: [], observedAt: instant })),
    ),
  ),
  serveApi(
    OwnerRecordsApi,
    HttpApiBuilder.group(OwnerRecordsApi, 'records', (group) => group.handle('execute', () => Effect.succeed(records))),
  ),
);

const czech = moduleText('cs');
const say = (path: string) => czech(`commerce-market-catalog.${path}`);
/** The page as the Shell opens it: prepared first, then revealed. Every company has its own page data. */
const show = Effect.fn('showMarketDetail')(function* show(legalEntityId: string, marketId: string) {
  const context = { legalEntityId, principalId: 'person', tenantId };
  const routeParams = { marketId };
  yield* Layer.build(network);
  yield* pinTestDocument;
  yield* Effect.promise(() => preloadPage({ context, routeParams, search: '' }));
  yield* mountInRoute(<MarketDetailPage context={context} routeParams={routeParams} />, {
    path: 'prodej/eshopy/trhy/$marketId',
    url: `/cs/prodej/eshopy/trhy/${marketId}`,
  });
  yield* waitUntil(() => text().includes('Czech commerce'));
  yield* networkIdle;
});

beforeEach(() => {
  historyReads.length = 0;
});
afterEach(unmountAll);

it.live('opens a market of the current catalog without its revisions and reads them once they are opened', () =>
  Effect.gen(function* listedMarket() {
    yield* show('company-listed', listedMarketId);
    expect(historyReads).toEqual([]);
    expect(text()).not.toContain(say('detail.revisions.created'));
    const [toggle] = buttons(say('detail.revisions.title'));
    yield* acted(() => toggle?.focus());
    yield* acted(() => toggle?.click());
    yield* waitUntil(() => text().includes(say('detail.revisions.created')));
    yield* networkIdle;
    expect(historyReads).toEqual([listedMarketId]);
  }),
);

it.live('reads the revisions at once for a market the current catalog does not hold', () =>
  Effect.gen(function* unlistedMarket() {
    yield* show('company-unlisted', unlistedMarketId);
    expect(text()).toContain(say('detail.notInForce'));
    expect(historyReads).toEqual([unlistedMarketId]);
  }),
);
