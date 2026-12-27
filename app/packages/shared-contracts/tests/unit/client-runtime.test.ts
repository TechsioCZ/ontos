import { makeEffectBffClientOptions, makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import type { EffectBffClientOptionsConfig } from '@app/shared-contracts/client-runtime';
import {
  Effect,
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  Schema,
  makeEffectHttpApiClient,
} from '@modern-js/bff-effect/effect-client';
import { Context, Predicate, Redacted, Struct, Tracer } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpClient } from 'effect/http';

const RepresentativeConflictSchema = Schema.TaggedStruct('RepresentativeConflict', {
  detail: Schema.String,
  status: Schema.Literal(409),
  title: Schema.String,
  type: Schema.String,
}).pipe(HttpApiSchema.asJson({ contentType: 'application/problem+json' }), HttpApiSchema.status(409));

const RepresentativeApi = HttpApi.make('RepresentativeApi').add(
  HttpApiGroup.make('representative').add(
    HttpApiEndpoint.get('read', '/read', {
      error: RepresentativeConflictSchema,
      success: Schema.Struct({ value: Schema.String }),
    }),
  ),
);

// Owner clients call the native factory with the shared OntOS options, as api:check requires.
const representativeClient = (config: EffectBffClientOptionsConfig) =>
  makeEffectBffClientOptions(config).pipe(
    Effect.flatMap((clientOptions) => makeEffectHttpApiClient(RepresentativeApi, clientOptions)),
  );

const controlledTransportFailureFetch: typeof fetch = () =>
  Promise.reject(new TypeError('controlled transport failure'));
const invalidResponseFetch: typeof fetch = () => Promise.resolve(Response.json({ value: 358 }));

const representativeClientEffect = representativeClient({
  defaultApiPrefix: '/representative-api',
});
type RepresentativeClient = Effect.Success<typeof representativeClientEffect>;
// `read` is generic over its response mode, so derive the default decoded-only call rather than its widest instantiation.
const readRepresentative = (client: RepresentativeClient) => client.representative.read({});
type RepresentativeReadEffect = ReturnType<typeof readRepresentative>;
type RepresentativeReadSuccess = Effect.Success<RepresentativeReadEffect>;
type RepresentativeReadError = Effect.Error<RepresentativeReadEffect>;

export const preserveRepresentativeReadType = (client: RepresentativeClient): RepresentativeReadEffect =>
  readRepresentative(client);
export const preserveRepresentativeSuccessType = (success: RepresentativeReadSuccess): Readonly<{ value: string }> =>
  success;
export const preserveRepresentativeErrorType = (error: RepresentativeReadError) => {
  if (Schema.is(RepresentativeConflictSchema)(error)) {
    return error.status satisfies 409;
  }
  return error;
};

it.effect('constructs fresh typed clients lazily as Effect values', () =>
  Effect.gen(function* testScenario1() {
    const clientEffect = representativeClient({
      defaultApiPrefix: 'https://owner.example/representative-api',
    });
    expect(Effect.isEffect(clientEffect)).toBe(true);

    const first = yield* clientEffect;
    const second = yield* clientEffect;

    expect(first).not.toBe(second);
    expect(Effect.isEffect(first.representative.read({}))).toBe(true);
  }),
);

it.effect('uses the owner-supplied API prefix by default', () =>
  Effect.gen(function* testScenario2() {
    const requests: Request[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json({ value: 'default-prefix' }));
    };
    const location = Object.getOwnPropertyDescriptor(globalThis, 'location');
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (location === undefined) {
          Reflect.deleteProperty(globalThis, 'location');
        } else {
          Object.defineProperty(globalThis, 'location', location);
        }
      }),
    );
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { origin: 'https://shell.example', pathname: '/en' },
    });

    const result = yield* representativeClient({
      defaultApiPrefix: '/representative-api',
    }).pipe(
      Effect.flatMap((client) => client.representative.read({})),
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
    );

    expect(result).toEqual({ value: 'default-prefix' });
    expect(requests.map(({ url }) => url)).toEqual(['https://shell.example/representative-api/read']);
  }),
);

it.effect('uses an explicit caller base URL instead of the owner prefix', () =>
  Effect.gen(function* testScenario3() {
    const requests: Request[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json({ value: 'override' }));
    };

    const result = yield* representativeClient({
      baseUrl: new URL('https://owner.example/custom-api'),
      defaultApiPrefix: '/representative-api',
    }).pipe(
      Effect.flatMap((client) => client.representative.read({})),
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
    );

    expect(result).toEqual({ value: 'override' });
    expect(requests.map(({ url }) => url)).toEqual(['https://owner.example/custom-api/read']);
  }),
);

it.effect('propagates supported request context and resolved transport headers', () =>
  Effect.gen(function* testScenario4() {
    const requests: Request[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json({ value: 'context' }));
    };
    const operationContext = {
      method: 'GET',
      operationId: 'RepresentativeApi:/read',
      routePath: '/read',
      source: 'effect-server' as const,
    };
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    yield* representativeClient({
      baseUrl: 'https://owner.example/representative-api',
      defaultApiPrefix: '/representative-api',
      requestContext: {
        locale: 'cs',
        operationContext,
        traceparent,
      },
      transportHeaders: {
        authorization: 'Bearer owner-resolved-assertion',
        'x-correlation-id': 'correlation-358',
      },
    }).pipe(
      Effect.flatMap((client) => client.representative.read({})),
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
      Effect.withSpan('caller.with-explicit-parent'),
    );

    const [request] = requests;
    expect(request).toBeDefined();
    if (request === undefined) {
      throw new Error('Expected captured request');
    }
    expect(request.headers.get('accept-language')).toBe('cs');
    expect(request.headers.get('traceparent')).toBe(traceparent);
    expect(request.headers.get('x-operation-id')).toBe(operationContext.operationId);
    expect(
      yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
        request.headers.get('x-modernjs-bff-operation-context') ?? '',
      ),
    ).toEqual(operationContext);
    // The wire bytes are the Schema encoding the Effect BFF server decodes, field order included.
    expect(request.headers.get('x-modernjs-bff-operation-context')).toBe(
      '{"method":"GET","operationId":"RepresentativeApi:/read","routePath":"/read","source":"effect-server"}',
    );
    expect(request.headers.get('authorization')).toBe('Bearer owner-resolved-assertion');
    expect(request.headers.get('x-correlation-id')).toBe('correlation-358');
  }),
);

it.effect('omits absent optional request context and transport header values', () =>
  Effect.gen(function* testScenario5() {
    const requests: Request[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json({ value: 'omitted' }));
    };

    yield* representativeClient({
      baseUrl: 'https://owner.example/representative-api',
      defaultApiPrefix: '/representative-api',
      requestContext: {},
      transportHeaders: [],
    }).pipe(
      Effect.flatMap((client) => client.representative.read({})),
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
    );

    const [request] = requests;
    expect(request).toBeDefined();
    if (request === undefined) {
      throw new Error('Expected captured request');
    }
    for (const header of ['accept-language', 'traceparent', 'x-modernjs-bff-operation-context', 'x-operation-id']) {
      expect(request.headers.has(header), header).toBe(false);
    }
  }),
);

it.effect('keeps declared backend failures in the typed Effect error channel', () =>
  Effect.gen(function* testScenario6() {
    const problem = {
      _tag: 'RepresentativeConflict' as const,
      detail: 'The representative value changed.',
      status: 409 as const,
      title: 'Representative conflict',
      type: 'urn:ontos:test:representative-conflict',
    };
    const fakeFetch: typeof fetch = () =>
      Promise.resolve(
        Response.json(problem, {
          headers: { 'content-type': 'application/problem+json' },
          status: 409,
        }),
      );

    const outcome = yield* representativeClient({
      defaultApiPrefix: 'https://owner.example/representative-api',
    }).pipe(
      Effect.flatMap((client) => client.representative.read({})),
      Effect.flip,
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
    );

    expect(Schema.is(RepresentativeConflictSchema)(outcome)).toBe(true);
    expect(Struct.omit(outcome, ['_tag'])).toEqual(Struct.omit(problem, ['_tag']));
  }),
);

for (const [failureKind, transport, expectedTag] of [
  ['transport', controlledTransportFailureFetch, 'HttpClientError'],
  ['response decoding', invalidResponseFetch, 'SchemaError'],
] as const) {
  it.effect(`keeps ${failureKind} failures in the typed Effect error channel`, () =>
    Effect.gen(function* typedClientFailure() {
      const outcome = yield* representativeClient({
        defaultApiPrefix: 'https://owner.example/representative-api',
      }).pipe(
        Effect.flatMap((client) => client.representative.read({})),
        Effect.flip,
        Effect.provideService(FetchHttpClient.Fetch, transport),
      );
      expect(Predicate.isTagged(outcome, expectedTag)).toBe(true);
    }),
  );
}

it.effect('governed clients send the Idempotency-Key as a transport header only when supplied', () =>
  Effect.gen(function* sendIdempotencyKeyTransportHeader() {
    const requests: Request[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json({ value: 'governed' }));
    };
    const read = (idempotencyKey?: string) =>
      makeGovernedEffectBffClient(
        {
          api: RepresentativeApi,
          credential: Redacted.make('Bearer governed'),
          defaultApiPrefix: 'https://owner.example/representative-api',
          idempotencyKey,
          requestCorrelation: 'governed-correlation',
        },
        {},
      ).pipe(
        Effect.flatMap((client) => client.representative.read({})),
        Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
      );

    yield* read('governed-key');
    yield* read();

    expect(requests.map(({ headers }) => headers.get('idempotency-key'))).toEqual(['governed-key', null]);
    expect(requests.map(({ headers }) => headers.get('x-correlation-id'))).toEqual([
      'governed-correlation',
      'governed-correlation',
    ]);
    expect(requests.map(({ headers }) => headers.get('authorization'))).toEqual(['Bearer governed', 'Bearer governed']);
    // Without an active span the client should not start a distributed trace.
    for (const header of ['traceparent', 'x-operation-id', 'x-modernjs-bff-operation-context']) {
      expect(
        requests.map(({ headers }) => headers.has(header)),
        header,
      ).toEqual([false, false]);
    }
  }),
);

it.effect('propagates the executing HTTP client span across concurrent governed calls and respects opt-out', () =>
  Effect.gen(function* governedPropagation() {
    const client = yield* makeGovernedEffectBffClient(
      {
        api: RepresentativeApi,
        credential: Redacted.make('Bearer governed'),
        defaultApiPrefix: 'https://owner.example/representative-api',
        requestCorrelation: 'governed-correlation',
        requestTrace: 'legacy-id',
      },
      {},
    );
    const run = Effect.gen(function* readInTrace() {
      const caller = yield* Effect.currentSpan;
      const requests: Request[] = [];
      const spans: Tracer.Span[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const fakeFetch: typeof fetch = (input, init) => {
        requests.push(new Request(input, init));
        return Promise.resolve(Response.json({ value: 'traced' }));
      };
      const read = client.representative
        .read({})
        .pipe(Effect.withTracer(tracer), Effect.provideService(FetchHttpClient.Fetch, fakeFetch));
      yield* read;
      yield* read.pipe(Effect.provideService(HttpClient.TracerPropagationEnabled, false));
      const outbound = spans.find((span) => span.kind === 'client');
      expect(outbound?.traceId).toBe(caller.traceId);
      expect(outbound?.spanId).not.toBe(caller.spanId);
      expect(requests.map(({ headers }) => headers.get('traceparent'))).toEqual([
        `00-${caller.traceId}-${outbound?.spanId}-01`,
        null,
      ]);
      expect(requests.map(({ headers }) => headers.get('x-trace-id'))).toEqual(['legacy-id', 'legacy-id']);
      expect(requests.map(({ headers }) => headers.get('b3'))).toEqual([
        `${caller.traceId}-${outbound?.spanId}-1-${caller.spanId}`,
        null,
      ]);
      return caller.traceId;
    }).pipe(Effect.withSpan('ui.read', { root: true }));
    const [first, second] = yield* Effect.all([run, run], { concurrency: 2 });
    expect(first).not.toBe(second);
  }),
);

it.effect('preserves explicit B3 and avoids starting a trace from a non-propagating root', () =>
  Effect.gen(function* traceBoundaries() {
    const requests: Request[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json({ value: 'context' }));
    };
    const b3 = '4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-1';
    const read = (transportHeaders: Record<string, string>) =>
      representativeClient({ defaultApiPrefix: 'https://owner.example/representative-api', transportHeaders }).pipe(
        Effect.flatMap((client) => client.representative.read({})),
        Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
      );
    yield* read({ b3 }).pipe(Effect.withSpan('caller.with-explicit-b3'));
    yield* read({}).pipe(
      Effect.withSpan('caller.local', {
        annotations: Context.make(Tracer.DisablePropagation, true),
        root: true,
      }),
    );
    expect(requests.map(({ headers }) => headers.get('traceparent'))).toEqual([null, null]);
    expect(requests.map(({ headers }) => headers.get('b3'))).toEqual([b3, null]);
  }),
);
