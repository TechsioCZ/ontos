import { Cause, Effect, Exit, Metric, Tracer } from 'effect';
import { expect, it } from 'effect-rstest';

import { observeOperation } from '../../src/actions/operation-telemetry.ts';

it.effect('records bounded outcomes while preserving operation replies and causes', () =>
  Effect.gen(function* verifyOperationTelemetry() {
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    const base = { isCoreFailure: () => false, key: 'test.module.change', module: 'test.module' };
    const refusal = { _tag: 'OwnerRefusal', message: 'private input' };
    const verify = Effect.gen(function* exerciseOperations() {
      const result = yield* observeOperation({ ...base, kind: 'action' }, (markReplay) =>
        markReplay.pipe(Effect.as('saved reply')),
      );
      const rejected = yield* Effect.exit(observeOperation({ ...base, kind: 'read' }, () => Effect.fail(refusal)));
      const interrupted = yield* Effect.exit(observeOperation({ ...base, kind: 'read' }, () => Effect.interrupt));
      expect(result).toBe('saved reply');
      const reason = Exit.isFailure(rejected) ? rejected.cause.reasons[0] : undefined;
      expect(reason !== undefined && Cause.isFailReason(reason) && reason.error).toBe(refusal);
      expect(Exit.isFailure(interrupted)).toBe(true);
      expect(spans.map((span) => span.attributes.get('ontos.outcome'))).toEqual([
        'replayed',
        'domain_error',
        'interrupted',
      ]);
      expect(spans[0]?.attributes.get('ontos.replayed')).toBe(true);
      expect(spans[1]?.attributes.get('ontos.operation')).toBe(base.key);
      expect(spans[1]?.attributes.has('OwnerRefusal')).toBe(false);
      const metrics = yield* Metric.snapshot;
      expect(metrics.filter((metric) => metric.id === 'ontos.operation.duration')).toHaveLength(3);
    });
    yield* verify.pipe(Effect.withTracer(tracer), Effect.provideService(Metric.MetricRegistry, new Map()));
  }),
);
