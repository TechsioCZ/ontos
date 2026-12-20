import { randomUUID } from 'node:crypto';
import { Clock, Effect, Schema } from 'effect';
import { ChangeStorefrontAddressPayloadSchema } from '../../verticals/storefront-registry/shared/actions/change-storefront-address.ts';
import type { Redacted } from 'effect';
import type { SeedClient, SeedWriteCheckpoint } from './seed-client.mts';
import { DemoSeedError } from './seed-client.mts';
import { requireReferenceAccess } from './reference-access.mts';
import type { ReferenceExplain } from './reference-access.mts';
import { provisionReferenceSite } from './reference-site.mts';
import { provisionReferenceProduct } from './reference-product.mts';
import { isReferenceSearchSite, provisionReferenceSearch, referenceSearchStep } from './reference-search.mts';

const tenantRoutes = new Set([
  '/inventory/actions/create-stock-location',
  '/inventory/actions/establish-catalog-to-stock-binding',
  '/inventory/actions/establish-stock-position',
  '/inventory/actions/record-opening-count',
  '/inventory/actions/register-stock-item',
  '/inventory/actions/select-inventory-backend',
  '/pricing/actions/set-supported-currencies',
  '/storefront-registry/actions/register-storefront-application',
]);
const tenantScoped = (audience: string, route: string) =>
  tenantRoutes.has(route) || (audience === 'catalog' && route !== '/reads/sku-lookup');

export const referenceCall =
  (company: SeedClient['call'], tenant: SeedClient['call']): SeedClient['call'] =>
  (audience, route, ...args) =>
    (tenantScoped(audience, route) ? tenant : company)(audience, route, ...args);

const encodeReferenceKey = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.Literal('reference'),
      Schema.String,
      Schema.String,
      Schema.String,
      Schema.String,
      Schema.String,
    ]),
  ),
);

export const referenceCheckpoint =
  (
    input: {
      homepageKey: string;
      legalEntityId: string;
      productKey: string;
      storefrontAppId: string;
      tenantId: string;
    },
    demoId: (tenantId: string, key: string) => string,
  ): SeedWriteCheckpoint =>
  (audience, path, payload) => {
    if (!path.endsWith('/change-storefront-address')) {
      const scope = tenantScoped(audience, path) ? 'tenant' : input.legalEntityId;
      return referenceSearchStep.pipe(
        Effect.flatMap((step) =>
          encodeReferenceKey([
            'reference',
            input.storefrontAppId,
            scope,
            audience,
            path,
            audience === 'commerce-search' && step.length > 0 ? `${step}:${payload}` : payload,
          ]),
        ),
        Effect.map((key) => demoId(input.tenantId, key)),
        Effect.mapError(() => new DemoSeedError({ reason: 'Invalid reference action key' })),
      );
    }
    return Effect.gen(function* addressKey() {
      const address = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ChangeStorefrontAddressPayloadSchema))(
        payload,
      ).pipe(Effect.mapError(() => new DemoSeedError({ reason: 'Invalid address payload' })));
      if (address.application.storefrontAppId === input.storefrontAppId) {
        if (address.target.kind === 'HOMEPAGE' && address.path === '/cs') {
          return input.homepageKey;
        }
        if (address.target.kind === 'PRODUCT' && address.path === '/cs/cs-product/reference') {
          return input.productKey;
        }
      }
      return yield* new DemoSeedError({ reason: 'Unexpected reference address' });
    });
  };

type SiteArgs = Parameters<typeof provisionReferenceSite>;
export const publishReference = (
  input: SiteArgs[0] & {
    customerConfigurationId: string;
    password: Redacted.Redacted;
    readerPrincipalId: string;
    shellUrl: string;
  },
  client: SiteArgs[1],
  applications: SiteArgs[2],
  catalog: SiteArgs[3],
  explain: ReferenceExplain,
  product = provisionReferenceProduct,
  search = provisionReferenceSearch,
) =>
  Effect.gen(function* publish() {
    const { legalEntityId, marketId, readerPrincipalId, shellUrl, storefrontAppId, tenantId } = input;
    const customerConfigurationId = yield* Schema.decodeUnknownEffect(Schema.String.check(Schema.isUUID()))(
      input.customerConfigurationId,
    ).pipe(Effect.mapError(() => new DemoSeedError({ reason: 'Invalid Demo customer configuration' })));
    yield* requireReferenceAccess(input, explain);
    const site = yield* provisionReferenceSite(input, client, applications, catalog);
    const app = site.registry.applications.find((row) => row.storefrontAppId === storefrontAppId);
    if (!app) {
      return yield* new DemoSeedError({ reason: 'Missing reference application' });
    }
    const scope = {
      legalEntityId,
      readerPrincipalId,
      runId: randomUUID(),
      shellUrl,
      storefrontAppId,
      storefrontApplicationId: app.storefrontApplicationRef.resourceId,
      tenantId,
    };
    if (!isReferenceSearchSite(scope, site, yield* Clock.currentTimeMillis)) {
      return yield* new DemoSeedError({ reason: 'Invalid reference publication scope' });
    }
    const productScope = { customerConfigurationId, legalEntityId, marketId, shellUrl, storefrontAppId, tenantId };
    const expectation = yield* product(productScope, client, site);
    yield* search({ ...scope, password: input.password }, site, client);
    return { ...site, expectation };
  });
