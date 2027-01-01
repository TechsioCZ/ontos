import { Cause, Context, Exit, Fiber, Metric, MutableRef, Predicate, Schema, Tracer } from 'effect';
import { ConnectionError, isSqlError } from 'effect/sql/SqlError';

import { ROUTINE_ATTRIBUTE, routineOf } from '../observability/database-routines.ts';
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

const classify = (span: Tracer.Span): DatabaseAttempt | null => {
  if (span.attributes.get('db.system.name') !== 'postgresql') {
    return null;
  }
  if (span.kind === 'internal' && span.name === 'sql.transaction') {
    return { attributes: {}, metrics: transaction };
  }
  if (span.kind !== 'client') {
    return null;
  }
  const method = span.attributes.get('effect.sql.method');
  if (isMethod(method)) {
    return { attributes: { 'effect.sql.method': method }, metrics: statement };
  }
  const operation = span.attributes.get('db.operation.name');
  if (method === undefined && isControl(operation)) {
    return { attributes: { 'db.operation.name': operation }, metrics: control };
  }
  return null;
};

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
  const wait = span.attributes.get('db.client.connection.wait_time_ms');
  if (isWaitMillis(wait)) {
    Metric.withAttributes(connectionWait, labels).updateUnsafe(wait / 1000, context);
  } else if (attempt.metrics !== control && timeout) {
    Metric.withAttributes(timeouts, labels).updateUnsafe(1, context);
  }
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
      if (options.kind !== 'client' && options.name !== 'sql.transaction') {
        return span;
      }
      const summary = Fiber.getCurrent()?.getRef(RequestSummary) ?? null;
      const end = span.end.bind(span);
      const attribute = span.attribute.bind(span);
      span.attribute = (key, value) => {
        // Staff search timing uses the presence of this key. Keep only a marker, never the text.
        if (key === 'db.query.text') {
          attribute(key, true);
          const routine = span.sampled && Predicate.isString(value) ? routineOf(value) : undefined;
          if (routine !== undefined) {
            attribute(ROUTINE_ATTRIBUTE, routine);
          }
        } else if (key !== 'db.statement') {
          attribute(key, value);
        }
      };
      span.end = (endTime, exit) => {
        if (Predicate.isTagged(span.status, 'Started')) {
          record(context, span, endTime, exit, summary);
          end(endTime, exit);
        }
      };
      return span;
    },
  });
};
