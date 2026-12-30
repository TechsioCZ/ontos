import { Layer, Option, Predicate, Schema } from 'effect';
import { HttpBody } from 'effect/http';
import { OtlpSerialization } from 'effect/observability';

import { projectMetric } from './otlp-metrics.ts';
import {
  attributes,
  browserEvents,
  browserSpans,
  dbFields,
  nativeEvents,
  nativeSpans,
  items,
  nanos,
  resourceAttributes,
  service,
  unsigned,
} from './otlp-values.ts';

const traceId = Schema.String.check(Schema.isPattern(/^(?!0{32}$)[\da-f]{32}$/iu)).pipe(Schema.brand('OtlpTraceId'));
const spanId = Schema.String.check(Schema.isPattern(/^(?!0{16}$)[\da-f]{16}$/iu)).pipe(Schema.brand('OtlpSpanId'));
const flags = Schema.optional(Schema.Int.check(Schema.isBetween({ maximum: 1023, minimum: 0 })));
const name = Schema.String.check(Schema.isBetweenLength(1, 128));
const extra = Schema.optional(Schema.Unknown);
const link = Schema.decodeUnknownOption(Schema.Struct({ flags, spanId, traceId }));
const status = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.Literals([0, 1, 2]) }));
const spanSchema = Schema.Struct({
  attributes: extra,
  endTimeUnixNano: nanos,
  events: extra,
  flags,
  kind: Schema.optional(Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 0 }))),
  links: extra,
  name: Schema.String.check(Schema.isMinLength(1)),
  parentSpanId: Schema.optional(spanId),
  spanId,
  startTimeUnixNano: nanos,
  status: extra,
  traceId,
});
const span = Schema.decodeUnknownOption(spanSchema);
const event = Schema.decodeUnknownOption(Schema.Struct({ attributes: extra, name, timeUnixNano: nanos }));
const log = Schema.decodeUnknownOption(
  Schema.Struct({
    attributes: extra,
    body: Schema.Struct({ stringValue: name }),
    flags,
    observedTimeUnixNano: Schema.optional(nanos),
    severityNumber: Schema.optional(Schema.Int.check(Schema.isBetween({ maximum: 24, minimum: 0 }))),
    spanId: Schema.optional(spanId),
    timeUnixNano: nanos,
    traceId: Schema.optional(traceId),
  }),
);

const native = { events: new Map(Object.entries(nativeEvents)), spans: new Map(Object.entries(nativeSpans)) };
const browser = { events: new Map(Object.entries(browserEvents)), spans: new Map(Object.entries(browserSpans)) };
const projectEvent = <Input>(source: Input, fromBrowser: boolean, parent: typeof spanSchema.Type) => {
  const decoded = Option.getOrUndefined(event(source));
  const fields = decoded === undefined ? undefined : (fromBrowser ? browser : native).events.get(decoded.name);
  if (
    decoded === undefined ||
    fields === undefined ||
    (fromBrowser &&
      (BigInt(decoded.timeUnixNano) < BigInt(parent.startTimeUnixNano) ||
        BigInt(decoded.timeUnixNano) > BigInt(parent.endTimeUnixNano)))
  ) {
    return [];
  }
  return [
    { attributes: attributes(decoded.attributes, fields), name: decoded.name, timeUnixNano: decoded.timeUnixNano },
  ];
};

const databaseIdentity = { 'db.system.name': dbFields['db.system.name'] };

// Native Effect derives names from URL templates and database targets. Never use those strings as labels.
const nativeName = (input: typeof spanSchema.Type) => {
  if (input.name === 'db.connect' || input.name === 'sql.connect' || input.name === 'sql.transaction') {
    return input.name;
  }
  if (input.kind === 3 && attributes(input.attributes, databaseIdentity).length > 0) {
    return 'postgres';
  }
  if (native.spans.has(input.name)) {
    return input.name;
  }
  if (input.kind === 2) {
    return 'http.server';
  }
  return input.kind === 3 ? 'http.client' : 'operation';
};

const projectSpan = <Input>(source: Input, fromBrowser: boolean) => {
  const decoded = Option.getOrUndefined(span(source));
  if (
    decoded === undefined ||
    decoded.parentSpanId?.toLowerCase() === decoded.spanId.toLowerCase() ||
    BigInt(decoded.endTimeUnixNano) < BigInt(decoded.startTimeUnixNano) ||
    (fromBrowser && decoded.startTimeUnixNano === '0')
  ) {
    return null;
  }
  const spanName = fromBrowser ? decoded.name : nativeName(decoded);
  const fields = (fromBrowser ? browser : native).spans.get(spanName);
  if (fields === undefined) {
    return null;
  }
  const links = fromBrowser ? [] : items(decoded.links, 8).flatMap((item) => Option.toArray(link(item)));
  return {
    ...decoded,
    attributes: attributes(decoded.attributes, fields),
    events: items(decoded.events, 16).flatMap((item) => projectEvent(item, fromBrowser, decoded)),
    links,
    name: spanName,
    status: Option.getOrUndefined(status(decoded.status)) ?? { code: 0 },
  };
};

const levels = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];
const projectLog = <Input>(source: Input, fromBrowser: boolean) => {
  const decoded = Option.getOrUndefined(log(source));
  const fields =
    decoded === undefined ? undefined : (fromBrowser ? browser : native).events.get(decoded.body.stringValue);
  if (
    decoded === undefined ||
    fields === undefined ||
    (decoded.spanId === undefined) !== (decoded.traceId === undefined) ||
    (fromBrowser && (decoded.timeUnixNano === '0' || decoded.observedTimeUnixNano === '0'))
  ) {
    return null;
  }
  const severityNumber = decoded.severityNumber ?? 9;
  return {
    ...decoded,
    attributes: attributes(decoded.attributes, fields),
    severityNumber,
    severityText: levels[Math.floor((severityNumber - 1) / 4)] ?? 'UNSPECIFIED',
  };
};

const envelopes = {
  logs: ['resourceLogs', 'scopeLogs', 'logRecords'],
  metrics: ['resourceMetrics', 'scopeMetrics', 'metrics'],
  traces: ['resourceSpans', 'scopeSpans', 'spans'],
} as const;
type Signal = keyof typeof envelopes;

const children = <Input>(parent: Input, key: string, limit: number) =>
  Predicate.isObject(parent) ? items(parent[key], limit) : [];

// Collapse arbitrary scopes under a constant identity. Count metric points against the same batch limit as spans or logs.
const project = <Input>(signal: Signal, payload: Input, browserService?: string) => {
  const [resources, scopes, records] = envelopes[signal];
  const fromBrowser = browserService !== undefined;
  const limit = fromBrowser ? 32 : 256;
  const empty = { [resources]: [] };
  if (fromBrowser && !service(browserService)) {
    return empty;
  }
  try {
    let remaining = limit;
    let inspected = 0;
    const batches = [];
    for (const batch of children(payload, resources, limit)) {
      if (!Predicate.isObject(batch)) {
        continue;
      }
      const fields = resourceAttributes(batch['resource'], browserService);
      const browserOnly =
        fromBrowser ||
        fields?.some(({ key, value }) => key === 'service.name' && value.stringValue === 'browser') === true;
      const rows = [];
      for (const scope of children(batch, scopes, limit)) {
        for (const input of children(scope, records, remaining + 1)) {
          inspected += 1;
          if (remaining === 0 || inspected > limit) {
            return empty;
          }
          if (signal === 'metrics') {
            const point = projectMetric(input, browserOnly, remaining);
            if (point !== null) {
              rows.push(point.record);
              remaining -= point.size;
            }
          } else {
            const record = signal === 'logs' ? projectLog(input, browserOnly) : projectSpan(input, browserOnly);
            if (record !== null) {
              rows.push(record);
              remaining -= 1;
            }
          }
        }
      }
      if (fields !== undefined && rows.length > 0) {
        batches.push({ resource: { attributes: fields }, [scopes]: [{ [records]: rows, scope: { name: 'effect' } }] });
      }
    }
    return { [resources]: batches };
  } catch {
    // The serializer runs synchronously on the exporter. Even a throwing getter must never escape or be logged.
    return empty;
  }
};

/** Browser admission always replaces the resource, even when called without an explicit service override. */
export const projectOtlp = <Input>(signal: Signal, payload: Input, serviceName = 'browser') =>
  project(signal, payload, serviceName);

const response = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      partialSuccess: Schema.Struct({
        rejectedDataPoints: Schema.optionalKey(unsigned),
        rejectedLogRecords: Schema.optionalKey(unsigned),
        rejectedSpans: Schema.optionalKey(unsigned),
      }),
    }),
  ),
);
const partialSuccess = (body: Uint8Array) => {
  const ack =
    body.byteLength <= 65_536
      ? Option.getOrUndefined(response(new TextDecoder().decode(body)))?.partialSuccess
      : undefined;
  return {
    message: '',
    rejected: Number(ack?.rejectedSpans ?? ack?.rejectedDataPoints ?? ack?.rejectedLogRecords ?? 0),
  };
};

export const safeOtlpSerialization: Layer.Layer<OtlpSerialization.OtlpSerialization> = Layer.succeed(
  OtlpSerialization.OtlpSerialization,
  {
    logs: (payload) => HttpBody.jsonUnsafe(project('logs', payload)),
    metrics: (payload) => HttpBody.jsonUnsafe(project('metrics', payload)),
    partialSuccess,
    traces: (payload) => HttpBody.jsonUnsafe(project('traces', payload)),
  },
);
