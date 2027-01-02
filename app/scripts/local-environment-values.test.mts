import { readFileSync } from 'node:fs';

import { Config, ConfigProvider, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

import {
  localDatabaseIdentityValues,
  localPublicClientValues,
  localSpiceDbValues,
  localStorefrontValues,
} from './local-environment-values.mts';
import { loadStorefrontClientTokenLimits } from '../apps/shell-super-app/api/auth/storefront-client/limits.ts';
import { channelRouteOwnerAttempts, ChannelRouteLimitsSchema } from '@app/commerce-storefront-api-contracts/deployment';
import { FEED_RUN_BODY_BYTES } from '@app/merchandise-storefront-contracts/feed-settings';

const spiceDbGrpcPort = '50052';
const spiceDbHttpPort = '8444';
const spiceDbEndpoint = `localhost:${spiceDbGrpcPort}`;
const certificate = '-----BEGIN CERTIFICATE-----\r\nMIIB\r\nAAAA\r\n-----END CERTIFICATE-----\n';

it('preserves canonical SpiceDB values and pins the current local certificate', () => {
  const values = localSpiceDbValues(
    [
      `SPICEDB_ENDPOINT=${spiceDbEndpoint}`,
      `SPICEDB_GRPC_PORT=${spiceDbGrpcPort}`,
      `SPICEDB_HTTP_PORT=${spiceDbHttpPort}`,
      'SPICEDB_CA_CERT="stale"',
      'SPICEDB_PRESHARED_KEY=existing-key',
    ],
    {},
    certificate,
  );

  expect(values).toEqual({
    SPICEDB_CA_CERT: String.raw`"-----BEGIN CERTIFICATE-----\nMIIB\nAAAA\n-----END CERTIFICATE-----"`,
    SPICEDB_ENDPOINT: spiceDbEndpoint,
    SPICEDB_GRPC_PORT: spiceDbGrpcPort,
    SPICEDB_HTTP_PORT: spiceDbHttpPort,
    SPICEDB_PRESHARED_KEY: 'existing-key',
  });
});

it('applies explicit local port overrides as one consistent endpoint', () => {
  const values = localSpiceDbValues(
    ['SPICEDB_ENDPOINT=localhost:50051', 'SPICEDB_GRPC_PORT=50051'],
    { grpcPort: spiceDbGrpcPort, httpPort: spiceDbHttpPort },
    certificate,
  );

  expect(values.SPICEDB_ENDPOINT).toBe(spiceDbEndpoint);
  expect(values.SPICEDB_GRPC_PORT).toBe(spiceDbGrpcPort);
  expect(values.SPICEDB_HTTP_PORT).toBe(spiceDbHttpPort);
});

it('derives local public-client URLs from configured Shell identity/port and owner API URLs', () => {
  expect(
    localPublicClientValues([], {
      commerceCustomerContextApiBaseUrl: 'http://localhost:4198/commerce-customer-context-api',
      partyRegistryApiBaseUrl: 'http://localhost:4199/party-api',
      priceGroupCatalogApiBaseUrl: 'http://localhost:4200/price-group-catalog-api',
      shellId: 'staff-shell',
      shellPort: 3099,
    }),
  ).toEqual({
    // The Storefront API edge reads customer sessions at this base.
    ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: 'http://localhost:4198/commerce-customer-context-api',
    ONTOS_PARTY_REGISTRY_API_BASE_URL: 'http://localhost:4199/party-api',
    ONTOS_PRICE_GROUP_CATALOG_BASE_URL: 'http://localhost:4200/price-group-catalog-api',
    ONTOS_SHELL_GATEWAY_BASE_URL: 'http://localhost:3099/staff-shell-api',
  });
});

it('preserves explicitly configured public-client URLs', () => {
  expect(
    localPublicClientValues(
      [
        'ONTOS_SHELL_GATEWAY_BASE_URL=https://gateway.example.test/shell-super-app-api',
        'ONTOS_PARTY_REGISTRY_API_BASE_URL=https://party.example.test/party-registry-api',
        'ONTOS_PRICE_GROUP_CATALOG_BASE_URL=https://pricing.example.test/price-group-catalog-api',
      ],
      {
        commerceCustomerContextApiBaseUrl: 'http://localhost:4101/commerce-customer-context-api',
        partyRegistryApiBaseUrl: 'http://localhost:4102/party-registry-api',
        priceGroupCatalogApiBaseUrl: 'http://localhost:4108/price-group-catalog-api',
        shellId: 'shell-super-app',
        shellPort: 3020,
      },
    ),
  ).toEqual({
    ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: 'http://localhost:4101/commerce-customer-context-api',
    ONTOS_PARTY_REGISTRY_API_BASE_URL: 'https://party.example.test/party-registry-api',
    ONTOS_PRICE_GROUP_CATALOG_BASE_URL: 'https://pricing.example.test/price-group-catalog-api',
    ONTOS_SHELL_GATEWAY_BASE_URL: 'https://gateway.example.test/shell-super-app-api',
  });
});

it.effect('writes SPICEDB_CA_CERT so the dotenv loader reads back the PEM line by line', () =>
  Effect.gen(function* readsBackThePem() {
    const { SPICEDB_CA_CERT } = localSpiceDbValues([], {}, certificate);
    const provider = ConfigProvider.fromDotEnvContents(`SPICEDB_CA_CERT=${SPICEDB_CA_CERT}\n`);
    expect(yield* Config.String('SPICEDB_CA_CERT').parse(provider)).toBe(
      '-----BEGIN CERTIFICATE-----\nMIIB\nAAAA\n-----END CERTIFICATE-----',
    );
  }),
);

it.effect('derives each missing dedicated identity URL from a loopback runtime URL without overwriting', () =>
  Effect.gen(function* derivesLocalIdentityUrls() {
    const existingParty = 'PARTY_REGISTRY_DATABASE_URL=postgresql://custom:custom@localhost:6543/other';

    expect(
      yield* localDatabaseIdentityValues([
        'DATABASE_URL=postgresql://ontos_runtime:ontos_runtime@127.0.0.1:5544/ontos_l6',
        existingParty,
      ]),
    ).toStrictEqual({
      ASSORTMENT_DATABASE_URL: 'postgresql://assortment_runtime:assortment_runtime@127.0.0.1:5544/ontos_l6',
      ASSORTMENT_WORKER_DATABASE_URL: 'postgresql://assortment_worker:assortment_worker@127.0.0.1:5544/ontos_l6',
      PARTY_REGISTRY_WORKER_DATABASE_URL:
        'postgresql://party_registry_worker:party_registry_worker@127.0.0.1:5544/ontos_l6',
      SHELL_GATEWAY_ISSUER_DATABASE_URL:
        'postgresql://shell_gateway_issuer:shell_gateway_issuer@127.0.0.1:5544/ontos_l6',
    });
    expect(
      yield* localDatabaseIdentityValues([
        'DATABASE_URL=postgresql://ontos_runtime:ontos_runtime@localhost:5433/ontos',
      ]),
    ).toStrictEqual({
      ASSORTMENT_DATABASE_URL: 'postgresql://assortment_runtime:assortment_runtime@localhost:5433/ontos',
      ASSORTMENT_WORKER_DATABASE_URL: 'postgresql://assortment_worker:assortment_worker@localhost:5433/ontos',
      PARTY_REGISTRY_DATABASE_URL: 'postgresql://party_registry_runtime:party_registry_runtime@localhost:5433/ontos',
      PARTY_REGISTRY_WORKER_DATABASE_URL:
        'postgresql://party_registry_worker:party_registry_worker@localhost:5433/ontos',
      SHELL_GATEWAY_ISSUER_DATABASE_URL: 'postgresql://shell_gateway_issuer:shell_gateway_issuer@localhost:5433/ontos',
    });
  }),
);

for (const assignment of [
  'DATABASE_URL="postgresql://ontos_runtime:ontos_runtime@localhost:5544/ontos_fixture"',
  "DATABASE_URL='postgresql://ontos_runtime:ontos_runtime@localhost:5544/ontos_fixture'",
  'DATABASE_URL=postgresql://ontos_runtime:ontos_runtime@localhost:5544/ontos_fixture # local database',
  'export DATABASE_URL = "postgresql://ontos_runtime:ontos_runtime@localhost:5544/ontos_fixture" # local database',
]) {
  it.effect(`decodes dotenv syntax before deriving identity URLs: ${assignment}`, () =>
    Effect.gen(function* parsesDotenvDatabaseUrl() {
      expect(yield* localDatabaseIdentityValues([assignment])).toStrictEqual({
        ASSORTMENT_DATABASE_URL: 'postgresql://assortment_runtime:assortment_runtime@localhost:5544/ontos_fixture',
        ASSORTMENT_WORKER_DATABASE_URL: 'postgresql://assortment_worker:assortment_worker@localhost:5544/ontos_fixture',
        PARTY_REGISTRY_DATABASE_URL:
          'postgresql://party_registry_runtime:party_registry_runtime@localhost:5544/ontos_fixture',
        PARTY_REGISTRY_WORKER_DATABASE_URL:
          'postgresql://party_registry_worker:party_registry_worker@localhost:5544/ontos_fixture',
        SHELL_GATEWAY_ISSUER_DATABASE_URL:
          'postgresql://shell_gateway_issuer:shell_gateway_issuer@localhost:5544/ontos_fixture',
      });
    }),
  );
}

it.effect('preserves explicit dotenv identity assignments, including empty values', () =>
  Effect.gen(function* preservesExplicitDotenvIdentityUrls() {
    expect(
      yield* localDatabaseIdentityValues([
        'DATABASE_URL="postgresql://ontos_runtime:ontos_runtime@localhost:5544/ontos_fixture"',
        'ASSORTMENT_DATABASE_URL= # intentionally empty',
        'ASSORTMENT_WORKER_DATABASE_URL= # intentionally empty',
        ' export PARTY_REGISTRY_DATABASE_URL = "postgresql://custom:custom@localhost:6543/other" # custom',
        "PARTY_REGISTRY_WORKER_DATABASE_URL=''",
        'SHELL_GATEWAY_ISSUER_DATABASE_URL= # intentionally empty',
      ]),
    ).toStrictEqual({});
  }),
);

it.effect('derives no identity URL from a remote, malformed or missing runtime URL', () =>
  Effect.gen(function* rejectsNonLocalDatabaseUrls() {
    expect(
      yield* localDatabaseIdentityValues(['DATABASE_URL=postgresql://ontos_runtime:secret@db.example.com:5432/ontos']),
    ).toStrictEqual({});
    expect(yield* localDatabaseIdentityValues(['DATABASE_URL=not a url'])).toStrictEqual({});
    expect(yield* localDatabaseIdentityValues([])).toStrictEqual({});
  }),
);

const decodeRouteLimits = Schema.decodeUnknownSync(Schema.fromJsonString(ChannelRouteLimitsSchema));
/** A priced answer that needs longer is too slow: fix its cause, never this number. */
const checkRouteBudgets = (limits: typeof ChannelRouteLimitsSchema.Type) => {
  for (const key of [
    'search.list',
    'retail-product-price.read',
    'storefront-catalog-reads.product-facts',
    'storefront-catalog-reads.product-groups',
    'storefront-catalog-reads.prices',
    'storefront-catalog-reads.stock',
  ] as const) {
    expect(limits[key].deadlineMillis, key).toBeLessThanOrEqual(10_000);
  }
  expect(limits['storefront-orders.record-feed-run'].maxBodyBytes).toBe(FEED_RUN_BODY_BYTES);
  expect(limits['search.list'].maxOwnerAttempts).toBeGreaterThanOrEqual(channelRouteOwnerAttempts('search.list'));
};

it.effect('writes storefront defaults the Shell reads back from dotenv, and keeps configured values', () =>
  Effect.gen(function* storefrontDefaults() {
    const values = localStorefrontValues([]);
    const provider = ConfigProvider.fromDotEnvContents(
      Object.entries(values)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n'),
    );
    // The enrolled clients are Storefront Registry records: no local value names one.
    expect(Object.keys(values)).not.toContain('ONTOS_STOREFRONT_CLIENT_BINDINGS');
    const limits = yield* loadStorefrontClientTokenLimits.pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, provider),
    );
    expect(limits.forwardedForHops).toBe(1);
    // The edge reads one entry per declared route and has no unlimited default.
    const routeLimits = yield* Config.schema(
      Schema.fromJsonString(ChannelRouteLimitsSchema),
      'ONTOS_STOREFRONT_ROUTE_LIMITS',
    ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider));
    checkRouteBudgets(routeLimits);
    expect(routeLimits['context.read'].maxOwnerAttempts).toBe(2);
    for (const key of ['products.detail', 'contents.read', 'contents.list'] as const) {
      expect(routeLimits[key].maxOwnerAttempts).toBe(51);
    }
    // The Product list repeats its Catalog and Assortment calls, and its summary batches, within a fixed scan budget.
    expect(routeLimits['products.list'].maxOwnerAttempts).toBe(50);
    // The Product cursor key is 32 random bytes, never a shared constant.
    const cursorKey = yield* Config.String('ONTOS_STOREFRONT_CURSOR_KEY').pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, provider),
    );
    expect(Buffer.from(cursorKey, 'base64')).toHaveLength(32);
    expect(localStorefrontValues([])['ONTOS_STOREFRONT_CURSOR_KEY']).not.toBe(cursorKey);
    expect(
      localStorefrontValues([
        'ONTOS_GUEST_SESSION_LIFETIME=kept',
        'ONTOS_PURCHASING_CONTEXT_KEY=kept',
        'ONTOS_STOREFRONT_CURSOR_KEY=kept',
        'ONTOS_STOREFRONT_ROUTE_LIMITS={}',
        'ONTOS_STOREFRONT_TOKEN_LIMITS={}',
      ]),
    ).toEqual({});
  }),
);

it('keeps the route limits of the environment template complete, because a missing key stops every route', () => {
  const line = readFileSync(new URL('../.env.example', import.meta.url), 'utf-8')
    .split('\n')
    .find((candidate) => candidate.startsWith('ONTOS_STOREFRONT_ROUTE_LIMITS='));
  expect(line).toBeDefined();
  const value = line?.slice('ONTOS_STOREFRONT_ROUTE_LIMITS='.length) ?? '';
  checkRouteBudgets(decodeRouteLimits(value));
});

it('keeps the deployed Zerops app route limits sufficient for every storefront route', () => {
  const deployment = Schema.Struct({
    zerops: Schema.Array(
      Schema.Struct({
        run: Schema.Struct({ envVariables: Schema.Record(Schema.String, Schema.Unknown) }),
        setup: Schema.String,
      }),
    ),
  });
  const contents = readFileSync(new URL('../zerops.yaml', import.meta.url), 'utf-8');
  const { zerops } = Schema.decodeUnknownSync(deployment)(parse(contents));
  const app = zerops.find(({ setup }) => setup === 'app');
  const value = app?.run.envVariables['ONTOS_STOREFRONT_ROUTE_LIMITS'];
  checkRouteBudgets(decodeRouteLimits(value));
});
