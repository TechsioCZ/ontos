import { hash } from 'node:crypto';

import { redactingLogger } from '@app/core-runtime/observability/runtime-loggers';
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Metric,
  Predicate,
  References,
  Tracer,
} from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import type { ChannelRequestRecord } from '../../api/ingress/channel-telemetry.ts';
import { sanitizeChannelDefect } from '../../api/ingress/http-error-seam.ts';
import { ChannelRequestIdentity } from '../../api/ingress/request-identity-seam.ts';
import { decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners, Sent, Wire } from './storefront-wire-edge.ts';

const query = 'd26-search-canary-8d921b';
const digest = hash('sha256', query);
const deadlineMillis = 5000;
const timingFields = [
  'searchPreRegistryMillis',
  'searchRegistryMillis',
  'searchDelegationMillis',
  'searchOwnerMillis',
] as const;
const question = {
  body: { locale: 'cs-CZ', query },
  channel: 'B2C',
  headers: { 'x-correlation-id': digest },
  method: 'POST',
  path: '/searches',
} as const satisfies Sent;

/** Simulate a host that has already attached request data, outside the edge's record schema. */
const captureLogs = () => {
  const logs: ReturnType<typeof Logger.formatStructured.log>[] = [];
  const layer = Layer.mergeAll(
    Layer.succeed(References.CurrentLogAnnotations, { question: query }),
    Layer.succeed(References.CurrentLogSpans, [[digest, 0]]),
    Logger.layer([
      redactingLogger(
        Logger.make((options) => {
          logs.push(Logger.formatStructured.log(options));
        }),
      ),
      redactingLogger(Logger.tracerLogger),
    ]),
  );
  return { layer, logs };
};

/** Project the exception fields an Effect OpenTelemetry exporter would receive, not just span attributes. */
const traceOf = ({ attributes, events, name, status, traceId }: Tracer.NativeSpan) => ({
  attributes: Object.fromEntries(attributes),
  events: events.map(([event, , fields]) => ({ event, fields })),
  exceptions:
    Predicate.isTagged(status, 'Ended') && Exit.isFailure(status.exit)
      ? Cause.prettyErrors(status.exit.cause, { includeCauseInStack: true }).map(({ message, name: type, stack }) => ({
          message,
          stack,
          type,
        }))
      : [],
  name,
  traceId,
});

/** Report the leaking surface, never its contents. */
const leaksOn = <Value>([surface, value]: readonly [string, Value]) => {
  const serialized = JSON.stringify(value);
  return serialized.includes(query) || serialized.includes(digest) ? [surface] : [];
};

const observe = Effect.fnUntraced(function* observe(owners: Owners) {
  // The wire fixture signs at wall-clock time. Advance only the test clock once the owner has been called.
  yield* TestClock.setTime(yield* TestClock.withLive(Clock.currentTimeMillis));
  const { layer, logs } = captureLogs();
  const spans: Tracer.NativeSpan[] = [];
  const registry: Metric.MetricRegistry = new Map();
  const hostDiagnostics = Layer.mergeAll(
    layer,
    Layer.succeed(Clock.Clock, yield* Clock.Clock),
    Layer.succeed(Metric.MetricRegistry, registry),
    Layer.succeed(Metric.CurrentMetricAttributes, { history: digest }),
    Layer.succeed(
      Tracer.Tracer,
      Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      }),
    ),
  );
  const wire = yield* makeWire(
    (host) => makeCommerceStorefrontApiApiRuntime(host && Layer.merge(host, hostDiagnostics)),
    owners,
    { deadlineMillis },
  );

  const verify = Effect.fnUntraced(function* verify(
    answer: Wire,
    status: number,
    outcomeCode: ChannelRequestRecord['outcomeCode'],
  ) {
    const correlationId = answer.headers['x-correlation-id'];
    expect(correlationId).toBeDefined();
    expect(answer.status).toBe(status);
    if (status !== 200) {
      expect(decodeJson(answer.text)).toMatchObject({ code: outcomeCode, correlationId });
    }
    const records = logs.filter(({ annotations }) => 'outcomeCode' in annotations);
    expect(records.map(({ annotations }) => annotations)).toMatchObject([
      { correlationId, outcomeCode, routeKey: 'search.full', status },
    ]);
    const snapshot = yield* Metric.snapshot.pipe(Effect.provideService(Metric.MetricRegistry, registry));
    const metrics = snapshot.map(({ attributes, id, state }) => ({
      attributes,
      count: 'count' in state ? Number(state.count) : 0,
      id,
    }));
    const route = { routeKey: 'search.full' };
    expect(metrics).toContainEqual({ attributes: route, count: 1, id: 'ontos_storefront_requests_total' });
    if (status === 504) {
      expect(metrics).toContainEqual({ attributes: route, count: 1, id: 'ontos_storefront_limit_reached_total' });
    }
    const traces = spans.map(traceOf);
    expect(traces.map(({ name }) => name)).toContain('StorefrontChannelBoundary.request');
    const outbound = wire.calls.map(({ headers, pathname }) => ({ headers, pathname }));
    const surfaces = { answer, delegations: wire.delegations, logs, metrics, outbound, traces };
    expect(Object.entries(surfaces).flatMap(leaksOn)).toEqual([]);
    const external = JSON.stringify({ answer, calls: wire.calls, delegations: wire.delegations, metrics })
      .toLowerCase()
      .replaceAll(/[-_]/gu, '');
    expect(timingFields.filter((field) => external.includes(field.toLowerCase()))).toEqual([]);
    const annotations = records[0]?.annotations;
    if (outcomeCode === 'REQUEST_INVALID') {
      expect(annotations).not.toHaveProperty('searchDelegationMillis');
      expect(annotations).not.toHaveProperty('searchOwnerMillis');
    } else {
      for (const field of timingFields) {
        const millis = annotations?.[field];
        expect(Predicate.isNumber(millis) && Number.isInteger(millis) && millis >= 0, field).toBe(true);
      }
    }
    return annotations;
  });
  return { ...wire, verify };
});

describe('Storefront search diagnostics (D26 H6)', () => {
  it.effect('keeps the successful question only in the Search request body', () =>
    Effect.gen(function* success() {
      const edge = yield* observe(() =>
        json(200, {
          categories: { state: 'disabled' },
          content: { state: 'disabled' },
          groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
          products: { hits: [], state: 'ready' },
          state: 'results',
        }),
      );
      const answer = yield* edge.send(question);
      expect(edge.calls.map(({ body }) => body)).toEqual([{ languageTag: 'cs-CZ', query }]);
      yield* edge.verify(answer, 200, 'SUCCESS');
    }),
  );

  it.effect('refuses invalid input without logging the rejected value or asking Search', () =>
    Effect.gen(function* invalid() {
      const edge = yield* observe(() => json(500, {}));
      const answer = yield* edge.send({ ...question, body: { ...question.body, extra: query } });
      expect(edge.calls).toHaveLength(0);
      yield* edge.verify(answer, 400, 'REQUEST_INVALID');
    }),
  );

  it.effect('retains the owner and refusal class, not its diagnostic detail', () =>
    Effect.gen(function* rejected() {
      const edge = yield* observe(() =>
        json(403, {
          _tag: 'StorefrontSearchForbiddenProblem',
          detail: query,
          status: 403,
          title: digest,
          type: 'about:blank',
        }),
      );
      const answer = yield* edge.send(question);
      expect(yield* edge.verify(answer, 403, 'STOREFRONT_NOT_PERMITTED')).toMatchObject({
        failedOwner: 'commerce-search',
      });
    }),
  );

  it.effect('keeps transport exceptions containing the question out of failed client spans', () =>
    Effect.gen(function* failedTransport() {
      const edge = yield* observe(() => {
        throw new TypeError(`${query} ${digest}`);
      });
      const answer = yield* edge.send(question);
      expect(yield* edge.verify(answer, 503, 'SEARCH_UNAVAILABLE')).toMatchObject({
        failedOwner: 'commerce-search',
      });
    }),
  );

  it.effect('counts a deadline reached during a Search response without retaining the question', () =>
    Effect.gen(function* timeout() {
      const { calls, telemetryBodies } = yield* Effect.scoped(
        Effect.gen(function* sendSlowSearch() {
          const reached = yield* Deferred.make<boolean>();
          const edge = yield* observe(() => {
            Deferred.doneUnsafe(reached, Exit.succeed(true));
            return new Response(new ReadableStream(), { headers: { 'content-type': 'application/json' } });
          });
          const request = yield* Effect.forkChild(edge.send(question));
          yield* Deferred.await(reached);
          yield* TestClock.adjust(deadlineMillis);
          const answer = yield* Fiber.join(request);
          expect(yield* edge.verify(answer, 504, 'OWNER_SERVICE_TIMEOUT')).toMatchObject({
            outcomeClass: 'limit',
            searchOwnerMillis: deadlineMillis,
          });
          return edge;
        }),
      );
      // Check the final export too. Only the Search call may reach the deliberately stalled owner.
      expect(calls).toHaveLength(1);
      expect(telemetryBodies.some((body) => body.includes('resourceLogs'))).toBe(true);
      expect(leaksOn(['telemetry', telemetryBodies])).toEqual([]);
    }),
  );

  it.effect('preserves the defect class and safe request identity without the failure or inherited fields', () =>
    Effect.gen(function* defect() {
      const { layer, logs } = captureLogs();
      const correlationId = 'server-correlation';
      const problem = yield* Effect.die({ digest, query }).pipe(
        sanitizeChannelDefect('search.full'),
        Effect.flip,
        Effect.provideContext(yield* Layer.build(layer)),
        Effect.provideService(ChannelRequestIdentity, { correlationId }),
      );
      expect(problem).toMatchObject({ code: 'INTERNAL_ERROR', correlationId, status: 500 });
      expect(logs.map(({ annotations }) => annotations)).toMatchObject([
        { correlationId, reasons: ['Die'], routeKey: 'search.full' },
      ]);
      expect(Object.entries({ logs, problem }).flatMap(leaksOn)).toEqual([]);
    }),
  );
});
