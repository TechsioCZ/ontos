import { decodeTargetReference } from '@app/storefront-url-contracts/consumer';
import type { Schema } from 'effect';
import { Context, ConfigProvider, Duration, Effect, Layer, Logger, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { storefrontAddressLookupLayer } from '../../api/index.ts';
import { STOREFRONT_LINK_LOOKUP_NOT_CONFIGURED } from '../../src/integrations/storefront-addresses/link-lookup-diagnostic.ts';
import { linkTargetOfCategory, linkTargetOfProduct } from '../../src/integrations/storefront-addresses/link-mapping.ts';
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

const categoryId = '0198c000-0000-7000-8000-000000000011';
const category = Option.getOrThrow(
  linkTargetOfCategory(tenantId, {
    ...productRef,
    resourceId: categoryId,
    resourceType: 'commerce.catalog.product-category',
  }),
);
const application = { storefrontAppId: 'reference-shop', storefrontApplicationId: shopUuid, tenantId };
const revision = 'a'.repeat(64);
const isToken = (seen: SeenRequest) => seen.url.href === `${shell}/auth/api-key/gateway-context`;
const isBatch = (seen: SeenRequest) => seen.url.pathname === '/storefront-registry-api/reads/storefront-addresses';
const gatewayContext = (token: string) =>
  json(200, {
    apiBaseUrl: '/storefront-registry-api',
    compositionRevision: revision,
    expiresAt: 2_000_000_000,
    token,
  });
const network = (storefrontAppId = 'reference-shop', storefrontApplicationId = shopUuid) =>
  registryNetwork([
    [isToken, gatewayContext('one-use-token')],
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
  return ConfigProvider.fromUnknown(variables);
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
  Layer.build(storefrontAddressLookupLayer).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, config),
    Effect.flatMap((services) => use(Context.getOption(services, StorefrontAddressesLookupService))),
    wire.transport,
    Effect.scoped,
    Effect.provideService(
      Logger.CurrentLoggers,
      new Set([Logger.make((options) => entries.push(JSON.stringify(Logger.formatStructured.log(options))))]),
    ),
  );

const confirm = (
  targets: readonly (typeof product)[],
  service: typeof StorefrontAddressesLookupService.Service,
  tenant = tenantId,
  storefrontAppId = 'reference-shop',
  storefrontApplicationId = shopUuid,
  market?: { marketId: string; sellingLegalEntityId: string },
) =>
  service
    .confirm({
      deadline: Duration.seconds(1),
      language: 'cs-CZ',
      market,
      storefrontAppId,
      storefrontApplicationId,
      targets,
      tenantId: tenant,
    })
    .pipe(
      Effect.updateService(StorefrontLinkCorrelation, () => Option.some(productId)),
      Effect.updateService(StorefrontLinkComposition, () => Option.some(revision)),
    );

const linkFrom = (
  service: typeof StorefrontAddressesLookupService.Service,
  tenant = tenantId,
  storefrontAppId = 'reference-shop',
  storefrontApplicationId = shopUuid,
) =>
  confirm([product], service, tenant, storefrontAppId, storefrontApplicationId).pipe(
    Effect.map((links) => links.get(product.reference)),
  );

const categoryAnswer = (url: string, version: number) =>
  json(200, {
    _tag: 'CATEGORY_LINKS',
    application,
    language: 'cs-CZ',
    links: [{ categoryId, url }],
    profileRevision: 2,
    revision: version,
  });

it.effect('reauthenticates each Category read and drops the canonical URL when Registry withdraws capability', () =>
  Effect.gen(function* categoryChanges() {
    const original = 'https://shop.example.test/cs/kava';
    const renamed = 'https://shop.example.test/cs/zrnkova-kava';
    const replies = [categoryAnswer(original, 1), categoryAnswer(renamed, 2), json(200, { _tag: 'UNAVAILABLE' })];
    const wire = registryNetwork([
      [isToken, (_, attempt) => gatewayContext(`assertion-${attempt}`)],
      [isBatch, () => replies.shift() ?? json(500, {})],
    ]);
    const links = yield* withInstalled(wire, listing(key()), [], (installed) => {
      const service = Option.getOrThrow(installed);
      return Effect.forEach(
        [1, 2, 3],
        () => confirm([category], service).pipe(Effect.map((result) => result.get(category.reference))),
        { concurrency: 1 },
      );
    });
    expect(links).toStrictEqual([
      { state: 'available', url: original },
      { state: 'available', url: renamed },
      { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
    ]);
    expect(wire.seen).toHaveLength(6);
    for (const [index, request] of wire.seen.entries()) {
      if (index % 2 === 0) {
        expect(isToken(request)).toBe(true);
        expect(request.headers['x-api-key']).toBe('shh-secret');
        expect(JSON.parse(request.body)).toStrictEqual({
          audience: 'storefront-registry',
          compositionRevision: revision,
        });
      } else {
        expect(isBatch(request)).toBe(true);
        expect(request.headers['authorization']).toBe(`Bearer assertion-${index}`);
        expect(request.headers['x-api-key']).toBeUndefined();
        expect(JSON.parse(request.body)).toStrictEqual({
          application,
          query: { _tag: 'LINKS', categoryIds: [categoryId], language: 'cs-CZ' },
        });
      }
    }
  }),
);

it.effect('reads Content through the governed client without losing Product links on a Content outage', () =>
  Effect.gen(function* contentIsolation() {
    const use = { contentId: productId, useKey: 'about-us' };
    const reference = `content:${productId}/${use.useKey}/tenant`;
    const content = { reference, target: Option.getOrThrow(decodeTargetReference(reference)) };
    const url = 'https://shop.example.test/cs/o-nas';
    const metadata = { application, language: 'cs-CZ', profileRevision: 2, revision: 1 };
    const reply = { ...metadata, _tag: 'CONTENT_LINKS', links: [{ ...use, url }] };
    const replies = [
      json(200, reply),
      json(503, {}),
      json(200, { ...reply, links: [{ ...use, subject: { id: productId, kind: 'PRODUCT' }, url }] }),
    ];
    const wire = registryNetwork([
      [isToken, (_, attempt) => gatewayContext(`assertion-${attempt}`)],
      [(request) => isBatch(request) && request.body.includes('"contentUses"'), () => replies.shift() ?? json(500, {})],
      [
        (request) => isBatch(request) && request.body.includes('"productIds"'),
        json(200, { ...metadata, _tag: 'LINKS', links: [{ productId, url: canonical }] }),
      ],
    ]);
    const [first, second, malformed] = yield* withInstalled(wire, listing(key()), [], (installed) => {
      const service = Option.getOrThrow(installed);
      return Effect.all(
        [confirm([content], service), confirm([product, content], service), confirm([content], service)],
        { concurrency: 1 },
      );
    });
    expect(first.get(reference)).toStrictEqual({ state: 'available', url });
    expect(second.get(reference)).toStrictEqual({ reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' });
    expect(second.get(product.reference)).toStrictEqual({ state: 'available', url: canonical });
    expect(malformed.get(reference)).toStrictEqual({ reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' });
    expect(wire.seen.filter(isToken)).toHaveLength(4);
    expect(
      wire.seen
        .filter(isBatch)
        .filter(({ body }) => body.includes('"contentUses"'))
        .map(({ body }) => JSON.parse(body)),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        application,
        query: { _tag: 'LINKS', contentUses: [use], language: 'cs-CZ' },
      })),
    );
  }),
);

it.effect('keeps the Product canonical URL when the Category batch fails over HTTP', () =>
  Effect.gen(function* mixedBatches() {
    const wire = registryNetwork([
      [isToken, (_, attempt) => gatewayContext(`assertion-${attempt}`)],
      [(request) => isBatch(request) && request.body.includes('"categoryIds"'), json(503, {})],
      [
        (request) => isBatch(request) && request.body.includes('"productIds"'),
        json(200, {
          _tag: 'LINKS',
          application,
          language: 'cs-CZ',
          links: [{ productId, url: canonical }],
          profileRevision: 2,
          revision: 1,
        }),
      ],
    ]);
    const links = yield* withInstalled(wire, listing(key()), [], (installed) =>
      confirm([product, category], Option.getOrThrow(installed)),
    );
    expect(links.get(product.reference)).toStrictEqual({ state: 'available', url: canonical });
    expect(links.get(category.reference)).toStrictEqual({ reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' });
    expect(wire.seen.filter(isToken)).toHaveLength(2);
    expect(wire.seen.filter(isBatch).map(({ body }) => JSON.parse(body))).toEqual(
      expect.arrayContaining([
        { application, query: { _tag: 'LINKS', language: 'cs-CZ', productIds: [productId] } },
        { application, query: { _tag: 'LINKS', categoryIds: [categoryId], language: 'cs-CZ' } },
      ]),
    );
  }),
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

it.effect('sends exact storefront scope through governed LINKS and never reuses a withdrawn address', () =>
  Effect.gen(function* exactStorefront() {
    const publicationScope = { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: application.storefrontAppId };
    const use = { contentId: productId, publicationScope, useKey: 'guide' };
    const reference = `content:${productId}/guide/storefront:B2C:${application.storefrontAppId}`;
    const page = { reference, target: Option.getOrThrow(decodeTargetReference(reference)) };
    const market = { marketId: 'cz', sellingLegalEntityId: categoryId };
    const url = 'https://shop.example.test/cs/guide';
    const moved = 'https://shop.example.test/cs/new-guide';
    const answer = { _tag: 'CONTENT_LINKS', application, language: 'cs-CZ', profileRevision: 2, revision: 1 };
    const replies = [
      json(200, { ...answer, links: [{ ...use, url }] }),
      json(200, { ...answer, links: [] }),
      json(403, {}),
      json(200, { ...answer, links: [{ ...use, url: moved }], revision: 2 }),
    ];
    const wire = registryNetwork([
      [isToken, (_, attempt) => gatewayContext(`assertion-${attempt}`)],
      [isBatch, () => replies.shift() ?? json(500, {})],
    ]);
    const [live, gone, refused, restored] = yield* withInstalled(wire, listing(key()), [], (installed) => {
      const read = confirm(
        [page],
        Option.getOrThrow(installed),
        tenantId,
        application.storefrontAppId,
        shopUuid,
        market,
      );
      return Effect.all([read, read, read, read], { concurrency: 1 });
    });
    expect(live.get(reference)).toStrictEqual({ state: 'available', url });
    expect(gone.get(reference)).toStrictEqual({ reason: 'NO_ROUTE', state: 'unavailable' });
    expect(refused.get(reference)).toStrictEqual({ reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' });
    expect(restored.get(reference)).toStrictEqual({ state: 'available', url: moved });
    expect(wire.seen.filter(isToken).map(({ headers }) => headers['x-api-key'])).toEqual(
      Array.from({ length: 4 }, () => key().apiKey),
    );
    expect(wire.seen.filter(isBatch).map(({ headers }) => headers['authorization'])).toEqual(
      [1, 3, 5, 7].map((attempt) => `Bearer assertion-${attempt}`),
    );
    expect(wire.seen.filter(isBatch).map(({ body }) => JSON.parse(body))).toEqual(
      Array.from({ length: 4 }, () => ({
        application,
        query: { _tag: 'LINKS', language: 'cs-CZ', scopedContentUses: [use], sellingLegalEntityId: categoryId },
      })),
    );
  }),
);
