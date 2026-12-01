import {
  StorefrontClientTokenApiGroup,
  StorefrontClientTokenRequestSchema,
  StorefrontClientTokenResponseSchema,
} from '@app/shared-contracts/storefront-client-token';
import { Effect, Schema } from 'effect';
import { HttpApi } from 'effect/http-api';
import { describe, expect, it } from 'effect-rstest';

import published from '../../examples/storefront-v1.json' with { type: 'json' };
import { ContextChannelApi } from '../../src/context.ts';
import { CounterpartyAccessChangeChannelApi } from '../../src/counterparty-access-change.ts';
import { CounterpartyAccessChannelApi } from '../../src/counterparty-access.ts';
import { CounterpartyAddressBookChannelApi } from '../../src/counterparty-address-book.ts';
import { CounterpartyChangeResolutionChannelApi } from '../../src/counterparty-change-resolution.ts';
import { CounterpartyPaymentTermsChannelApi } from '../../src/counterparty-payment-terms.ts';
import { CounterpartyProfileChannelApi } from '../../src/counterparty-profile.ts';
import {
  StorefrontActionRequestHeadersSchema,
  StorefrontProblemSchema,
  StorefrontReadRequestHeadersSchema,
  storefrontProblemCatalogue,
} from '../../src/index.ts';
import { MeChannelApi } from '../../src/me.ts';
import { ProductsChannelApi } from '../../src/products.ts';
import { RetailAddressBookChannelApi } from '../../src/retail-address-book.ts';
import { RetailChangeResolutionChannelApi } from '../../src/retail-change-resolution.ts';
import { RetailConsentChannelApi } from '../../src/retail-consent.ts';
import { RetailConsentsChannelApi } from '../../src/retail-consents.ts';
import { RetailPaymentTermsChannelApi } from '../../src/retail-payment-terms.ts';
import { RetailProductPriceChannelApi } from '../../src/retail-product-price.ts';
import { RetailProfileChannelApi } from '../../src/retail-profile.ts';
import { storefrontRouteInventory } from '../../src/route-inventory.ts';

/*
 * The published examples (#1413, AC-09; #1427) are checked against the same schemas and inventory the edge is built
 * from, so an example cannot describe a request, an answer or a refusal the contract no longer has.
 */

const api = HttpApi.make('StorefrontExamples')
  .addHttpApi(ContextChannelApi)
  .addHttpApi(CounterpartyAccessChangeChannelApi)
  .addHttpApi(CounterpartyAccessChannelApi)
  .addHttpApi(CounterpartyAddressBookChannelApi)
  .addHttpApi(CounterpartyChangeResolutionChannelApi)
  .addHttpApi(CounterpartyPaymentTermsChannelApi)
  .addHttpApi(CounterpartyProfileChannelApi)
  .addHttpApi(MeChannelApi)
  .addHttpApi(ProductsChannelApi)
  .addHttpApi(RetailAddressBookChannelApi)
  .addHttpApi(RetailChangeResolutionChannelApi)
  .addHttpApi(RetailConsentChannelApi)
  .addHttpApi(RetailConsentsChannelApi)
  .addHttpApi(RetailPaymentTermsChannelApi)
  .addHttpApi(RetailProductPriceChannelApi)
  .addHttpApi(RetailProfileChannelApi);

const mounted = Object.values(api.groups).flatMap((group) =>
  Object.values(group.endpoints).map((endpoint) => ({
    endpoint,
    routeKey: `${group.identifier}.${endpoint.identifier}`,
  })),
);
const endpoints = new Map<string, (typeof mounted)[number]['endpoint']>(
  mounted.map(({ endpoint, routeKey }) => [routeKey, endpoint]),
);

const values = Schema.Record(Schema.String, Schema.Json);
const Exchange = Schema.Struct({
  request: Schema.Struct({
    body: Schema.optionalKey(values),
    headers: Schema.Record(Schema.String, Schema.String),
    method: Schema.String,
    path: Schema.String,
    query: Schema.optionalKey(values),
  }),
  response: Schema.Struct({ body: values, status: Schema.Int }),
});
const Examples = Schema.Struct({
  description: Schema.String,
  routes: Schema.Record(
    Schema.String,
    Schema.Struct({
      availability: Schema.Literals(['BLOCKED_ON_OWNER', 'PUBLISHED']),
      exchanges: Schema.NonEmptyArray(Exchange),
      note: Schema.optionalKey(Schema.String),
    }),
  ),
  token: Schema.Struct({ form: values, method: Schema.String, path: Schema.String, response: values }),
  version: Schema.String,
});

const examples = Schema.decodeUnknownSync(Examples)(published, { onExcessProperty: 'error' });
const routes = Object.entries(examples.routes);
const inventory = new Map<string, (typeof storefrontRouteInventory.routes)[number]>(
  storefrontRouteInventory.routes.map((route) => [route.routeKey, route]),
);

/** Decodes with the schema and refuses a member the schema does not declare. */
const exactly = (schema: Schema.Top, value: Schema.Json) =>
  Schema.decodeUnknownEffect(Schema.make<Schema.Codec<unknown>>(schema.ast))(value, { onExcessProperty: 'error' });

const pathValues = (template: string, path: string): Readonly<Record<string, string>> => {
  const stated = path.split('/');
  const declared = template.split('/');
  expect(stated).toHaveLength(declared.length);
  return Object.fromEntries(
    declared.flatMap((segment, index) => {
      if (segment.startsWith(':')) {
        return [[segment.slice(1), stated[index] ?? '']];
      }
      expect(stated[index]).toBe(segment);
      return [];
    }),
  );
};

const checkRequest = Effect.fnUntraced(function* checkRequest(routeKey: string, { request }: typeof Exchange.Type) {
  const route = inventory.get(routeKey);
  const endpoint = endpoints.get(routeKey);
  expect(route).toBeDefined();
  expect(endpoint).toBeDefined();
  if (route === undefined || endpoint === undefined) {
    return false;
  }
  expect(request.method).toBe(route.method);
  const params = pathValues(route.path, request.path);
  if (endpoint.params !== undefined) {
    yield* exactly(endpoint.params, params);
  }
  const { headers } = request;
  const sendsKey = route.requestHeaders.some((header) => header === 'idempotency-key');
  yield* exactly(sendsKey ? StorefrontActionRequestHeadersSchema : StorefrontReadRequestHeadersSchema, headers);
  const channels: readonly string[] = route.channels;
  if (request.query !== undefined) {
    expect(endpoint.query).toBeDefined();
  }
  if (endpoint.query !== undefined) {
    yield* exactly(endpoint.query, request.query ?? {});
  }
  const [payload] = [...endpoint.payload.values()].flatMap(({ schemas }) => schemas);
  expect(request.body !== undefined).toBe(payload !== undefined);
  if (payload !== undefined) {
    yield* exactly(payload, request.body ?? null);
  }
  return channels.includes(headers['ontos-channel'] ?? '');
});

/** A refusal is a declared problem of the route that says exactly what the catalogue says for its code. */
const checkRefusal = Effect.fnUntraced(function* checkRefusal(routeKey: string, { response }: typeof Exchange.Type) {
  const problem = yield* Schema.decodeUnknownEffect(StorefrontProblemSchema)(response.body, {
    onExcessProperty: 'error',
  });
  const entry = storefrontProblemCatalogue[problem.code];
  const codes: readonly string[] = inventory.get(routeKey)?.errorCodes ?? [];
  const statuses: readonly number[] = entry.statuses;
  const words = problem.code.toLowerCase().split('_');
  expect(codes).toContain(problem.code);
  expect(statuses).toContain(problem.status);
  expect(response.status).toBe(problem.status);
  expect(problem).toMatchObject({
    detail: entry.csCZ,
    messageKey: entry.messageKey,
    title: words.join(' '),
    type: `https://ontos.dev/problems/commerce-storefront/${words.join('-')}`,
  });
  // `owner` leaves the repeat hint to the owner's own answer; every other code fixes it.
  if (entry.retry !== 'owner') {
    expect('retryable' in problem).toBe(entry.retry === 'yes');
  }
});

describe('Commerce Storefront published examples', () => {
  it('cover exactly the routes of the inventory of the same version', () => {
    expect(examples.version).toBe(storefrontRouteInventory.version);
    expect(routes.map(([routeKey]) => routeKey).toSorted()).toStrictEqual([...inventory.keys()].toSorted());
    expect([...endpoints.keys()].toSorted()).toStrictEqual([...inventory.keys()].toSorted());
  });

  it.effect.each(routes)('%s: requests, answers and refusals follow the contract', ([routeKey, route]) =>
    Effect.gen(function* oneRoute() {
      const successes = route.exchanges.filter(({ response }) => response.status === 200);
      const refusals = route.exchanges.filter(({ response }) => response.status !== 200);
      expect(refusals.length).toBeGreaterThan(0);
      // A route no Tenant can complete yet shows no success.
      expect(successes.length > 0).toBe(route.availability === 'PUBLISHED');
      expect(route.note !== undefined).toBe(route.availability === 'BLOCKED_ON_OWNER');

      for (const exchange of route.exchanges) {
        const admitted = yield* checkRequest(routeKey, exchange);
        const channelRefused = exchange.response.body['code'] === 'STOREFRONT_CHANNEL_FORBIDDEN';
        expect(admitted).toBe(!channelRefused);
      }
      const [success] = [...(endpoints.get(routeKey)?.success ?? [])];
      for (const exchange of successes) {
        expect(success).toBeDefined();
        if (success !== undefined) {
          yield* exactly(success, exchange.response.body);
        }
      }
      for (const exchange of refusals) {
        yield* checkRefusal(routeKey, exchange);
      }
    }),
  );

  it.effect('shows the token exchange as Shell declares it', () =>
    Effect.gen(function* tokenExchange() {
      const [endpoint] = Object.values(StorefrontClientTokenApiGroup.endpoints);
      expect(examples.token.method).toBe(endpoint?.method);
      expect(examples.token.path).toBe(`/shell-super-app-api${endpoint?.path}`);
      yield* exactly(StorefrontClientTokenRequestSchema, examples.token.form);
      yield* exactly(StorefrontClientTokenResponseSchema, examples.token.response);
    }),
  );
});
