import { projectOtlp } from '@app/core-runtime/observability/otlp-projection';
import type { postTelemetry } from '@app/core-runtime/observability/telemetry';
import { Option, Schema } from 'effect';

export type BrowserSignal = Parameters<typeof postTelemetry>[0];

const nanos = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,18}$/u));
const traceId = Schema.String.check(Schema.isPattern(/^(?!0{32}$)[\da-f]{32}$/iu)).pipe(Schema.brand('TraceId'));
const spanId = Schema.String.check(Schema.isPattern(/^(?!0{16}$)[\da-f]{16}$/iu)).pipe(Schema.brand('SpanId'));
const span = Schema.Struct({
  endTimeUnixNano: nanos,
  events: Schema.optionalKey(Schema.Array(Schema.Struct({ timeUnixNano: nanos })).check(Schema.isMaxLength(16))),
  name: Schema.Literals(['ui.action', 'ui.navigation', 'ui.click', 'OperationGateway.invoke', 'http.client']),
  parentSpanId: Schema.optionalKey(spanId),
  spanId,
  startTimeUnixNano: nanos,
  traceId,
});
const log = Schema.Struct({
  body: Schema.Struct({ stringValue: Schema.Literal('ontos.ui.completed') }),
  observedTimeUnixNano: Schema.optionalKey(nanos),
  spanId: Schema.optionalKey(spanId),
  timeUnixNano: nanos,
  traceId: Schema.optionalKey(traceId),
});
const points = Schema.Struct({
  dataPoints: Schema.NonEmptyArray(
    Schema.Struct({ startTimeUnixNano: Schema.optionalKey(nanos), timeUnixNano: nanos }),
  ),
});
const metric = Schema.Union([
  Schema.Struct({
    histogram: points,
    name: Schema.Literals(['browser.ttfb', 'browser.lcp', 'browser.inp', 'browser.cls']),
    sum: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    histogram: Schema.optionalKey(Schema.Never),
    name: Schema.Literals(['browser.errors', 'browser.navigation']),
    sum: points,
  }),
]);

const isTraces = Schema.is(
  Schema.Struct({
    resourceSpans: Schema.NonEmptyArray(
      Schema.Struct({
        scopeSpans: Schema.NonEmptyArray(Schema.Struct({ spans: Schema.NonEmptyArray(span) })),
      }),
    ),
  }),
);
const isLogs = Schema.is(
  Schema.Struct({
    resourceLogs: Schema.NonEmptyArray(
      Schema.Struct({
        scopeLogs: Schema.NonEmptyArray(Schema.Struct({ logRecords: Schema.NonEmptyArray(log) })),
      }),
    ),
  }),
);
const isMetrics = Schema.is(
  Schema.Struct({
    resourceMetrics: Schema.NonEmptyArray(
      Schema.Struct({
        scopeMetrics: Schema.NonEmptyArray(Schema.Struct({ metrics: Schema.NonEmptyArray(metric) })),
      }),
    ),
  }),
);

// Bound browser clock skew and stale replays. A cumulative metric may have started when the tab opened.
const recordCount = <Batch>(signal: BrowserSignal, payload: Batch, now: bigint) => {
  const recent = (time: string) => BigInt(time) >= now - 600_000_000_000n && BigInt(time) <= now + 60_000_000_000n;
  if (signal === 'traces' && isTraces(payload)) {
    const records = payload.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
    return records.every(
      ({ endTimeUnixNano: end, events, parentSpanId, spanId: id, startTimeUnixNano: start }) =>
        recent(start) &&
        recent(end) &&
        (events === undefined || events.every((event) => recent(event.timeUnixNano))) &&
        BigInt(start) <= BigInt(end) &&
        id.toLowerCase() !== parentSpanId?.toLowerCase(),
    )
      ? records.length
      : 0;
  }
  if (signal === 'logs' && isLogs(payload)) {
    const records = payload.resourceLogs.flatMap((resource) => resource.scopeLogs.flatMap((scope) => scope.logRecords));
    return records.every(
      (record) =>
        recent(record.timeUnixNano) &&
        (record.observedTimeUnixNano === undefined || recent(record.observedTimeUnixNano)) &&
        (record.traceId === undefined) === (record.spanId === undefined),
    )
      ? records.length
      : 0;
  }
  if (signal === 'metrics' && isMetrics(payload)) {
    const records = payload.resourceMetrics.flatMap((resource) =>
      resource.scopeMetrics.flatMap((scope) =>
        scope.metrics.flatMap((entry) => (entry.sum ?? entry.histogram).dataPoints),
      ),
    );
    return records.every(
      ({ startTimeUnixNano: start, timeUnixNano: time }) =>
        recent(time) &&
        (start === undefined || (BigInt(start) <= BigInt(time) && BigInt(start) >= now - 604_800_000_000_000n)),
    )
      ? records.length
      : 0;
  }
  return 0;
};

/** Reject a whole malformed or oversized batch, including records that projection would otherwise silently drop. */
export const browserBatch = (signal: BrowserSignal, payload: Schema.Json, now: bigint) => {
  const count = recordCount(signal, payload, now);
  if (count === 0 || count > 32) {
    return Option.none();
  }
  const projected = projectOtlp(signal, payload, 'browser');
  return recordCount(signal, projected, now) === count ? Option.some(projected) : Option.none();
};
