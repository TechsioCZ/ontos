/// <reference types="node" />
import { channel, tracingChannel } from 'node:diagnostics_channel';
import type { ChannelListener, TracingChannelSubscribers } from 'node:diagnostics_channel';
import { monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks';
import type { PerformanceEntry } from 'node:perf_hooks';
import { inspect } from 'node:util';
import { getHeapStatistics } from 'node:v8';

import { Config, Console, Effect, Option, Ref, Result, Schedule, Schema } from 'effect';

import type { NativePoolOccupancy } from '../../packages/core-runtime/src/db/database-client.ts';
import type { RuntimeJobSample } from '../../packages/core-runtime/src/observability/runtime-jobs.ts';
import {
  createAlertWindow,
  createPoolPressure,
  createRuntimeSummary,
  isRuntimeStall,
  isSlowRuntimeJob,
  roundMillis,
} from './runtime-observability-model.mts';
import { ownerWarmState, OwnerWarmStateSchema, RenderBundleSampleSchema } from './owner-warm-state.mts';
import type { SpiceDbClientSample } from '../../packages/core-runtime/src/permissions/spicedb-client-observability.ts';

const ProcessRoleSchema = Schema.Literals(['shell', 'owners', 'outbox', 'supervisor']);
export type ProcessRole = typeof ProcessRoleSchema.Type;
/** One open native pool over one summary window. `poolId` is unique only within its process. */
const PoolWindowSchema = Schema.Struct({
  maxConnections: Schema.Number,
  peakUsed: Schema.Number,
  peakWaiting: Schema.Number,
  poolId: Schema.Number,
  samples: Schema.Number,
});
/** `pid` and `epoch` together name one process: a restarted container hands out the same pids again. */
const RuntimeLog = Schema.fromJsonString(
  Schema.Struct({
    at: Schema.Number,
    epoch: Schema.Number,
    event: Schema.String,
    fields: Schema.Record(
      Schema.String,
      Schema.Union([
        Schema.Number,
        Schema.String,
        Schema.Undefined,
        OwnerWarmStateSchema,
        Schema.Array(PoolWindowSchema),
        Schema.Array(Schema.String),
      ]),
    ),
    pid: Schema.Number,
    role: ProcessRoleSchema,
  }),
);
const encodeLog = Schema.encodeResult(RuntimeLog);
type Emit = (event: string, at: number, fields: (typeof RuntimeLog.Type)['fields']) => void;

const SERVE_UNITS_ENTRY = /(?:^|\/)serve-units\.mts$/u;
const UNIT_ID = /^[a-z][a-z\d]*(?:-[a-z\d]+)*$/u;
const MAX_UNIT_ID_LENGTH = 64;
const MAX_LOGGED_UNITS = 64;

/**
 * The units this process was started to serve, from `serve-units.mts <appId> [...]`. Only values shaped like an app id
 * are kept, so no flag, path or URL of a command line reaches the log. Any other program serves no units.
 */
export const processUnits = (argv: readonly string[]): readonly string[] =>
  SERVE_UNITS_ENTRY.test(argv[1] ?? '')
    ? argv
        .slice(2)
        .filter((argument) => argument.length <= MAX_UNIT_ID_LENGTH && UNIT_ID.test(argument))
        .slice(0, MAX_LOGGED_UNITS)
    : [];

const MAX_LOGGED_POOLS = 8;

/**
 * The occupancy peaks of every pool seen open in one window, short of connections or not, so the summary with the event
 * loop's lag also says what the same process held. The record lists the first pools only; `poolsSeen` counts all.
 */
export const createPoolWindow = () => {
  let pools = new Map<number, typeof PoolWindowSchema.Type>();
  return {
    sample: (occupancy: readonly NativePoolOccupancy[]) => {
      for (const { maxConnections, poolId, used, waiting } of occupancy) {
        const seen = pools.get(poolId);
        pools.set(poolId, {
          maxConnections,
          peakUsed: Math.max(seen?.peakUsed ?? 0, used),
          peakWaiting: Math.max(seen?.peakWaiting ?? 0, waiting),
          poolId,
          samples: (seen?.samples ?? 0) + 1,
        });
      }
    },
    take: () => {
      const taken = { pools: [...pools.values()].slice(0, MAX_LOGGED_POOLS), poolsSeen: pools.size };
      pools = new Map();
      return taken;
    },
  };
};

/** Bun 1.4.4 exposes ELU and V8 heap-limit stubs, and does not publish GC performance entries. */
export const runtimeObservabilityCapabilities = (runtime: 'node' | 'bun', entryTypes: readonly string[]) => ({
  eventLoopUtilization: runtime === 'node',
  gc: entryTypes.includes('gc'),
  heapLimit: runtime === 'node',
});
/*
 * Ultramodern's server runtime publishes every render bundle import and traces every request on these process-wide
 * diagnostics channels; their names are the contract, so each server in the process reaches them whichever module
 * format loaded the runtime. A subscriber that throws becomes an uncaught exception, so messages are checked, never
 * trusted.
 */
const renderBundleLoads = channel<unknown>('modern-js:server:render-bundle-load');
const serverRequests = tracingChannel('modern-js:server:request');
const isRenderBundleSample = Schema.is(RenderBundleSampleSchema);
const isServerRequestTrace = Schema.is(
  Schema.Struct({ distDirectory: Schema.optional(Schema.String), path: Schema.String }),
);
const ownerOf = (pattern: RegExp, location: string | undefined) =>
  location === undefined ? undefined : pattern.exec(location)?.groups?.['owner'];
const OWNER_BUNDLE = /\/(?:verticals|apps)\/(?<owner>[^/]+)\/dist\//u;
const OWNER_DIST = /\/(?:verticals|apps)\/(?<owner>[^/]+)\/dist$/u;

/** Each owner's render bundle imports and first requests, from the server channels; returns the unsubscribe. */
const observeOwnerServers = (emit: Emit) => {
  const onBundle: ChannelListener = (sample) => {
    if (!isRenderBundleSample(sample)) {
      return;
    }
    const owner = ownerOf(OWNER_BUNDLE, sample.filepath);
    if (owner === undefined) {
      return;
    }
    ownerWarmState.bundle(owner, sample);
    emit('owner.ssr-bundle-load', performance.timeOrigin + performance.now(), {
      durationMs: roundMillis(sample.durationMs),
      outcome: sample.outcome,
      owner,
      triggerPath: sample.triggerPath.replace(/\?.*/su, ''),
    });
  };
  // A request's trace context is the same object from start to settle, so it keys the request's own timing.
  const inFlight = new WeakMap<object, () => void>();
  const onRequest: Partial<TracingChannelSubscribers<object>> = {
    asyncEnd: (trace) => {
      const finish = inFlight.get(trace);
      inFlight.delete(trace);
      finish?.();
    },
    start: (trace) => {
      if (!isServerRequestTrace(trace)) {
        return;
      }
      const owner = ownerOf(OWNER_DIST, trace.distDirectory);
      const firsts = owner === undefined ? [] : ownerWarmState.request(owner, trace.path);
      if (firsts.length > 0) {
        const started = performance.now();
        inFlight.set(trace, () => {
          const finished = performance.now();
          for (const first of firsts) {
            emit(first, performance.timeOrigin + finished, {
              durationMs: roundMillis(finished - started),
              owner,
              path: trace.path.replace(/\?.*/su, ''),
            });
          }
        });
      }
    },
  };
  renderBundleLoads.subscribe(onBundle);
  serverRequests.subscribe(onRequest);
  return () => {
    renderBundleLoads.unsubscribe(onBundle);
    serverRequests.unsubscribe(onRequest);
  };
};

/** Reads every native pool of the process once each interval, for as long as the host scope lives. */
const samplePools = (sample: (occupancy: readonly NativePoolOccupancy[]) => void) =>
  Effect.suspend(() => globalThis.ontosDatabasePoolRegistry?.occupancy ?? Effect.succeed([])).pipe(
    Effect.map(sample),
    Effect.repeat(Schedule.spaced('250 millis')),
    Effect.forkScoped,
  );

/** Driver callbacks only. No request data, stacks, secrets or per-sample allocations on the normal loop path. */
const monitorProcess = (
  role: ProcessRole,
  pressure: ReturnType<typeof createPoolPressure>,
  poolWindow: ReturnType<typeof createPoolWindow>,
) =>
  Effect.acquireRelease(
    Effect.gen(function* acquireProcessMonitor() {
      // The log platform counts lines, so every logger in this process prints a record's objects on the record's line.
      inspect.defaultOptions = { breakLength: Infinity, compact: true };
      const write = yield* Effect.service(Console.Console).pipe(
        Effect.map((console) => (line: string) => console.log(line)),
      );
      const replica = yield* Config.option(Config.Int('ONTOS_PROCESS_REPLICA')).pipe(
        Effect.orElseSucceed(() => Option.none<number>()),
      );
      const epoch = Math.round(performance.timeOrigin);
      const emit: Emit = (event, at, fields) => {
        const encoded = encodeLog({ at, epoch, event, fields, pid: process.pid, role });
        if (Result.isSuccess(encoded)) {
          write(encoded.success);
        }
      };
      return yield* Effect.sync(() => {
        const summary = createRuntimeSummary();
        const runtime = process.versions['bun'] === undefined ? 'node' : 'bun';
        const capabilities = runtimeObservabilityCapabilities(runtime, PerformanceObserver.supportedEntryTypes);
        emit('runtime.process', performance.timeOrigin + performance.now(), {
          replica: Option.getOrUndefined(replica),
          units: processUnits(process.argv),
        });
        emit('runtime.capabilities', performance.timeOrigin + performance.now(), {
          eventLoopUtilization: capabilities.eventLoopUtilization ? 'available' : 'unavailable',
          gc: capabilities.gc ? 'available' : 'unavailable',
          heapLimit: capabilities.heapLimit ? 'available' : 'unavailable',
          runtime,
          version: process.versions['bun'] ?? process.versions.node,
        });
        const histogram = monitorEventLoopDelay({ resolution: 20 });
        const alerts = monitorEventLoopDelay({ resolution: 20 });
        histogram.enable();
        alerts.enable();
        let cpu = process.cpuUsage();
        let windowStartedAt = performance.now();
        let utilization = capabilities.eventLoopUtilization ? performance.eventLoopUtilization() : undefined;
        const onJob = (sample: RuntimeJobSample) => {
          summary.job(sample);
          if (isSlowRuntimeJob(sample)) {
            emit('runtime.slow-job', sample.finishedAt, { ...sample });
          }
        };
        const onGc = (entry: PerformanceEntry) => {
          summary.gc(entry.duration);
          if (isRuntimeStall('gc', entry.duration)) {
            emit('runtime.stall', performance.timeOrigin + entry.startTime + entry.duration, {
              durationMs: roundMillis(entry.duration),
              kind: 'gc',
              startedAt: performance.timeOrigin + entry.startTime,
            });
          }
        };
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            onGc(entry);
          }
        });
        if (capabilities.gc) {
          observer.observe({ entryTypes: ['gc'] });
        }
        // The alert's own readings: a stall is told from the time since the last tick, not since the last summary.
        const tick = createAlertWindow(performance.now(), process.cpuUsage());
        const alertTimer = setInterval(() => {
          const tickAt = performance.now();
          const window = tick(tickAt, process.cpuUsage());
          const durationMs = alerts.count > 0 ? alerts.max / 1_000_000 : 0;
          alerts.reset();
          if (isRuntimeStall('event-loop', durationMs)) {
            emit('runtime.stall', performance.timeOrigin + tickAt, {
              durationMs: roundMillis(durationMs),
              heapUsedBytes: process.memoryUsage().heapUsed,
              kind: 'event-loop',
              ...window,
            });
          }
        }, 250);
        const summaryTimer = setInterval(() => {
          for (const entry of observer.takeRecords()) {
            onGc(entry);
          }
          const now = performance.now();
          const nextCpu = process.cpuUsage();
          const nextUtilization = capabilities.eventLoopUtilization ? performance.eventLoopUtilization() : undefined;
          const windowSummary = summary.take();
          const memory = process.memoryUsage();
          for (const pool of pressure.take()) {
            emit('runtime.pool-pressure', performance.timeOrigin + now, { ...pool });
          }
          emit('runtime.summary', performance.timeOrigin + now, {
            ...windowSummary,
            ...poolWindow.take(),
            cpuMs: roundMillis((nextCpu.user + nextCpu.system - cpu.user - cpu.system) / 1000),
            eventLoopMaxMs: histogram.count > 0 ? roundMillis(histogram.max / 1_000_000) : 0,
            eventLoopP50Ms: histogram.count > 0 ? roundMillis(histogram.percentile(50) / 1_000_000) : 0,
            eventLoopP99Ms: histogram.count > 0 ? roundMillis(histogram.percentile(99) / 1_000_000) : 0,
            eventLoopUtilization:
              nextUtilization === undefined || utilization === undefined
                ? undefined
                : performance.eventLoopUtilization(nextUtilization, utilization).utilization,
            externalBytes: memory.external,
            gcCount: capabilities.gc ? windowSummary.gcCount : undefined,
            gcMaxMs: capabilities.gc ? windowSummary.gcMaxMs : undefined,
            gcTotalMs: capabilities.gc ? windowSummary.gcTotalMs : undefined,
            heapLimitBytes: capabilities.heapLimit ? getHeapStatistics().heap_size_limit : undefined,
            heapTotalBytes: memory.heapTotal,
            heapUsedBytes: memory.heapUsed,
            ownerWarmState: ownerWarmState.snapshot(),
            rssBytes: memory.rss,
            windowMs: roundMillis(now - windowStartedAt),
          });
          histogram.reset();
          cpu = nextCpu;
          utilization = nextUtilization;
          windowStartedAt = now;
        }, 10_000);
        alertTimer.unref();
        summaryTimer.unref();
        globalThis.ontosRuntimeJobObserver = onJob;
        const stopObservingOwnerServers = observeOwnerServers(emit);
        const onSpiceDb = (sample: SpiceDbClientSample) => {
          emit(sample.event, performance.timeOrigin + performance.now(), {
            durationMs: roundMillis(sample.durationMs),
            method: sample.method,
            outcome: sample.outcome,
          });
        };
        globalThis.ontosSpiceDbClientObserver = onSpiceDb;
        globalThis.ontosSpiceDbFirstRpcStarted = Ref.makeUnsafe(false);
        return () => {
          clearInterval(alertTimer);
          clearInterval(summaryTimer);
          observer.disconnect();
          histogram.disable();
          alerts.disable();
          if (globalThis.ontosRuntimeJobObserver === onJob) {
            Reflect.deleteProperty(globalThis, 'ontosRuntimeJobObserver');
          }
          stopObservingOwnerServers();
          if (globalThis.ontosSpiceDbClientObserver === onSpiceDb) {
            Reflect.deleteProperty(globalThis, 'ontosSpiceDbClientObserver');
            Reflect.deleteProperty(globalThis, 'ontosSpiceDbFirstRpcStarted');
          }
        };
      });
    }),
    (release) => Effect.sync(release),
  ).pipe(Effect.asVoid);

export const startProcessObservability = Effect.fnUntraced(function* startProcessObservability(role: ProcessRole) {
  const pressure = createPoolPressure();
  const poolWindow = createPoolWindow();
  yield* monitorProcess(role, pressure, poolWindow);
  yield* samplePools((occupancy) => {
    pressure.sample(occupancy);
    poolWindow.sample(occupancy);
  });
});
