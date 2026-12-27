import { Array as Arr, Option, Schema } from 'effect';

import {
  attributes,
  commonFields,
  dbFields,
  httpFields,
  items,
  jobFields,
  nanos,
  operationFields,
  unsigned,
  vocabulary,
} from './otlp-values.ts';
import type { Fields } from './otlp-values.ts';

const pool = {
  pool: vocabulary(
    'assertion-redemption',
    'gateway-issuer',
    'operator',
    'owner-private',
    'owner-request',
    'portal-auth',
    'search-request',
    'shell-auth',
    'shell-runtime',
    'worker',
    'worker-private',
    'session-advisory-lock',
    'other',
  ),
};
const database = { ...dbFields, 'ontos.outcome': commonFields['ontos.outcome'] };
const job = { 'ontos.job': jobFields['ontos.job'] };
const aggregation = Schema.Literals(['sum', 'gauge', 'histogram']);

// The registry owns names, units and labels. Effect counter snapshots are sums, including delta snapshots.
const metric = (type: typeof aggregation.Type, unit: string, description: string, labels: Fields) => ({
  description,
  labels,
  type,
  unit,
});
const browserMetrics = {
  'browser.cls': metric('histogram', '1', 'Cumulative layout shift', {}),
  'browser.errors': metric('sum', '{error}', 'Browser errors', {
    'ontos.ui.error': vocabulary('script', 'resource', 'rejection'),
  }),
  'browser.inp': metric('histogram', 's', 'Interaction to next paint', {}),
  'browser.lcp': metric('histogram', 's', 'Largest contentful paint', {}),
  'browser.navigation': metric('sum', '{navigation}', 'Browser navigations', {
    'ontos.ui.navigation': vocabulary('document', 'history', 'restore'),
  }),
  'browser.ttfb': metric('histogram', 's', 'Time to first byte', {}),
};
const allMetrics = {
  ...browserMetrics,
  'db.client.connection.timeouts': metric('sum', '{timeout}', 'Connection timeouts', database),
  'db.client.connection.wait_time': metric('histogram', 's', 'Connection wait time', database),
  'db.client.operation.count': metric('sum', '{operation}', 'Database operations', database),
  'db.client.operation.duration': metric('histogram', 's', 'Database operation duration', database),
  'db.client.transaction.control.count': metric('sum', '{operation}', 'Transaction control operations', database),
  'db.client.transaction.control.duration': metric('histogram', 's', 'Transaction control duration', database),
  'db.client.transaction.count': metric('sum', '{transaction}', 'Transactions', database),
  'db.client.transaction.duration': metric('histogram', 's', 'Transaction duration', database),
  'http.server.active_requests': metric('gauge', '{request}', 'Active HTTP requests', {
    'http.request.method': httpFields['http.request.method'],
  }),
  'http.server.request.count': metric('sum', '{request}', 'HTTP requests', httpFields),
  'http.server.request.duration': metric('histogram', 's', 'HTTP request duration', httpFields),
  ontos_db_pool_checkout_wait_millis_total: metric('sum', 'ms', 'Total checkout wait time', pool),
  ontos_db_pool_connections_in_use: metric('gauge', '{connection}', 'Connections in use', pool),
  ontos_db_pool_connections_max: metric('gauge', '{connection}', 'Pool capacity', pool),
  ontos_db_pool_waiting_checkouts: metric('gauge', '{request}', 'Waiting checkouts', pool),
  'ontos.job.attempts': metric('sum', '{attempt}', 'Job attempts', jobFields),
  'ontos.job.batch_size': metric('histogram', '{message}', 'Job batch size', job),
  'ontos.job.duration': metric('histogram', 's', 'Job duration', jobFields),
  'ontos.job.lag': metric('histogram', 's', 'Job lag', job),
  'ontos.operation.duration': metric('histogram', 's', 'Operation duration', operationFields),
  'ontos.telemetry.dropped': metric('sum', '{item}', 'Dropped telemetry items', {}),
  'ontos.telemetry.export.failures': metric('sum', '{batch}', 'Failed telemetry exports', {}),
};

const browserRegistry = new Map(Object.entries(browserMetrics));
const registry = new Map(Object.entries(allMetrics));
const series = Schema.decodeUnknownOption(
  Schema.Struct({
    exponentialHistogram: Schema.optionalKey(Schema.Never),
    gauge: Schema.optional(Schema.Unknown),
    histogram: Schema.optional(Schema.Unknown),
    name: Schema.String.check(Schema.isMaxLength(128)),
    sum: Schema.optional(Schema.Unknown),
    summary: Schema.optionalKey(Schema.Never),
  }),
);
const data = Schema.decodeUnknownOption(
  Schema.Struct({
    aggregationTemporality: Schema.optional(Schema.Literals([1, 2])),
    dataPoints: Schema.Unknown,
    isMonotonic: Schema.optional(Schema.Boolean),
  }),
);
const magnitude = Schema.Finite.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 }));
const interval = {
  attributes: Schema.optional(Schema.Unknown),
  startTimeUnixNano: Schema.optional(nanos),
  timeUnixNano: nanos,
};
const numberPoint = Schema.decodeUnknownOption(
  Schema.Struct({
    ...interval,
    asDouble: Schema.optional(magnitude),
    asInt: Schema.optional(unsigned),
  }),
);
const histogramPoint = Schema.decodeUnknownOption(
  Schema.Struct({
    ...interval,
    bucketCounts: Schema.Unknown,
    count: unsigned,
    explicitBounds: Schema.Unknown,
    max: Schema.optional(Schema.Number),
    min: Schema.optional(Schema.Number),
    sum: Schema.optional(magnitude),
  }),
);
const counts = Schema.decodeUnknownOption(Schema.Array(unsigned));
const bounds = Schema.decodeUnknownOption(
  Schema.Array(Schema.Finite.check(Schema.isBetween({ maximum: 31_536_000, minimum: 0 }))),
);
const isMagnitude = Schema.is(magnitude);
const histogram = <Input>(source: Input) => {
  const point = Option.getOrUndefined(histogramPoint(source));
  if (point === undefined || !Arr.isArray(point.bucketCounts) || !Arr.isArray(point.explicitBounds)) {
    return null;
  }
  const bucketCounts = Option.getOrUndefined(counts(items(point.bucketCounts, 66)));
  const explicitBounds = Option.getOrUndefined(bounds(items(point.explicitBounds, 65)));
  if (
    bucketCounts === undefined ||
    explicitBounds === undefined ||
    explicitBounds.length > 64 ||
    bucketCounts.length !== explicitBounds.length + 1 ||
    bucketCounts.reduce<number>((total, n) => total + Number(n), 0) !== Number(point.count) ||
    explicitBounds.some((n, i) => n <= (explicitBounds[i - 1] ?? -1))
  ) {
    return null;
  }
  const { count, max, min, ...rest } = point;
  const extrema = Number(count) > 0;
  if (
    extrema &&
    ((min !== undefined && !isMagnitude(min)) ||
      (max !== undefined && !isMagnitude(max)) ||
      (min !== undefined && max !== undefined && min > max))
  ) {
    return null;
  }
  const distribution = { ...rest, bucketCounts, count, explicitBounds };
  return extrema ? { ...point, bucketCounts, explicitBounds } : distribution;
};
const measurement = <Input>(source: Input) => {
  const point = Option.getOrUndefined(numberPoint(source));
  return point !== undefined && (point.asDouble === undefined) !== (point.asInt === undefined) ? point : null;
};

export const projectMetric = <Input>(source: Input, browser: boolean, remaining: number) => {
  const row = Option.getOrUndefined(series(source));
  const spec = row === undefined ? undefined : (browser ? browserRegistry : registry).get(row.name);
  if (
    row === undefined ||
    spec === undefined ||
    [row.sum, row.histogram, row.gauge].filter((field) => field !== undefined).length !== 1
  ) {
    return null;
  }
  const { description, labels, type, unit } = spec;
  const group = Option.getOrUndefined(data(row[type]));
  if (
    group === undefined ||
    (type !== 'gauge' && group.aggregationTemporality === undefined) ||
    (type === 'sum' && group.isMonotonic === undefined)
  ) {
    return null;
  }
  const points = items(group.dataPoints, remaining + 1);
  if (points.length > remaining) {
    return null;
  }
  const dataPoints = points.flatMap((candidate) => {
    const point = type === 'histogram' ? histogram(candidate) : measurement(candidate);
    if (
      point === null ||
      (browser && point.timeUnixNano === '0') ||
      BigInt(point.timeUnixNano) < BigInt(point.startTimeUnixNano ?? '0')
    ) {
      return [];
    }
    return [{ ...point, attributes: attributes(point.attributes, labels) }];
  });
  if (dataPoints.length === 0) {
    return null;
  }
  const { aggregationTemporality, isMonotonic } = group;
  const descriptor = { description, name: row.name, unit };
  const size = dataPoints.length;
  if (type === 'sum') {
    return { record: { ...descriptor, sum: { aggregationTemporality, dataPoints, isMonotonic } }, size };
  }
  if (type === 'histogram') {
    return { record: { ...descriptor, histogram: { aggregationTemporality, dataPoints } }, size };
  }
  return { record: { ...descriptor, gauge: { dataPoints } }, size };
};
