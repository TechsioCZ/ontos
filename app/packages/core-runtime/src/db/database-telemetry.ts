import { Cause, Context, Exit, Fiber, Metric, MutableRef, Option, Predicate, Schema, Tracer } from 'effect';
import { ConnectionError, isSqlError } from 'effect/sql/SqlError';

import {
  CONNECTION_ATTRIBUTE,
  describeStatement,
  OPERATION_ATTRIBUTE,
  PHASE_ATTRIBUTE,
  ROUTINE_ATTRIBUTE,
} from '../observability/database-routines.ts';
import { RequestSummary } from '../observability/request-summary.ts';

const isMethod = Schema.is(
  Schema.Literals([
    'execute',
    'executeRaw',
    'executeStream',
    'executeBatch',
    'executeValues',
    'executeUnprepared',
    'executeValuesUnprepared',
    'executeWithoutTransform',
    'executeTextValues',
  ]),
);
const isControl = Schema.is(
  Schema.Literals(['BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'ROLLBACK TO SAVEPOINT', 'RELEASE SAVEPOINT']),
);
/**
 * A pooled client sends BEGIN with the first statement of its transaction, so the time of a `begin` span is not the
 * server's: the first statement span holds it. A transaction that ran no statement sends no COMMIT or ROLLBACK either.
 */
const controlPhases = {
  BEGIN: 'begin',
  COMMIT: 'commit',
  'RELEASE SAVEPOINT': 'savepoint',
  ROLLBACK: 'rollback',
  'ROLLBACK TO SAVEPOINT': 'savepoint',
  SAVEPOINT: 'savepoint',
} as const;

const seconds = {
  boundaries: Metric.boundariesFromIterable([0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]),
};
const attempts = (name: string) => ({
  count: Metric.counter(`${name}.count`, { incremental: true }),
  duration: Metric.histogram(`${name}.duration`, seconds),
});
const statement = attempts('db.client.operation');
const transaction = attempts('db.client.transaction');
const control = attempts('db.client.transaction.control');
const connectionWait = Metric.histogram('db.client.connection.wait_time', seconds);
const timeouts = Metric.counter('db.client.connection.timeouts', { incremental: true });

interface DatabaseAttempt {
  readonly attributes: Metric.Metric.AttributeSet;
  readonly metrics: typeof statement;
}

const TRANSACTION_SPAN = 'sql.transaction';
const CONTROL_ATTRIBUTE = 'db.operation.name';
const classify = (span: Tracer.Span): DatabaseAttempt | null => {
  if (span.attributes.get('db.system.name') !== 'postgresql') {
    return null;
  }
  if (span.kind === 'internal' && span.name === TRANSACTION_SPAN) {
    return { attributes: {}, metrics: transaction };
  }
  if (span.kind !== 'client') {
    return null;
  }
  const method = span.attributes.get('effect.sql.method');
  if (isMethod(method)) {
    return { attributes: { 'effect.sql.method': method }, metrics: statement };
  }
  const operation = span.attributes.get(CONTROL_ATTRIBUTE);
  if (method === undefined && isControl(operation)) {
    return { attributes: { [CONTROL_ATTRIBUTE]: operation }, metrics: control };
  }
  return null;
};

const WAIT_ATTRIBUTE = 'db.client.connection.wait_time_ms';
const isConnectionError = Schema.is(ConnectionError);
const isWaitMillis = Schema.is(Schema.Finite.check(Schema.isBetween({ maximum: 86_400_000, minimum: 0 })));

const summarize = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) {
    return { outcome: 'success', timeout: false };
  }
  let defect = false;
  let failure = false;
  let timeout = false;
  for (const reason of exit.cause.reasons) {
    if (Cause.isDieReason(reason)) {
      defect = true;
    } else if (Cause.isFailReason(reason)) {
      failure = true;
      // PgPool reserves this structured operation for its checkout deadline.
      const { error } = reason;
      if (isSqlError(error) && isConnectionError(error.reason) && error.reason.operation === 'acquireConnection') {
        timeout = true;
      }
    }
  }
  const outcome = failure ? 'failure' : 'interrupted';
  return { outcome: defect ? 'defect' : outcome, timeout };
};

const record = (
  context: Context.Context<never>,
  span: Tracer.Span,
  endTime: bigint,
  exit: Exit.Exit<unknown, unknown>,
  summary: typeof RequestSummary.Service,
) => {
  const attempt = classify(span);
  if (attempt === null) {
    return;
  }
  const { outcome, timeout } = summarize(exit);
  const labels = { ...attempt.attributes, 'db.system.name': 'postgresql', 'ontos.outcome': outcome };
  const elapsed = Number(endTime - span.status.startTime) / 1e9;
  Metric.withAttributes(attempt.metrics.count, labels).updateUnsafe(1, context);
  if (Number.isFinite(elapsed) && elapsed >= 0) {
    if (attempt.metrics === statement && summary !== null) {
      MutableRef.update(summary, (current) => ({
        ...current,
        calls: current.calls + 1,
        durationMs: current.durationMs + elapsed * 1000,
      }));
    }
    Metric.withAttributes(attempt.metrics.duration, labels).updateUnsafe(elapsed, context);
  }
  // Native wait includes compilation up to connection hand-off. A failed checkout has no hand-off.
  const wait = span.attributes.get(WAIT_ATTRIBUTE);
  if (isWaitMillis(wait)) {
    Metric.withAttributes(connectionWait, labels).updateUnsafe(wait / 1000, context);
  } else if (attempt.metrics !== control && timeout) {
    Metric.withAttributes(timeouts, labels).updateUnsafe(1, context);
  }
};

/** Only this tracer may set them: each is derived from the driver's own span. */
const derived: ReadonlySet<string> = new Set([
  CONNECTION_ATTRIBUTE,
  OPERATION_ATTRIBUTE,
  PHASE_ATTRIBUTE,
  ROUTINE_ATTRIBUTE,
]);
const MAXIMUM_ANCESTORS = 256;

/** A statement inside a transaction borrows its connection, so its native wait holds compilation and no checkout. */
const connectionSource = (span: Tracer.Span): 'pool' | 'transaction' | undefined => {
  let { parent } = span;
  for (let depth = 0; depth < MAXIMUM_ANCESTORS; depth += 1) {
    const ancestor = Option.getOrUndefined(parent);
    if (ancestor === undefined || !Predicate.isTagged(ancestor, 'Span')) {
      return 'pool';
    }
    if (ancestor.name === TRANSACTION_SPAN) {
      return 'transaction';
    }
    ({ parent } = ancestor);
  }
  return undefined;
};

/**
 * Observe the driver's existing spans before sampling discards them. This also covers SqlClient rebuilt
 * over a lifetime-bound handle, without wrapping the connection, touching its scope or running another Effect.
 * Only the service's registry is inherited, never a request's metric attributes.
 */
export const databaseTracer = (delegate: Tracer.Tracer, registry: Metric.MetricRegistry): Tracer.Tracer => {
  const context = Context.make(Metric.MetricRegistry, registry);
  return Tracer.make({
    context: delegate.context?.bind(delegate),
    span(options) {
      const span = delegate.span(options);
      if (options.kind !== 'client' && options.name !== TRANSACTION_SPAN) {
        return span;
      }
      const summary = Fiber.getCurrent()?.getRef(RequestSummary) ?? null;
      const end = span.end.bind(span);
      const attribute = span.attribute.bind(span);
      const label = (key: string, value: string | undefined) => {
        if (value !== undefined) {
          attribute(key, value);
        }
      };
      span.attribute = (key, value) => {
        // Staff search timing uses the presence of this key. Keep only a marker, never the text.
        if (key === 'db.query.text') {
          attribute(key, true);
          if (span.sampled && Predicate.isString(value)) {
            const { operation, phase, routine } = describeStatement(value);
            label(OPERATION_ATTRIBUTE, operation);
            label(PHASE_ATTRIBUTE, phase);
            label(ROUTINE_ATTRIBUTE, routine);
          }
        } else if (key !== 'db.statement' && !derived.has(key)) {
          attribute(key, value);
          if (span.sampled && key === WAIT_ATTRIBUTE) {
            label(CONNECTION_ATTRIBUTE, connectionSource(span));
          }
        }
      };
      span.end = (endTime, exit) => {
        if (Predicate.isTagged(span.status, 'Started')) {
          const name = span.attributes.get(CONTROL_ATTRIBUTE);
          if (span.sampled && classify(span)?.metrics === control && isControl(name)) {
            attribute(PHASE_ATTRIBUTE, controlPhases[name]);
          }
          record(context, span, endTime, exit, summary);
          end(endTime, exit);
        }
      };
      return span;
    },
  });
};
