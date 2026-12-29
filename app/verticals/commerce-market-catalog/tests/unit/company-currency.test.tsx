// @rstest-environment happy-dom
import { acted, buttons, settle, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { RecordsApi, RecordsResponseSchema } from '@app/merchandise/apis/records';
import { StorefrontApplicationsApi } from '../../../storefront-registry/shared/apis/storefront-applications.ts';
import {
  CurrentMarketCatalogApi,
  CurrentMarketCatalogResponseSchema,
} from '../../shared/apis/current-market-catalog.ts';
import { MarketAdministrationApi } from '../../shared/apis/market-administration.ts';
import { Deferred, Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { afterEach, expect, it } from 'effect-rstest';
import { useState } from 'react';
import { EshopsPage } from '../../src/routes/[lang]/prodej/eshopy/page.tsx';
import { mountInRoute } from '../support/module-ui.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const instant = '2030-01-01T00:00:00.000Z';
const catalog = Schema.decodeUnknownSync(CurrentMarketCatalogResponseSchema)({
  associations: [],
  completenessEvidence: {
    observedAt: instant,
    ownerRevision: 'commerce.market-catalog.current:v1:generation:1',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: 'commerce.market-catalog.current:v1:test' },
  },
  markets: [],
  observedAt: instant,
});
const records = Schema.decodeUnknownSync(RecordsResponseSchema)({
  actorPrincipalRef: { principalId: '20000000-0000-4000-8000-000000000002', tenantId },
  canManageMarkets: true,
  canWrite: true,
  indicators: { lowStockCount: 0, openOrderValueMinor: 0, orderCount: 0, productCount: 0, stockValueMinor: 0 },
  markets: [],
  movements: [],
  orders: [],
  products: [],
  revision: 3,
});

const CatalogApi = CurrentMarketCatalogApi.prefix('/commerce-market-catalog-api');
const AdministrationApi = MarketAdministrationApi.prefix('/commerce-market-catalog-api');
const OwnerRecordsApi = RecordsApi.prefix('/merchandise-api');
const StorefrontsApi = StorefrontApplicationsApi.prefix('/storefront-registry-api');
const CompanySwitcher = () => {
  const [company, setCompany] = useState(1);
  return (
    <>
      <button onClick={() => setCompany(company + 1)} type="button">
        Switch company
      </button>
      <EshopsPage context={{ legalEntityId: `company-${company}`, principalId: 'user', tenantId: 'tenant' }} />
    </>
  );
};
const consent = () => document.querySelector<HTMLInputElement>('section input[type="checkbox"]');
const open = acted(() => buttons('Nový trh')[0]?.click());
const change = acted(() => buttons('Switch company')[0]?.click());
afterEach(unmountAll);

it.live('discards late currency choices and requires fresh consent after switching companies', () =>
  Effect.gen(function* switchCompanies() {
    const gate = yield* Deferred.make<boolean>();
    let requests = 0;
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
          group.handle('execute', () => Effect.succeed({ canCreateMarket: true })),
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
        HttpApiBuilder.group(OwnerRecordsApi, 'records', (group) =>
          group.handle('execute', () => Effect.succeed(records)),
        ),
      ),
      HttpRouter.add(
        'POST',
        '/shell-super-app-api/market-currency/eligible',
        Effect.gen(function* choices() {
          requests += 1;
          const currency = requests === 1 ? 'USD' : 'CZK';
          if (currency === 'USD') {
            yield* Deferred.await(gate);
          }
          return HttpServerResponse.jsonUnsafe({
            additions: [currency],
            currencies: [currency],
            defaultCurrency: currency,
            retained: [],
          });
        }),
      ),
    );
    yield* Effect.gen(function* exercise() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      yield* mountInRoute(<CompanySwitcher />, { url: '/cs/eshopy/test' });
      yield* waitUntil(() => buttons('Nový trh').length > 0);
      yield* networkIdle;
      yield* settle;
      yield* open;
      yield* waitUntil(() => requests === 1);
      yield* change;
      yield* waitUntil(() => buttons('Nový trh').length > 0);
      yield* settle;
      yield* open;
      yield* waitUntil(() => consent() !== null);
      yield* Deferred.succeed(gate, true);
      yield* networkIdle;
      yield* settle;
      expect(document.querySelector('option[value="USD"]')).toBeNull();
      expect(document.querySelector('option[value="CZK"]')).not.toBeNull();
      yield* acted(() => consent()?.click());
      expect(consent()?.checked).toBe(true);
      yield* change;
      expect(consent()).toBeNull();
      yield* waitUntil(() => buttons('Nový trh').length > 0);
      yield* networkIdle;
      yield* settle;
      yield* open;
      yield* waitUntil(() => requests === 3 && consent() !== null);
      expect(consent()?.checked).toBe(false);
    }).pipe(Effect.scoped);
  }),
);
