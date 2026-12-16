import type { Schema } from 'effect';
import { ConfigProvider, Duration, Effect, Layer, Logger, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { storefrontAddressLookupLayer } from '../../api/index.ts';
import { STOREFRONT_LINK_LOOKUP_NOT_CONFIGURED } from '../../src/integrations/storefront-addresses/link-lookup-diagnostic.ts';
import { linkTargetOfProduct } from '../../src/integrations/storefront-addresses/link-mapping.ts';
import {
  StorefrontAddressesLookupService,
  StorefrontLinkCorrelation,
  StorefrontLinkComposition,
} from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';

import { json, registryNetwork } from '../support/fake-network.ts';
import type { SeenRequest } from '../support/fake-network.ts';

const tenantId = '0198c000-0000-7000-8000-000000000001';
const otherTenantId = '0198c000-0000-7000-8000-000000000002';
const shopUuid = '0198c000-0000-7000-8000-000000000003';
const productId = '0198c000-0000-7000-8000-000000000010';
const principalId = '0198c000-0000-7000-8000-0000000000b1';
const shell = 'http://localhost:3020/shell-super-app-api';
const canonical = 'https://shop.example.test/cs/produkt-10';

const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const product = Option.getOrThrow(linkTargetOfProduct(tenantId, productRef));

const revision = 'a'.repeat(64);
const isToken = (seen: SeenRequest) => seen.url.href === `${shell}/auth/api-key/gateway-context`;
const isBatch = (seen: SeenRequest) => seen.url.pathname === '/storefront-registry-api/reads/storefront-addresses';
const network = (storefrontAppId = 'reference-shop', storefrontApplicationId = shopUuid) =>
  registryNetwork([
    [
      isToken,
      json(200, {
        apiBaseUrl: '/storefront-registry-api',
        compositionRevision: revision,
        expiresAt: 2_000_000_000,
        token: 'one-use-token',
      }),
    ],
    [
      isBatch,
      json(200, {
        _tag: 'LINKS',
        application: { storefrontAppId, storefrontApplicationId, tenantId },
        language: 'cs-CZ',
        links: [{ productId, url: canonical }],
        profileRevision: 2,
        revision: 1,
      }),
    ],
  ]);

const key = (over: Record<string, Schema.Json> = {}) => ({
  apiKey: 'shh-secret',
  principalId,
  tenantId,
  ...over,
});

const configured = (credentials: Option.Option<Schema.Json>, shellUrl = Option.some(shell)) => {
  const variables: Record<string, string> = {};
  if (Option.isSome(credentials)) {
    variables['ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS'] = JSON.stringify(credentials.value);
  }
  if (Option.isSome(shellUrl)) {
    variables['ONTOS_SHELL_GATEWAY_BASE_URL'] = shellUrl.value;
  }
  return ConfigProvider.layer(ConfigProvider.fromUnknown(variables));
};
const listing = (...keys: Schema.Json[]) => configured(Option.some(keys));

/**
 * What the runtime's middleware sees, used while the layer lives as it does in the running service: the installed
 * lookup, if this deployment can be given one.
 */
const withInstalled = <A>(
  wire: ReturnType<typeof registryNetwork>,
  config: ReturnType<typeof configured>,
  entries: string[],
  use: (installed: Option.Option<typeof StorefrontAddressesLookupService.Service>) => Effect.Effect<A>,
) =>
  Effect.serviceOption(StorefrontAddressesLookupService).pipe(
    Effect.flatMap(use),
    Effect.provide(storefrontAddressLookupLayer.pipe(Layer.provideMerge(wire.layer), Layer.provide(config))),
    Effect.provideService(
      Logger.CurrentLoggers,
      new Set([Logger.make((options) => entries.push(JSON.stringify(Logger.formatStructured.log(options))))]),
    ),
  );

const linkFrom = (
  service: typeof StorefrontAddressesLookupService.Service,
  tenant = tenantId,
  storefrontAppId = 'reference-shop',
  storefrontApplicationId = shopUuid,
) =>
  service
    .confirm({
      deadline: Duration.seconds(1),
      language: 'cs-CZ',
      storefrontAppId,
      storefrontApplicationId,
      targets: [product],
      tenantId: tenant,
    })
    .pipe(
      Effect.updateService(StorefrontLinkCorrelation, () => Option.some(productId)),
      Effect.updateService(StorefrontLinkComposition, () => Option.some(revision)),
      Effect.map((links) => links.get(product.reference)),
    );

it.effect('installs a lookup that identifies itself to the Shell and asks the scoped Registry Read', () =>
  Effect.gen(function* installation() {
    const wire = network();
    const link = yield* withInstalled(wire, listing(key()), [], (installed) => linkFrom(Option.getOrThrow(installed)));
    expect(link).toStrictEqual({ state: 'available', url: canonical });
    expect(wire.seen[0]?.headers['x-api-key']).toBe('shh-secret');
    expect(wire.seen[1]?.headers['authorization']).toBe('Bearer one-use-token');
    expect(wire.seen[1]?.headers['x-api-key']).toBeUndefined();
    expect(wire.seen[1]?.body).toContain('"LINKS"');
    expect(wire.seen.map((seen) => seen.url.origin)).toStrictEqual(['http://localhost:3020', 'http://localhost:3020']);
  }),
);

it.effect('installs nothing, and says so once, when the deployment gives no usable key or Shell address', () =>
  Effect.gen(function* notConfigured() {
    for (const config of [
      configured(Option.none()),
      listing(),
      configured(Option.some('not a list')),
      listing(key({ principalId: 'not-a-uuid' })),
      // two keys of one Tenant are no key of it
      listing(key(), key({ apiKey: 'another' })),
      configured(Option.some([key()]), Option.none()),
      configured(Option.some([key()]), Option.some('not an address')),
    ]) {
      const entries: string[] = [];
      expect(yield* withInstalled(network(), config, entries, Effect.succeed)).toStrictEqual(Option.none());
      expect(entries.filter((entry) => entry.includes(STOREFRONT_LINK_LOOKUP_NOT_CONFIGURED))).toHaveLength(1);
      expect(entries.join('')).not.toContain('shh-secret');
    }
  }),
);

it.effect('keeps the other Tenants when one entry of the list is unusable', () =>
  Effect.gen(function* oneBadEntry() {
    const wire = network();
    const links = yield* withInstalled(
      wire,
      listing(key({ principalId: 'nope', tenantId: otherTenantId }), key()),
      [],
      (installed) => {
        const service = Option.getOrThrow(installed);
        return Effect.all(
          {
            invalid: linkFrom(service, tenantId, 'another-shop', 'bad-uuid'),
            listed: linkFrom(service),
            otherTenant: linkFrom(service, otherTenantId),
          },
          { concurrency: 1 },
        );
      },
    );
    expect(links.listed).toStrictEqual({ state: 'available', url: canonical });
    expect(links.otherTenant).toStrictEqual({ reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' });
    expect(links.invalid).toMatchObject({ state: 'unavailable' });
    expect(wire.seen).toHaveLength(2);
  }),
);

it.effect('confirms a newly registered application with the same Tenant credential and rejects foreign replies', () =>
  Effect.gen(function* newRegistration() {
    const otherUuid = '0198c000-0000-7000-8000-000000000004';
    const wire = network('new-shop', otherUuid);
    const links = yield* withInstalled(wire, listing(key()), [], (installed) => {
      const service = Option.getOrThrow(installed);
      return Effect.all(
        [linkFrom(service, tenantId, 'new-shop', otherUuid), linkFrom(service, tenantId, 'new-shop', shopUuid)],
        { concurrency: 1 },
      );
    });
    expect(links).toEqual([
      { state: 'available', url: canonical },
      { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
    ]);
    expect(wire.seen[1]?.body).toContain(otherUuid);
    expect(wire.seen[3]?.body).toContain(shopUuid);
  }),
);
