import { Context, Effect, MutableRef, Predicate } from 'effect';

interface Summary {
  readonly calls: number;
  readonly durationMs: number;
  readonly first?: {
    readonly 'ontos.kind': 'read' | 'action';
    readonly 'ontos.module': string;
    readonly 'ontos.operation': string;
    readonly 'ontos.operation.outcome': string;
    readonly 'ontos.replayed': boolean;
  };
  readonly operations: number;
  readonly route?: string;
}

// Synchronous updates also work from Tracer.Span.end. Child fibers share only their own request's counters.
export const RequestSummary = Context.Reference<MutableRef.MutableRef<Summary> | null>(
  '@app/core-runtime/observability/RequestSummary',
  { defaultValue: () => null },
);

export const startSummary = Effect.sync(() => MutableRef.make<Summary>({ calls: 0, durationMs: 0, operations: 0 }));

export const summaryFields = (summary: MutableRef.MutableRef<Summary>) => {
  const { calls, durationMs, first, operations, route } = MutableRef.get(summary);
  const totals = {
    'http.route': route ?? 'unmatched',
    'ontos.db.calls': calls,
    'ontos.db.total_ms': durationMs,
    'ontos.operation.count': operations,
  };
  return operations === 1 ? { ...totals, ...first } : totals;
};

// Populate these finite dictionaries only from static router definitions and Core registrations.
// Neither a span attribute nor an incoming OTLP record can add an entry.
const routes = new Set<string>(['unmatched']);
const modules = new Set<string>(['unregistered']);
const operations = new Set<string>(['unregistered']);
const remember = (catalog: Set<string>, value: string) => {
  if (value.length <= 128 && catalog.size < 8192) {
    catalog.add(value);
  }
  return catalog.has(value);
};

type Scalar = string | number | boolean;
export const knownRoute = (value: Scalar) => Predicate.isString(value) && routes.has(value);
export const knownModule = (value: Scalar) => Predicate.isString(value) && modules.has(value);
export const knownOperation = (value: Scalar) => Predicate.isString(value) && operations.has(value);

export const captureRoute = (summary: MutableRef.MutableRef<Summary>, path: string) => {
  if (remember(routes, path)) {
    MutableRef.update(summary, (current) => ({ ...current, route: path }));
  }
};

export const captureOperation = (
  summary: MutableRef.MutableRef<Summary> | null,
  descriptor: { readonly key: string; readonly kind: 'read' | 'action'; readonly module: string },
  outcome: string,
  replayed: boolean,
) => {
  if (summary === null || !remember(modules, descriptor.module) || !remember(operations, descriptor.key)) {
    return;
  }
  MutableRef.update(summary, (current) => ({
    ...current,
    first: current.first ?? {
      'ontos.kind': descriptor.kind,
      'ontos.module': descriptor.module,
      'ontos.operation': descriptor.key,
      'ontos.operation.outcome': outcome,
      'ontos.replayed': replayed,
    },
    operations: current.operations + 1,
  }));
};
