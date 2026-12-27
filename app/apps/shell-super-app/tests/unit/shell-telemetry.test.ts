// @rstest-environment node
import { Effect, Layer, ManagedRuntime, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { withRelayParent } from '../../api/relay-parent.ts';
import { withoutPrebufferedTokenBody } from '../../server/modern.server.ts';
import { isTelemetryRequest } from '../../server/telemetry-route.ts';

const prefix = '/shell-super-app-api';
const origin = 'https://shell.invalid';
const first = '11111111111111111111111111111111';
const second = '22222222222222222222222222222222';
const spanId = '1234567890abcdef';

it.effect('the detached relay restores only this Fetch call’s valid W3C parent', () =>
  Effect.gen(function* relayParent() {
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() => ManagedRuntime.make(Layer.empty)),
      (owner) => owner.disposeEffect,
    );
    const inspect = withRelayParent(() =>
      Effect.option(Effect.currentParentSpan).pipe(
        Effect.map(
          (parent) =>
            new Response(
              Option.isSome(parent)
                ? `${parent.value.traceId}/${parent.value.spanId}/${String(parent.value.sampled)}`
                : 'none',
            ),
        ),
      ),
    );
    const request = new Request(origin, { headers: { traceparent: `00-${first}-${spanId}-01` } });
    const attempts = [
      inspect(request),
      inspect(request, { headers: { Traceparent: `00-${second}-${spanId}-00` } }),
      inspect(request, { headers: { traceparent: `00-${first}-0000000000000000-01` } }),
      inspect(request, { headers: { b3: `${first}-${spanId}-1` } }),
    ];
    const parents = yield* Effect.forEach(
      attempts,
      (attempt) =>
        Effect.promise(async () => {
          const response = await runtime.runPromise(attempt);
          return await response.text();
        }),
      { concurrency: 'unbounded' },
    );
    expect(parents).toEqual([`${first}/${spanId}/true`, `${second}/${spanId}/false`, 'none', 'none']);
  }),
);

it('keeps browser intake out of HTTP tracing and the framework JSON pre-reader', () => {
  for (const path of ['/telemetry/enabled', '/telemetry/v1/traces', '//TELEMETRY/v1/%6cogs']) {
    expect(isTelemetryRequest({ url: path })).toBe(true);
    expect(isTelemetryRequest({ url: prefix + path })).toBe(true);
    const url = origin + prefix + path;
    const unsafe = new Request(url, {
      body: '{}',
      headers: { 'content-type': 'Application/Json; charset=utf-8' },
      method: 'POST',
    });
    const stripped = withoutPrebufferedTokenBody(unsafe, prefix);
    expect(stripped.body).toBeNull();
    expect(unsafe.bodyUsed).toBe(false);
    const bounded = new Request(url, {
      body: '{}',
      headers: { 'content-type': 'application/otlp+json' },
      method: 'POST',
    });
    expect(withoutPrebufferedTokenBody(bounded, prefix)).toBe(bounded);
  }
  expect(isTelemetryRequest({ url: '/module-api/telemetry/v1/logs' })).toBe(false);
});
