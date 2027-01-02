import { Array as Arr, Option, Predicate, Schema } from 'effect';
import type { OtlpResource } from 'effect/observability';

import {
  CONNECTION_ATTRIBUTE,
  knownRoutine,
  OPERATION_ATTRIBUTE,
  PHASE_ATTRIBUTE,
  ROUTINE_ATTRIBUTE,
  STATEMENT_OPERATIONS,
  STATEMENT_PHASES,
} from './database-routines.ts';
import { knownModule, knownOperation, knownRoute } from './request-summary.ts';

// Read only bounded prefixes. Never call array methods, iterators or toJSON supplied by the sender.
export const items = <Input>(input: Input, limit: number): readonly unknown[] => {
  if (!Arr.isArray(input)) {
    return [];
  }
  const length = Math.min(input.length, limit);
  return Array.from({ length }, (_, index) => input[index]);
};

export const nanos = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9]\d{0,18})$/u),
  Schema.makeFilter((time) => BigInt(time) <= 9_223_372_036_854_775_807n),
);

export const unsigned = Schema.Union([
  Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 })),
  Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d{0,14})$/u)),
]);

const numberWithin = (maximum: number) => Schema.is(Schema.Finite.check(Schema.isBetween({ maximum, minimum: 0 })));
const count = Schema.is(Schema.Int.check(Schema.isBetween({ maximum: 1_000_000, minimum: 0 })));
const milliseconds = numberWithin(86_400_000);
export const vocabulary = (...values: string[]) => Schema.is(Schema.Literals(values));
export const service = Schema.is(
  Schema.String.check(Schema.isMaxLength(48), Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u)),
);
const resourceFields = {
  'deployment.environment.name': vocabulary(
    'development',
    'dev',
    'test',
    'local',
    'preview',
    'stage',
    'staging',
    'production',
    'prod',
    'demo',
  ),
  'service.name': service,
  'service.namespace': vocabulary('ontos', 'sales', 'demo'),
  'service.version': Schema.is(Schema.String.check(Schema.isPattern(/^[a-f0-9]{7,64}$/u))),
};

export const commonFields = {
  'ontos.duration_ms': milliseconds,
  'ontos.outcome': vocabulary('success', 'failure', 'defect', 'interrupted'),
  'ontos.schema.version': Schema.is(Schema.Literal(1)),
};
export const httpFields = {
  'http.request.method': vocabulary(
    'GET',
    'HEAD',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'CONNECT',
    'OPTIONS',
    'TRACE',
    'OTHER',
  ),
  'http.response.status_class': vocabulary('1xx', '2xx', '3xx', '4xx', '5xx', 'unknown'),
  'ontos.outcome': vocabulary('success', 'client_error', 'server_error', 'failure', 'defect', 'interrupted'),
};
export const operationFields = {
  'ontos.kind': vocabulary('read', 'action'),
  'ontos.outcome': vocabulary(
    'success',
    'replayed',
    'proposal',
    'already_committed',
    'denied',
    'invalid',
    'conflict',
    'failed',
    'domain_error',
    'failure',
    'defect',
    'interrupted',
  ),
};
export const jobFields = {
  'ontos.job': vocabulary(
    'outbox-poll',
    'outbox-match',
    'outbox-delivery',
    'outbox-publish',
    'gateway-assertion-cleanup',
    'email-dispatch',
    'email-dispatch-trigger',
    'supervisor-child',
    'composition-publish',
    'composition-renewal',
    'release-access-verification',
    'access-fence-sweep',
    'security-alerts',
  ),
  'ontos.outcome': vocabulary('success', 'retry', 'deferred', 'dead', 'failure', 'defect', 'interrupted'),
};
export const dbFields = {
  'db.operation.name': vocabulary(
    'SELECT',
    'INSERT',
    'UPDATE',
    'DELETE',
    'BEGIN',
    'COMMIT',
    'ROLLBACK',
    'SAVEPOINT',
    'RELEASE',
    'RELEASE SAVEPOINT',
    'ROLLBACK TO SAVEPOINT',
    'BATCH',
    'CALL',
    'WITH',
  ),
  'db.system.name': vocabulary('postgresql', 'postgres'),
  'effect.sql.method': vocabulary(
    'execute',
    'executeRaw',
    'executeValues',
    'executeUnprepared',
    'executeValuesUnprepared',
    'executeTextValues',
    'executeStream',
    'executeBatch',
    'executeWithoutTransform',
  ),
};
const diagnostics = {
  'effect.fiber.interrupted': Schema.is(Schema.Boolean),
  'ontos.cause.defects': count,
  'ontos.cause.failures': count,
  'ontos.cause.interruptions': count,
  'ontos.db.calls': count,
  'ontos.db.total_ms': milliseconds,
  'ontos.retry.count': count,
};
const requestFields = {
  ...commonFields,
  ...httpFields,
  'http.response.status_code': Schema.is(Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 100 }))),
  'http.route': vocabulary('unmatched'),
};
const workFields = {
  ...commonFields,
  ...jobFields,
  'ontos.job.attempt': count,
  'ontos.job.batch_size': count,
  'ontos.job.error': vocabulary('decode', 'handler', 'defect', 'failure', 'interrupted'),
  'ontos.job.lag_ms': numberWithin(31_536_000_000),
};

export type Fields = Readonly<Record<string, (scalar: string | number | boolean) => boolean>>;

const http = { ...requestFields, ...diagnostics, 'http.route': knownRoute };
const database = {
  ...commonFields,
  ...dbFields,
  ...diagnostics,
  [CONNECTION_ATTRIBUTE]: vocabulary('pool', 'transaction'),
  'db.client.connection.connect_time_ms': milliseconds,
  'db.client.connection.wait_time_ms': milliseconds,
  'db.operation.batch.size': count,
  [OPERATION_ATTRIBUTE]: vocabulary(...STATEMENT_OPERATIONS),
  [PHASE_ATTRIBUTE]: vocabulary(...STATEMENT_PHASES, 'begin', 'commit', 'rollback', 'savepoint'),
  [ROUTINE_ATTRIBUTE]: knownRoutine,
};
const catalog = {
  'ontos.module': knownModule,
  'ontos.operation': knownOperation,
  'ontos.operation.count': count,
  'ontos.operation.outcome': operationFields['ontos.outcome'],
  'ontos.replayed': Schema.is(Schema.Boolean),
};
const operation = { ...commonFields, ...operationFields, ...diagnostics, ...catalog };

export const browserSpans = {
  'http.client': requestFields,
  'OperationGateway.invoke': { ...commonFields, ...operationFields },
  'ui.action': commonFields,
  'ui.click': commonFields,
  'ui.navigation': commonFields,
};
export const nativeSpans = {
  ...browserSpans,
  action: operation,
  'BulkImportQueue.waitAdvisory': {},
  'BulkImportQueue.waitPermit': {},
  'db.connect': database,
  'http.client': http,
  'http.server': http,
  'Merchandise.quoteOrder': {},
  'ModuleStateGate.recheckWrite': {},
  operation,
  'OperationGateway.invoke': operation,
  'outbox.consume': workFields,
  'outbox.publish': workFields,
  postgres: database,
  'QuoteSnapshot.loadQuoteSnapshot': {},
  read: operation,
  'shell.relay': http,
  'sql.connect': database,
  'sql.transaction': database,
  'SymmyDemoOrders.erpImport': { 'ontos.erp.outcome': vocabulary('imported', 'rejected') },
  'worker.job': workFields,
};

export const browserEvents = { 'ontos.ui.completed': commonFields };
export const nativeEvents = {
  ...browserEvents,
  'ontos.job.completed': workFields,
  'ontos.operation.completed': operation,
  'ontos.request.completed': { ...http, ...catalog, 'ontos.kind': operationFields['ontos.kind'] },
};

// A scalar may not also carry a container or byte payload, even when its primitive value is valid.
const attribute = Schema.decodeUnknownOption(
  Schema.Struct({
    key: Schema.String.check(Schema.isMaxLength(128)),
    value: Schema.Struct({
      arrayValue: Schema.optionalKey(Schema.Never),
      boolValue: Schema.optionalKey(Schema.Boolean),
      bytesValue: Schema.optionalKey(Schema.Never),
      doubleValue: Schema.optionalKey(Schema.Finite),
      intValue: Schema.optionalKey(unsigned),
      kvlistValue: Schema.optionalKey(Schema.Never),
      stringValue: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
    }),
  }),
);

export const attributes = <Input>(input: Input, fields: Fields) => {
  const result = new Map<string, OtlpResource.KeyValue>();
  const seen = new Set<string>();
  for (const candidate of items(input, 128)) {
    // Most of a span's fields never leave the service. Drop those by key, before the costly decode.
    const known =
      Predicate.isObject(candidate) && Predicate.isString(candidate['key']) && Object.hasOwn(fields, candidate['key']);
    const pair = known ? Option.getOrUndefined(attribute(candidate)) : undefined;
    if (pair === undefined) {
      continue;
    }
    const { key, value } = pair;
    if (seen.has(key)) {
      result.delete(key);
    } else {
      seen.add(key);
      const scalar = value.stringValue ?? value.boolValue ?? value.doubleValue ?? Number(value.intValue);
      if (Object.keys(value).length === 1 && fields[key]?.(scalar) === true) {
        result.set(key, { key, value });
      }
    }
  }
  return [...result.values()].slice(0, 32);
};

const resource = Schema.decodeUnknownOption(Schema.Struct({ attributes: Schema.Unknown }));
export const resourceAttributes = <Input>(source: Input, browserService?: string) => {
  if (browserService !== undefined) {
    return [{ key: 'service.name', value: { stringValue: browserService } }];
  }
  const fields = attributes(Option.getOrUndefined(resource(source))?.attributes, resourceFields);
  return fields.some(({ key }) => key === 'service.name') ? fields : undefined;
};
