import { StorefrontCorrelationIdSchema } from '@app/commerce-storefront-api-contracts';
import { Context, Effect, Exit, Fiber, Layer, Logger, Metric, Schema, Tracer } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientResponse,
  HttpMiddleware,
  HttpRouter,
  HttpServerResponse,
} from 'effect/http';

import {
  ChannelHeaderRedactionLive,
  ChannelRequestIdentity,
  channelHeaderRedaction,
  channelPropagationHeaders,
  channelTracePropagation,
  resolveChannelRequestIdentity,
} from '../../api/ingress/request-identity-seam.ts';
import { channelRoutes } from '../../api/ingress/channel-routes.ts';
import {
  isNamedOwnerCapability,
  ownerCapabilityOf,
  ownerFactsOf,
  ownerFailureOf,
  recordChannelRequest,
} from '../../api/ingress/channel-telemetry.ts';
import type { ChannelRequestRecord } from '../../api/ingress/channel-telemetry.ts';
import { sanitizeChannelDefect } from '../../api/ingress/http-error-seam.ts';

const crypto = SecureRandom.make((size) => new Uint8Array(size).fill(7));
const generated = '07070707-0707-4707-8707-070707070707';
const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

const resolve = (headers: Readonly<Record<string, string>>) =>
  resolveChannelRequestIdentity(Headers.fromInput(headers)).pipe(
    Effect.provideService(SecureRandom.SecureRandom, crypto),
  );

const propagated = (identity: typeof ChannelRequestIdentity.Service) =>
  channelPropagationHeaders.pipe(Effect.provideService(ChannelRequestIdentity, identity));

const credentials = {
  authorization: 'Bearer token-secret',
  cookie: 'a=cookie-secret',
  'ontos-customer-session': 'a=session-secret',
  'x-api-key': 'key-secret',
  'x-correlation-id': 'support-42',
};

const captureSpans = () => {
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return { attributes: () => JSON.stringify(spans.map((span) => [...span.attributes])), tracer };
};

// The platform records no headers by default; recording all of them is the worst configuration.
const recordEveryHeader = () => true;

const echoHeaders: typeof fetch = (_, init) =>
  Promise.resolve(new Response(null, { headers: new globalThis.Headers(init?.headers) }));

describe('Commerce Storefront correlation', () => {
  it.effect('keeps a safe supplied correlation and trace context', () =>
    Effect.gen(function* supplied() {
      expect(yield* resolve({ traceparent, 'x-correlation-id': 'support-42' })).toEqual({
        correlationId: 'support-42',
        traceparent,
      });
    }),
  );

  it.effect('keeps neither a supplied correlation nor a trace context for a question', () =>
    Effect.gen(function* question() {
      const headers = Headers.fromInput({ traceparent, 'x-correlation-id': 'support-42' });
      expect(
        yield* resolveChannelRequestIdentity(headers, 'question').pipe(
          Effect.provideService(SecureRandom.SecureRandom, crypto),
        ),
      ).toEqual({
        correlationId: generated,
      });
    }),
  );

  it.effect('generates a correlation for a missing or unsafe one and drops an invalid trace', () =>
    Effect.gen(function* unsafe() {
      for (const headers of [{}, { 'x-correlation-id': 'a b' }, { 'x-correlation-id': 'x'.repeat(129) }]) {
        const context = yield* resolve({ ...headers, traceparent: 'not-a-trace' });
        expect(context).toEqual({ correlationId: generated });
        expect(Schema.is(StorefrontCorrelationIdSchema)(context.correlationId)).toBe(true);
      }
    }),
  );

  it.effect('never adopts a correlation that repeats a secret of the request', () =>
    Effect.gen(function* secretEcho() {
      const secrets = {
        authorization: 'Bearer header.payload-part.signature-part',
        cookie: 'commerce-portal.session_token=cookie-secret-value',
        'ontos-customer-session': 'commerce-portal.session_token=session-secret-value',
        'x-api-key': 'ontos-api-key-value',
      };
      for (const echoed of [
        'signature-part',
        'header.payload-part.signature-part',
        'cookie-secret-value',
        'session-secret-value',
        'prefix:ontos-api-key-value',
      ]) {
        expect(yield* resolve({ ...secrets, 'x-correlation-id': echoed })).toEqual({ correlationId: generated });
      }
      expect(yield* resolve({ ...secrets, 'x-correlation-id': 'support-42' })).toEqual({
        correlationId: 'support-42',
      });
    }),
  );

  it.effect('forwards nothing but the correlation and trace context', () =>
    Effect.gen(function* forwarded() {
      expect(yield* propagated({ correlationId: 'support-42' })).toEqual({ 'x-correlation-id': 'support-42' });
      expect(yield* propagated({ correlationId: 'support-42', traceparent })).toEqual({
        traceparent,
        'x-correlation-id': 'support-42',
      });
    }),
  );

  it.effect('skips disabled spans for both the owner traceparent and the Core audit ID', () =>
    Effect.gen(function* disabledTrace() {
      const http = yield* Layer.build(FetchHttpClient.layer);
      const call = Effect.gen(function* ownerHeaders() {
        const transport = yield* channelTracePropagation;
        const response = yield* HttpClient.get('https://owner.invalid/probe').pipe(
          Effect.provideContext(http),
          Effect.provideContext(transport),
        );
        return response.headers;
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, echoHeaders));
      const annotations = Context.make(Tracer.DisablePropagation, true);
      const disabled = yield* call.pipe(Effect.withSpan('disabled.root', { annotations, root: true }));
      expect(disabled['traceparent']).toBeUndefined();
      expect(disabled['x-trace-id']).toBeUndefined();
      const ancestor = yield* Effect.currentSpan;
      const nested = yield* call.pipe(Effect.withSpan('disabled.child', { annotations }));
      expect(nested['traceparent']).toBe(`00-${ancestor.traceId}-${ancestor.spanId}-01`);
      expect(nested['x-trace-id']).toBe(ancestor.traceId);
    }).pipe(Effect.withSpan('request', { root: true })),
  );

  it.effect('keeps credentials and query values out of the inbound request span', () =>
    Effect.gen(function* redactedServerSpan() {
      const spans = captureSpans();
      const probe = HttpRouter.add('GET', '/probe', Effect.succeed(HttpServerResponse.empty()));
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            Layer.mergeAll(
              probe,
              ChannelHeaderRedactionLive,
              Layer.succeed(HttpMiddleware.TracerHeaderFilter, recordEveryHeader),
              Layer.succeed(Tracer.Tracer, spans.tracer),
            ),
            { disableLogger: true },
          ),
        ),
        (resource) => Effect.promise(() => resource.dispose()),
      );
      const response = yield* Effect.promise(() =>
        app.handler(
          new Request('https://edge.invalid/probe?email=person-secret', { headers: credentials }),
          Context.empty(),
        ),
      );
      expect(response.status).toBe(204);
      expect(spans.attributes()).toContain('http.request.header.ontos-customer-session');
      expect(spans.attributes()).toContain('support-42');
      expect(spans.attributes()).not.toContain('-secret');
    }),
  );

  it.effect('redacts the credential headers and query values of an outbound owner call', () =>
    Effect.gen(function* redactedClientSpan() {
      const spans = captureSpans();
      const client = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
      );
      yield* client
        .get('https://owner.invalid/reads/probe?email=person-secret', { headers: credentials })
        .pipe(
          Effect.provideContext(channelHeaderRedaction),
          Effect.provideService(Tracer.Tracer, spans.tracer),
          Effect.provideService(HttpClient.TracerHeaderFilter, recordEveryHeader),
        );
      expect(spans.attributes()).toContain('http.request.header.ontos-customer-session');
      expect(spans.attributes()).toContain('support-42');
      expect(spans.attributes()).not.toContain('-secret');
    }),
  );
});

const captureLogs = () => {
  const entries: ReturnType<typeof Logger.formatStructured.log>[] = [];
  const loggers = new Set([
    Logger.make((options) => {
      entries.push(Logger.formatStructured.log(options));
    }),
  ]);
  return { entries, loggers };
};

const record: ChannelRequestRecord = {
  actorKind: 'retail',
  channel: 'B2C',
  clientPrincipalId: 'principal-1',
  compositionRevision: 'revision-1',
  correlationId: 'support-42',
  latencyMillis: 12,
  outcomeCode: 'ACTION_COMMIT_UNCONFIRMED',
  ownerCapability: 'commerce.customer-context.add-saved-address',
  routeKey: 'retail-address-book.add',
  status: 503,
  storefrontAppId: 'storefront-1',
  tenantId: 'tenant-1',
};

describe('Guest Search request diagnostics', () => {
  const search: ChannelRequestRecord = {
    actorKind: 'guest',
    channel: 'B2C',
    correlationId: 'support-42',
    latencyMillis: 60_015,
    outcomeCode: 'SUCCESS',
    routeKey: 'search.full',
    status: 200,
  };

  it.effect('logs only the four declared search timings, including both bounds', () =>
    Effect.gen(function* allowedTimings() {
      const logs = captureLogs();
      const timings = {
        searchDelegationMillis: 5,
        searchOwnerMillis: 60_000,
        searchPreRegistryMillis: 0,
        searchRegistryMillis: 10,
      };
      const input = { ...search, ...timings, searchOtherMillis: 1, searchQuery: 'person-secret' };
      yield* recordChannelRequest(input).pipe(Effect.provideService(Logger.CurrentLoggers, logs.loggers));
      expect(logs.entries.map(({ annotations }) => annotations)).toEqual([
        { ...search, ...timings, outcomeClass: 'success' },
      ]);
    }),
  );

  it.effect('omits invalid timings independently without losing the guest request', () =>
    Effect.gen(function* invalidTimings() {
      const logs = captureLogs();
      const invalid = [-1, 0.5, 60_001, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
      for (const searchOwnerMillis of invalid) {
        yield* recordChannelRequest({ ...search, searchOwnerMillis, searchRegistryMillis: 10 }).pipe(
          Effect.provideService(Logger.CurrentLoggers, logs.loggers),
        );
      }
      expect(logs.entries.map(({ annotations }) => annotations)).toEqual(
        invalid.map(() => ({ ...search, outcomeClass: 'success', searchRegistryMillis: 10 })),
      );
    }),
  );
});

describe('Commerce Storefront safe telemetry', () => {
  it.effect('records the declared metadata with its outcome class and nothing else', () =>
    Effect.gen(function* declaredMetadata() {
      const logs = captureLogs();
      const leaking = { ...record, authorization: 'token-secret', body: { address: 'person-secret' } };
      yield* recordChannelRequest(leaking).pipe(Effect.provideService(Logger.CurrentLoggers, logs.loggers));
      expect(logs.entries).toHaveLength(1);
      expect(logs.entries[0]?.annotations).toEqual({ ...record, outcomeClass: 'commit_unconfirmed' });
      expect(JSON.stringify(logs.entries)).not.toContain('-secret');
    }),
  );

  it.effect('records the owner that failed and every owner called', () =>
    Effect.gen(function* ownerFields() {
      const logs = captureLogs();
      const owners = { failedOwner: 'catalog', ownersCalled: ['storefront-registry', 'assortment', 'catalog'] };
      yield* recordChannelRequest({ ...record, ...owners, outcomeCode: 'PRODUCT_DATA_UNAVAILABLE' }).pipe(
        Effect.provideService(Logger.CurrentLoggers, logs.loggers),
      );
      expect(logs.entries[0]?.annotations).toMatchObject({ ...owners, outcomeClass: 'owner_unavailable' });
    }),
  );

  it.effect('drops a record whose owner list is not made of identifiers', () =>
    Effect.gen(function* unusableOwners() {
      const logs = captureLogs();
      yield* recordChannelRequest({ ...record, ownersCalled: ['person-secret\nforged line'] }).pipe(
        Effect.provideService(Logger.CurrentLoggers, logs.loggers),
      );
      expect(logs.entries).toHaveLength(1);
      expect(logs.entries[0]?.annotations).not.toHaveProperty('outcomeClass');
      expect(JSON.stringify(logs.entries)).not.toContain('person-secret');
    }),
  );

  it.effect('tells refusals, limits, owner outages and partial answers apart', () =>
    Effect.gen(function* outcomeClasses() {
      const logs = captureLogs();
      for (const outcomeCode of [
        'SUCCESS',
        'PARTIAL',
        'PROPOSAL_ACCEPTED',
        'PROFILE_ACCESS_DENIED',
        'REQUEST_TOO_LARGE',
        'ASSORTMENT_VERIFICATION_UNAVAILABLE',
        'INTERNAL_ERROR',
      ] as const) {
        yield* recordChannelRequest({ ...record, outcomeCode }).pipe(
          Effect.provideService(Logger.CurrentLoggers, logs.loggers),
        );
      }
      expect(logs.entries.map(({ annotations }) => annotations['outcomeClass'])).toEqual([
        'success',
        'partial',
        'accepted',
        'rejected',
        'limit',
        'owner_unavailable',
        'defect',
      ]);
    }),
  );

  it.effect('drops an unusable record without logging its values or failing the request', () =>
    Effect.gen(function* unusableRecord() {
      const logs = captureLogs();
      yield* recordChannelRequest({ ...record, correlationId: 'person-secret\nforged line' }).pipe(
        Effect.provideService(Logger.CurrentLoggers, logs.loggers),
      );
      expect(logs.entries).toHaveLength(1);
      expect(logs.entries[0]?.annotations).not.toHaveProperty('outcomeClass');
      expect(JSON.stringify(logs.entries)).not.toContain('person-secret');
    }),
  );

  it.effect('omits only an unusable identifier and keeps the rest of the record', () =>
    Effect.gen(function* unusableIdentifier() {
      const logs = captureLogs();
      // Shell's client binding accepts any trimmed name of up to 300 characters; Storefront Registry refuses this one.
      yield* recordChannelRequest({
        ...record,
        outcomeCode: 'STOREFRONT_NOT_CURRENT',
        storefrontAppId: 'person-secret shop/cz\nforged line',
      }).pipe(Effect.provideService(Logger.CurrentLoggers, logs.loggers));
      const { storefrontAppId: _omitted, ...kept } = record;
      expect(logs.entries.map(({ annotations }) => annotations)).toEqual([
        { ...kept, outcomeClass: 'rejected', outcomeCode: 'STOREFRONT_NOT_CURRENT' },
      ]);
      expect(JSON.stringify(logs.entries)).not.toContain('-secret');
    }),
  );

  it.effect('answers a defect with the sanitized internal problem and logs only reason classes', () =>
    Effect.gen(function* sanitizedDefect() {
      const logs = captureLogs();
      const failure = yield* Effect.die('token-secret').pipe(
        sanitizeChannelDefect('me.read'),
        Effect.flip,
        Effect.provideService(Logger.CurrentLoggers, logs.loggers),
        Effect.provideService(ChannelRequestIdentity, { correlationId: 'support-42' }),
      );
      expect(failure).toMatchObject({ code: 'INTERNAL_ERROR', correlationId: 'support-42', status: 500 });
      expect(logs.entries.map(({ annotations }) => annotations)).toEqual([
        {
          correlationId: 'support-42',
          reasons: ['Die'],
          routeKey: 'me.read',
          traceId: expect.stringMatching(/^[0-9a-f]{32}$/u),
        },
      ]);
      expect(JSON.stringify([failure, logs.entries])).not.toContain('token-secret');
    }),
  );

  it.effect('leaves a typed failure and an interruption untouched', () =>
    Effect.gen(function* untouched() {
      const sanitize = sanitizeChannelDefect('me.read');
      const identity = { correlationId: 'support-42' };
      expect(
        yield* Effect.fail('typed').pipe(
          sanitize,
          Effect.flip,
          Effect.provideService(ChannelRequestIdentity, identity),
        ),
      ).toBe('typed');
      const fiber = yield* Effect.forkChild(
        sanitize(Effect.never).pipe(Effect.provideService(ChannelRequestIdentity, identity)),
        { startImmediately: true },
      );
      yield* Fiber.interrupt(fiber);
      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
    }),
  );
});

/** What a metric exporter would read, by metric: attributes and count only. */
const metricSurface = Effect.gen(function* surface() {
  return (yield* Metric.snapshot).map(({ attributes, id, state }) => ({
    attributes: attributes ?? {},
    count: Number('count' in state ? state.count : 0),
    id,
  }));
});

const observe = (outcomes: readonly ChannelRequestRecord['outcomeCode'][], routeKey = record.routeKey) =>
  Effect.gen(function* observed() {
    const logs = captureLogs();
    for (const outcomeCode of outcomes) {
      yield* recordChannelRequest({ ...record, outcomeCode, routeKey }).pipe(
        Effect.provideService(Logger.CurrentLoggers, logs.loggers),
      );
    }
    return yield* metricSurface;
  }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()));

const byName = (left: readonly [string, string], right: readonly [string, string]) => left[0].localeCompare(right[0]);

const countOf = (
  metrics: readonly { readonly attributes: Record<string, string>; readonly count: number; readonly id: string }[],
  id: string,
  attributes: Record<string, string>,
) =>
  metrics.find(
    (metric) =>
      metric.id === id &&
      JSON.stringify(Object.entries(metric.attributes).toSorted(byName)) ===
        JSON.stringify(Object.entries(attributes).toSorted(byName)),
  )?.count;

describe('Commerce Storefront edge metrics', () => {
  it.effect('counts requests per route, errors by outcome class, limit reaches and partial answers', () =>
    Effect.gen(function* counted() {
      const metrics = yield* observe([
        'SUCCESS',
        'PROFILE_ACCESS_DENIED',
        'PROFILE_ACCESS_DENIED',
        'REQUEST_LIMIT_EXCEEDED',
        'ASSORTMENT_VERIFICATION_UNAVAILABLE',
        'PARTIAL',
      ]);
      const route = { routeKey: 'retail-address-book.add' };
      expect(countOf(metrics, 'ontos_storefront_requests_total', route)).toBe(6);
      expect(countOf(metrics, 'ontos_storefront_errors_total', { ...route, outcomeClass: 'rejected' })).toBe(2);
      expect(countOf(metrics, 'ontos_storefront_errors_total', { ...route, outcomeClass: 'owner_unavailable' })).toBe(
        1,
      );
      expect(countOf(metrics, 'ontos_storefront_limit_reached_total', route)).toBe(1);
      expect(countOf(metrics, 'ontos_storefront_partial_total', route)).toBe(1);
      // A success and a partial answer are no error, and a limit and a partial answer are counted as their own rates.
      expect(countOf(metrics, 'ontos_storefront_errors_total', { ...route, outcomeClass: 'success' })).toBeUndefined();
      expect(countOf(metrics, 'ontos_storefront_errors_total', { ...route, outcomeClass: 'partial' })).toBeUndefined();
      expect(countOf(metrics, 'ontos_storefront_errors_total', { ...route, outcomeClass: 'limit' })).toBeUndefined();
    }),
  );

  it.effect('counts a partial answer by the closed reason the edge chose for it, and records it', () =>
    Effect.gen(function* partialReasons() {
      const logs = captureLogs();
      const route = { routeKey: 'search.list' } as const;
      const metrics = yield* Effect.gen(function* recorded() {
        for (const partialReason of ['pricing_denied', 'pricing_unavailable', 'pricing_unavailable'] as const) {
          yield* recordChannelRequest({ ...record, ...route, outcomeCode: 'PARTIAL', partialReason }).pipe(
            Effect.provideService(Logger.CurrentLoggers, logs.loggers),
          );
        }
        return yield* metricSurface;
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()));
      const partial = 'ontos_storefront_partial_total';
      expect(countOf(metrics, partial, { ...route, partialReason: 'pricing_denied' })).toBe(1);
      expect(countOf(metrics, partial, { ...route, partialReason: 'pricing_unavailable' })).toBe(2);
      expect(logs.entries.map(({ annotations }) => annotations['partialReason'])).toEqual([
        'pricing_denied',
        'pricing_unavailable',
        'pricing_unavailable',
      ]);
    }),
  );

  it.effect('tags a metric by route key and outcome class only, never by an identifier of the request', () =>
    Effect.gen(function* tagged() {
      const metrics = yield* observe(['SUCCESS', 'INTERNAL_ERROR', 'REQUEST_LIMIT_EXCEEDED']);
      const names = new Set(metrics.flatMap(({ attributes }) => Object.keys(attributes)));
      expect([...names].toSorted((left, right) => left.localeCompare(right))).toEqual(['outcomeClass', 'routeKey']);
      const exported = JSON.stringify(metrics);
      for (const identifier of ['principal-1', 'revision-1', 'storefront-1', 'tenant-1', 'support-42']) {
        expect(exported).not.toContain(identifier);
      }
    }),
  );

  it.effect('counts nothing for a record it rejects', () =>
    Effect.gen(function* rejected() {
      const logs = captureLogs();
      yield* recordChannelRequest({ ...record, correlationId: 'person-secret\nforged line' }).pipe(
        Effect.provideService(Logger.CurrentLoggers, logs.loggers),
      );
      expect(yield* metricSurface).toEqual([]);
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );
});

describe('Commerce Storefront owner capability', () => {
  const declared = [
    'commerce.storefront-registry.api.current-storefront-application',
    'commerce.customer-context.api.portal-access-subjects',
    'commerce.customer-context.api.portal-counterparty-subjects',
    'commerce.catalog.api.customer-product-detail',
  ];

  it.effect('names the one capability a route declares for the owner, and none when it declares several', () =>
    Effect.sync(() => {
      expect(ownerCapabilityOf(declared, 'catalog')).toBe('commerce.catalog.api.customer-product-detail');
      expect(ownerCapabilityOf(declared, 'storefront-registry')).toBe(declared[0]);
      expect(ownerCapabilityOf(declared, 'commerce-customer-context')).toBeUndefined();
      expect(ownerCapabilityOf(declared, 'pricing')).toBeUndefined();
      expect(ownerCapabilityOf(declared, 'unknown-owner')).toBeUndefined();
    }),
  );

  it.effect('attributes a repeat call to the latest owner while listing each owner once', () =>
    Effect.sync(() => {
      const owner = 'commerce-customer-context';
      const proof = 'commerce.customer-context.api.discovery-proof';
      const calls = [...declared, proof];
      const trail = ownerFailureOf({ called: [owner, 'pricing', owner] }, 'CUSTOMER_DATA_UNAVAILABLE', proof);
      expect(ownerFactsOf(trail, { outcomeCode: 'CUSTOMER_DATA_UNAVAILABLE', routeKey: 'unmatched' })).toEqual({
        failedOwner: owner,
        ownersCalled: [owner, 'pricing'],
      });
      expect(ownerCapabilityOf(calls, owner, trail.failed?.capability)).toBe(proof);
      expect(ownerCapabilityOf(calls, owner)).toBeUndefined();
      expect(ownerCapabilityOf(calls, owner, 'commerce.catalog.api.customer-product-detail')).toBeUndefined();
      expect(ownerCapabilityOf(declared, owner, proof)).toBeUndefined();
    }),
  );

  it.effect('knows the owner of every capability a published route declares', () =>
    Effect.sync(() => {
      const unnamed = Object.entries(channelRoutes).flatMap(([routeKey, { ownerCalls }]) =>
        ownerCalls
          .filter((capability) => !isNamedOwnerCapability(capability))
          .map((capability) => `${routeKey} ${capability}`),
      );
      expect(unnamed).toStrictEqual([]);
    }),
  );
});
