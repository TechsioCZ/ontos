import {
  StorefrontClientTokenApiGroup,
  StorefrontClientTokenRequestSchema,
  StorefrontClientTokenResponseSchema,
} from '@app/shared-contracts/storefront-client-token';
import { Effect, Exit, Option, Schema } from 'effect';
import { HttpApi, HttpApiSchema, OpenApi } from 'effect/http-api';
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

/** What a Server-Sent Events answer (`HttpApiSchema.StreamSse`) states: its content types and its event codec. */
const SseAnswerSchema = Schema.Struct({
  _tag: Schema.Literal('StreamSse'),
  contentTypes: Schema.Array(Schema.String),
  events: Schema.declare(Schema.isSchema),
});
type SseAnswer = typeof SseAnswerSchema.Type;
const sseAnswerOf = Schema.decodeUnknownOption(SseAnswerSchema);

/** The stream answers each operation declares (Server-Sent Events), which the reflected successes leave out. */
const streamsOf = new Map<string, readonly SseAnswer[]>();
HttpApi.reflect(StorefrontApi, {
  onEndpoint: ({ endpoint, group }) => {
    streamsOf.set(
      `${group.identifier}.${endpoint.identifier}`,
      // A schema is a callable value: its stated members are read off a plain copy.
      [...endpoint.success].flatMap((schema) => Option.toArray(sseAnswerOf({ ...schema }))),
    );
  },
  onGroup: () => {},
});

/** The success status each operation documents, as the derived OpenAPI states it. */
const methods = ['delete', 'get', 'patch', 'post', 'put'] as const;
/** The success statuses each route documents: one, or `201` and `200` for a create that can find what exists. */
const successStatuses = new Map(
  Object.values(OpenApi.fromApi(StorefrontApi).paths).flatMap((item) =>
    methods.flatMap((method) => {
      const operation = item[method];
      return operation === undefined
        ? []
        : [
            [
              operation.operationId,
              Object.keys(operation.responses)
                .map(Number)
                .filter((status) => status < 400),
            ] as const,
          ];
    }),
  ),
);

/** A change of a versioned resource names the revision it applies to in `If-Match`; a read sends no key. */
const requestHeadersOf = (versioned: boolean, sendsKey: boolean) => {
  if (versioned) {
    return StorefrontVersionedChangeRequestHeadersSchema;
  }
  return sendsKey ? StorefrontActionRequestHeadersSchema : StorefrontReadRequestHeadersSchema;
};

const values = Schema.Record(Schema.String, Schema.Json);
const StreamExample = Schema.Struct({
  contentType: Schema.String,
  events: Schema.NonEmptyArray(values),
});
const Exchange = Schema.Struct({
  request: Schema.Struct({
    body: Schema.optionalKey(values),
    headers: Schema.Record(Schema.String, Schema.String),
    method: Schema.String,
    path: Schema.String,
    query: Schema.optionalKey(values),
  }),
  response: Schema.Struct({
    body: Schema.optionalKey(values),
    headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    status: Schema.Int,
    /** A stream answer (Server-Sent Events): its content type and events, each as the stream's event codec states it. */
    stream: Schema.optionalKey(StreamExample),
  }),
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
        return [[segment.slice(1), decodeURIComponent(stated[index] ?? '')]];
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
  // A change of an owner Action carries the storefront's idempotency key. A read sends none, also one the edge answers
  // with an owner Action under a fresh key of its own (Checkout's read and its submission's recovery).
  const sendsKey =
    endpoint.method !== 'GET' && endpoint.annotations.ownerOperations.some((operation) => !operation.includes('.api.'));
  const versioned = endpoint.annotations.errorCodes.includes('ACTION_REVISION_REQUIRED');
  yield* exactly(requestHeadersOf(versioned, sendsKey), headers);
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

/**
 * A stream answer as its route declares it: a Server-Sent Events success of the stated content type whose every event
 * decodes with the stream's own event codec. A stream example carries no body.
 */
const checkStream = Effect.fnUntraced(function* checkStream(
  streams: readonly SseAnswer[],
  stream: typeof StreamExample.Type,
) {
  const [declared, ...others] = streams;
  expect(others).toStrictEqual([]);
  if (declared === undefined) {
    return yield* Effect.fail(new Error('the route declares no Server-Sent Events answer'));
  }
  if (!declared.contentTypes.includes(stream.contentType)) {
    return yield* Effect.fail(new Error(`the stream is not declared as ${stream.contentType}`));
  }
  for (const event of stream.events) {
    yield* exactly(declared.events, event);
  }
  return declared;
});

/** The body a success declares, inside its headers where it has them. */
const bodyOf = (schema: Schema.Top) => (HttpApiSchema.isWithHeaders(schema) ? schema.schema : schema);

/**
 * A success answers a declared status with the body declared for it, and the declared headers (`ETag`, `Location`,
 * `Idempotent-Replayed`) where the route has them; a `204` has no body.
 */
const checkSuccess = Effect.fnUntraced(function* checkSuccess(
  routeKey: string,
  successes: readonly Schema.Top[],
  response: typeof Exchange.Type.response,
) {
  expect(successStatuses.get(routeKey)).toContain(response.status);
  if (response.stream !== undefined) {
    expect(response.body).toBeUndefined();
    yield* checkStream(streamsOf.get(routeKey) ?? [], response.stream);
    return;
  }
  // A route with two successes (an invitation create: 201 CREATED, 200 ALREADY_PENDING) tells them apart by the body.
  const matching: Schema.Top[] = [];
  for (const schema of successes) {
    const body = bodyOf(schema);
    const fits = HttpApiSchema.isNoContent(body.ast)
      ? response.body === undefined
      : Exit.isSuccess(yield* Effect.exit(exactly(body, response.body ?? null)));
    if (fits) {
      matching.push(schema);
    }
  }
  const [declared, ...others] = matching;
  expect(declared).toBeDefined();
  expect(others).toStrictEqual([]);
  if (declared === undefined) {
    return;
  }
  if (!HttpApiSchema.isWithHeaders(declared)) {
    expect(response.headers).toBeUndefined();
    yield* exactly(declared, response.body ?? null);
    return;
  }
  const { headers, schema } = declared;
  yield* exactly(headers, response.headers ?? {});
  if (HttpApiSchema.isNoContent(schema.ast)) {
    expect(response.body).toBeUndefined();
    return;
  }
  yield* exactly(schema, response.body ?? null);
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

describe('Commerce Storefront published examples', () => {
  it('cover exactly the endpoints of the definition of the same version', () => {
    expect(new Set(definition.map(({ version }) => String(version)))).toStrictEqual(new Set([examples.version]));
    expect(routes.map(([routeKey]) => routeKey).toSorted()).toStrictEqual([...inventory.keys()].toSorted());
  });

  it.effect.each(routes)('%s: requests, answers and refusals follow the contract', ([routeKey, route]) =>
    Effect.gen(function* oneRoute() {
      const successes = route.exchanges.filter(({ response }) => response.status < 400);
      const refusals = route.exchanges.filter(({ response }) => response.status >= 400);
      expect(refusals.length).toBeGreaterThan(0);
      // A route no Tenant can complete yet shows no success.
      expect(successes.length > 0).toBe(route.availability === 'PUBLISHED');
      expect(route.note !== undefined).toBe(route.availability === 'BLOCKED_ON_OWNER');

      for (const exchange of route.exchanges) {
        const admitted = yield* checkRequest(routeKey, exchange);
        const channelRefused = exchange.response.body?.['code'] === 'STOREFRONT_CHANNEL_FORBIDDEN';
        expect(admitted).toBe(!channelRefused);
      }
      const declared = inventory.get(routeKey)?.schemas.successes ?? [];
      expect(declared.length + (streamsOf.get(routeKey)?.length ?? 0)).toBeGreaterThan(0);
      for (const { response } of successes) {
        yield* checkSuccess(routeKey, declared, response);
      }
      for (const exchange of refusals) {
        yield* checkRefusal(routeKey, exchange);
      }
    }),
  );

  it.effect(
    'describes a stream answer by its content type and events, and refuses one the stream does not declare',
    () =>
      Effect.gen(function* streamExamples() {
        const successes = streamsOf.get('storefront-live-changes.changes') ?? [];
        const contentType = 'text/event-stream';
        yield* checkStream(successes, {
          contentType,
          events: [
            { data: 'catalog,merchandise', event: 'change', id: '1765612800000.4' },
            { data: 'all', event: 'reset' },
          ],
        });
        for (const refused of [
          { contentType: 'application/json', events: [{ data: 'catalog', event: 'change' }] },
          { contentType, events: [{ data: '{"owners":["catalog"]}', event: 'change' }] },
          { contentType, events: [{ data: 'catalog', event: 'removed' }] },
          { contentType, events: [{ data: 'catalog', event: 'change', secret: 'never declared' }] },
        ] satisfies readonly (typeof StreamExample.Type)[]) {
          expect(Exit.isFailure(yield* Effect.exit(checkStream(successes, refused)))).toBe(true);
        }
        const plain = streamsOf.get('markets.list') ?? [];
        expect(Exit.isFailure(yield* Effect.exit(checkStream(plain, { contentType, events: [{ data: 'x' }] })))).toBe(
          true,
        );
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
