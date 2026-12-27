import { Effect, FiberSet, Metric, Option, Schema } from 'effect';

const seconds = { attributes: { unit: 's' }, boundaries: [0.05, 0.1, 0.2, 0.5, 0.8, 1, 1.8, 2.5, 4, 6, 10] };
const ttfb = Metric.histogram('browser.ttfb', seconds);
const lcp = Metric.histogram('browser.lcp', seconds);
const inp = Metric.histogram('browser.inp', seconds);
const cls = Metric.histogram('browser.cls', {
  attributes: { unit: '1' },
  boundaries: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2],
});

const failure = (kind: 'script' | 'resource' | 'rejection') =>
  Metric.update(Metric.counter('browser.errors', { attributes: { 'ontos.ui.error': kind }, incremental: true }), 1);

const navigation = (kind: 'document' | 'history' | 'restore') =>
  Metric.update(
    Metric.counter('browser.navigation', {
      attributes: { 'ontos.ui.navigation': kind },
      incremental: true,
    }),
    1,
  ).pipe(Effect.withSpan('ui.navigation', { captureStackTrace: false, root: true }));

const sample = Schema.Finite.check(Schema.isBetween({ maximum: 86_400_000, minimum: 0 }));
const valid = Schema.is(sample);
const navigationEntry = Schema.is(Schema.Struct({ responseStart: sample }));
const shiftEntry = Schema.is(
  Schema.Struct({ hadRecentInput: Schema.Literal(false), startTime: sample, value: sample }),
);
const eventEntry = Schema.is(
  Schema.Struct({ duration: sample, interactionId: Schema.Int.check(Schema.isGreaterThan(0)) }),
);
const counted = Schema.is(Schema.Struct({ interactionCount: Schema.Int }));
const supportsNavigation = Schema.is(Schema.Struct({ navigation: Schema.instanceOf(EventTarget) }));

// Keep only numeric samples. In particular PerformanceEntry, its name and any element references must not escape.
type Watch = (type: string, record: (entry: Pick<PerformanceEntry, 'startTime'>) => void) => (() => void) | undefined;

const observeEntries =
  (restored: boolean): Watch =>
  (type, record) => {
    const install = Option.liftThrowable(() => {
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) {
        return Option.none<() => void>();
      }
      const observer = new PerformanceObserver((entries) => {
        for (const entry of entries.getEntries()) {
          record(entry);
        }
      });
      const init = { buffered: !restored, type };
      const settings = type === 'event' ? { ...init, durationThreshold: 16 } : init;
      observer.observe(settings);
      const disconnect = () => {
        for (const entry of observer.takeRecords()) {
          record(entry);
        }
        observer.disconnect();
      };
      return Option.some(disconnect);
    });
    return install().pipe(Option.flatten, Option.getOrUndefined);
  };

export const observeVitals = (restored: boolean, interactionCount: () => number, subscribe: Watch) => {
  const observers: (() => void)[] = [];
  const watch = (type: string, record: Parameters<Watch>[1]) => {
    const stop = subscribe(type, record);
    if (stop !== undefined) {
      observers.push(stop);
    }
    return stop !== undefined;
  };
  let firstByte: number | undefined;
  let paint: number | undefined;
  if (!restored) {
    watch('navigation', (entry) => {
      if (navigationEntry(entry)) {
        firstByte = entry.responseStart / 1000;
      }
    });
    watch('largest-contentful-paint', (entry) => {
      if (valid(entry.startTime)) {
        paint = entry.startTime / 1000;
      }
    });
  }

  // CLS is the worst five-second session window, with a new window after a one-second gap.
  let start: number | undefined;
  let last = 0;
  let score = 0;
  let worst = 0;
  const supportsShifts = watch('layout-shift', (entry) => {
    if (!shiftEntry(entry)) {
      return;
    }
    if (start === undefined || entry.startTime - last >= 1000 || entry.startTime - start >= 5000) {
      start = entry.startTime;
      score = 0;
    }
    last = entry.startTime;
    score += entry.value;
    worst = Math.max(worst, score);
  });

  // Group event timings by interaction. Retain the slowest ten for the approximate 98th percentile.
  const slowest = new Map<number, number>();
  const baseline = restored ? interactionCount() : 0;
  watch('event', (entry) => {
    if (!eventEntry(entry)) {
      return;
    }
    const id = entry.interactionId;
    slowest.set(id, Math.max(slowest.get(id) ?? 0, entry.duration));
    if (slowest.size > 10) {
      const lowest = Math.min(...slowest.values());
      for (const [key, duration] of slowest) {
        if (duration === lowest) {
          slowest.delete(key);
          break;
        }
      }
    }
  });

  return Effect.suspend(() => {
    if (observers.length === 0) {
      return Effect.void;
    }
    for (const stop of observers) {
      stop();
    }
    observers.length = 0;
    const timings = [...slowest.values()].toSorted((a, b) => b - a);
    const interaction = timings[Math.min(timings.length - 1, Math.floor((interactionCount() - baseline) / 50))];
    return Effect.all(
      [
        firstByte === undefined ? Effect.void : Metric.update(ttfb, firstByte),
        paint === undefined ? Effect.void : Metric.update(lcp, paint),
        supportsShifts ? Metric.update(cls, worst) : Effect.void,
        interaction === undefined ? Effect.void : Metric.update(inp, interaction / 1000),
      ],
      { concurrency: 1, discard: true },
    );
  });
};

export const observeBrowser = Effect.fnUntraced(function* observe(
  view: Window,
  restored: boolean,
  flush: Effect.Effect<void>,
) {
  const run = yield* FiberSet.makeRuntime();
  const finish = yield* Effect.acquireRelease(
    Effect.sync(() =>
      observeVitals(
        restored,
        () => (counted(view.performance) ? view.performance.interactionCount : 0),
        observeEntries(restored),
      ),
    ),
    (record) => record,
  );
  const error = (event: Event) => {
    run(failure(event.target === view ? 'script' : 'resource'));
  };
  const rejection = () => {
    run(failure('rejection'));
  };
  const history = () => {
    run(navigation('history'));
  };
  const hidden = () => {
    if (view.document.visibilityState === 'hidden') {
      run(finish.pipe(Effect.andThen(flush), Effect.timeoutOption('500 millis')));
    }
  };
  const modern = supportsNavigation(view);
  const changes = modern ? view.navigation : view;
  const change = modern ? 'currententrychange' : 'popstate';
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      view.addEventListener('error', error, true);
      view.addEventListener('unhandledrejection', rejection);
      changes.addEventListener(change, history);
      view.document.addEventListener('visibilitychange', hidden);
    }),
    () =>
      Effect.sync(() => {
        view.removeEventListener('error', error, true);
        view.removeEventListener('unhandledrejection', rejection);
        changes.removeEventListener(change, history);
        view.document.removeEventListener('visibilitychange', hidden);
      }),
  );
  yield* navigation(restored ? 'restore' : 'document');
});
