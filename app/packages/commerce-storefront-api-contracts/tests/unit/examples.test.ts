import {
  StorefrontClientTokenApiGroup,
  StorefrontClientTokenRequestSchema,
  StorefrontClientTokenResponseSchema,
} from '@app/shared-contracts/storefront-client-token';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import published from '../../examples/storefront-v1.json' with { type: 'json' };
import { readStorefrontEndpoints } from '../../src/annotations.ts';
import {
  StorefrontActionRequestHeadersSchema,
  StorefrontProblemSchema,
  StorefrontReadRequestHeadersSchema,
  storefrontProblemCatalogue,
} from '../../src/index.ts';
import { StorefrontVersionedChangeRequestHeadersSchema } from '../../src/request-headers.ts';
import { StorefrontApi } from '../../src/storefront-api.ts';

/*
 * The published examples (#1413, AC-09; #1427) are checked against the same definition and annotations the edge is
 * built from, so an example cannot describe a request, an answer or a refusal the contract no longer has.
 */

const { endpoints: definition } = readStorefrontEndpoints(StorefrontApi);
const inventory = new Map(definition.map((endpoint) => [endpoint.operationId, endpoint]));

const values = Schema.Record(Schema.String, Schema.Json);
const Exchange = Schema.Struct({
  request: Schema.Struct({
    body: Schema.optionalKey(values),
    headers: Schema.Record(Schema.String, Schema.String),
    method: Schema.String,
    path: Schema.String,
    query: Schema.optionalKey(values),
  }),
  /** A `204` removal has no body. */
  response: Schema.Struct({ body: Schema.optionalKey(values), status: Schema.Int }),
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

/** A read or change answer, a create, and a removal without a body. */
const successStatuses: ReadonlySet<number> = new Set([200, 201, 204]);

const examples = Schema.decodeUnknownSync(Examples)(published, { onExcessProperty: 'error' });
const routes = Object.entries(examples.routes);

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
  const endpoint = inventory.get(routeKey);
  expect(endpoint).toBeDefined();
  if (endpoint === undefined) {
    return false;
  }
  const { schemas } = endpoint;
  expect(request.method).toBe(endpoint.method);
  const params = pathValues(endpoint.path, request.path);
  if (schemas.params !== undefined) {
    yield* exactly(schemas.params, params);
  }
  const { headers } = request;
  // A change of an owner Action carries the storefront's idempotency key; a read, Reads only, does not.
  const sendsKey = endpoint.annotations.ownerOperations.some((operation) => !operation.includes('.api.'));
  // A change of a versioned resource may state the revision it read in `If-Match`.
  const versioned = endpoint.method === 'DELETE' || endpoint.method === 'PATCH' || endpoint.method === 'PUT';
  const changeHeaders = versioned
    ? StorefrontVersionedChangeRequestHeadersSchema
    : StorefrontActionRequestHeadersSchema;
  yield* exactly(sendsKey ? changeHeaders : StorefrontReadRequestHeadersSchema, headers);
  const channels: readonly string[] = endpoint.annotations.audience.channels;
  if (request.query !== undefined) {
    expect(schemas.query).toBeDefined();
  }
  if (schemas.query !== undefined) {
    yield* exactly(schemas.query, request.query ?? {});
  }
  const [payload] = schemas.payload;
  expect(request.body !== undefined).toBe(payload !== undefined);
  if (payload !== undefined) {
    yield* exactly(payload, request.body ?? null);
  }
  return channels.includes(headers['ontos-channel'] ?? '');
});

/** A refusal is a declared problem of the route that says exactly what the catalogue says for its code. */
const checkRefusal = Effect.fnUntraced(function* checkRefusal(routeKey: string, { response }: typeof Exchange.Type) {
  const problem = yield* Schema.decodeUnknownEffect(StorefrontProblemSchema)(response.body ?? null, {
    onExcessProperty: 'error',
  });
  const entry = storefrontProblemCatalogue[problem.code];
  const codes: readonly string[] = inventory.get(routeKey)?.annotations.errorCodes ?? [];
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

const succeeded = ({ response }: typeof Exchange.Type) => successStatuses.has(response.status);

describe('Commerce Storefront published examples', () => {
  it('cover exactly the endpoints of the definition of the same version', () => {
    expect(new Set(definition.map(({ version }) => String(version)))).toStrictEqual(new Set([examples.version]));
    expect(routes.map(([routeKey]) => routeKey).toSorted()).toStrictEqual([...inventory.keys()].toSorted());
  });

  it.effect.each(routes)('%s: requests, answers and refusals follow the contract', ([routeKey, route]) =>
    Effect.gen(function* oneRoute() {
      const successes = route.exchanges.filter(succeeded);
      const refusals = route.exchanges.filter((exchange) => !succeeded(exchange));
      expect(refusals.length).toBeGreaterThan(0);
      // A route no Tenant can complete yet shows no success.
      expect(successes.length > 0).toBe(route.availability === 'PUBLISHED');
      expect(route.note !== undefined).toBe(route.availability === 'BLOCKED_ON_OWNER');

      for (const exchange of route.exchanges) {
        const admitted = yield* checkRequest(routeKey, exchange);
        const channelRefused = exchange.response.body?.['code'] === 'STOREFRONT_CHANNEL_FORBIDDEN';
        expect(admitted).toBe(!channelRefused);
      }
      const [success] = inventory.get(routeKey)?.schemas.successes ?? [];
      for (const exchange of successes) {
        expect(success).toBeDefined();
        // A removal answers no body; every other success is its declared body.
        if (exchange.response.status === 204) {
          expect(exchange.response.body).toBeUndefined();
        } else if (success !== undefined) {
          yield* exactly(success, exchange.response.body ?? null);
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
