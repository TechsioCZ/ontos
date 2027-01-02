import { channel, tracingChannel } from 'node:diagnostics_channel';
import { format } from 'node:util';

import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import { Console, Effect, FileSystem, Logger, Option, PlatformError, Schema, Scope } from 'effect';
import { TestClock, TestConsole } from 'effect/testing';
import { expect, it, rstest } from 'effect-rstest';

import { hostPressure } from '../zerops/host-pressure.mts';
import {
  createPoolWindow,
  processUnits,
  runtimeObservabilityCapabilities,
  startProcessObservability,
} from '../zerops/process-observability.mts';
import {
  createAlertWindow,
  createPoolPressure,
  createRuntimeSummary,
  isRuntimeStall,
  isSlowRuntimeJob,
} from '../zerops/runtime-observability-model.mts';

// The process-wide channels Ultramodern's server runtime publishes on; their names are the contract.
const renderBundleLoads = channel('modern-js:server:render-bundle-load');
const serverRequests = tracingChannel('modern-js:server:request');

const job = (durationMs: number, thresholdMs = 200) => ({
  durationMs,
  finishedAt: 1000 + durationMs,
  job: 'gateway-assertion-cleanup',
  owner: 'fixture-owner',
  startedAt: 1000,
  thresholdMs,
});

it('does not report Bun performance stubs or missing GC events as real measurements', () => {
  expect(runtimeObservabilityCapabilities('bun', ['mark', 'measure'])).toEqual({
    eventLoopUtilization: false,
    gc: false,
    heapLimit: false,
  });
  expect(runtimeObservabilityCapabilities('node', ['gc', 'mark', 'measure'])).toEqual({
    eventLoopUtilization: true,
    gc: true,
    heapLimit: true,
  });
  expect(runtimeObservabilityCapabilities('node', ['mark'])).toEqual({
    eventLoopUtilization: true,
    gc: false,
    heapLimit: true,
  });
});

it.effect('reads what the machine was short of and leaves out what the kernel does not show', () => {
  const files = new Map([
    ['/proc/7/status', 'Name:\tnode\nVmRSS:\t    900 kB\nRssAnon:\t     700 kB\n'],
    ['/proc/9/status', 'Name:\tkworker\n'],
    ['/proc/meminfo', 'MemTotal:       8000000 kB\nMemAvailable:    512000 kB\n'],
    [
      '/proc/pressure/cpu',
      'some avg10=1.00 avg60=0.50 avg300=0.10 total=700\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=9\n',
    ],
    [
      '/proc/pressure/io',
      'some avg10=0.00 avg60=0.00 avg300=0.00 total=80\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=60\n',
    ],
    ['/proc/stat', 'cpu  10 20 30 40 50 60 70 88 0 0\ncpu0 1 2 3 4 5 6 7 8 0 0\n'],
    // The whole machine's paging, other containers included: not what this one was short of.
    ['/proc/vmstat', 'pgfault 9000\npgmajfault 8232624\npswpin 1637702\n'],
    ['/sys/fs/cgroup/memory.events', 'low 0\nhigh 41\nmax 0\noom 0\n'],
    ['/sys/fs/cgroup/memory.high', '4026531840\n'],
    ['/sys/fs/cgroup/memory.stat', 'anon 700\nworkingset_refault_anon 3\npgfault 1000\npgmajfault 12\n'],
  ]);
  const kernel = FileSystem.makeNoop({
    readDirectory: () => Effect.succeed(['7', '9', 'meminfo']),
    readFileString: (file) =>
      Option.match(Option.fromUndefinedOr(files.get(file)), {
        onNone: () =>
          Effect.fail(PlatformError.systemError({ _tag: 'NotFound', method: 'readFileString', module: 'FileSystem' })),
        onSome: Effect.succeed,
      }),
  });
  return Effect.gen(function* pressure() {
    expect(yield* hostPressure()).toEqual({
      cpuStolenTicks: 88,
      cpuWaitedUs: 700,
      diskAllWaitedUs: 60,
      diskWaitedUs: 80,
      majorPageFaults: 12,
      memoryAvailableKb: 512_000,
      memoryBrakeBytes: 4_026_531_840,
      memoryBrakedTimes: 41,
      memoryTotalKb: 8_000_000,
      'process.node.7.ownKb': 700,
      swappedInPages: 3,
    });
  }).pipe(Effect.provideService(FileSystem.FileSystem, kernel));
});

it('uses strict stall and job thresholds and ignores invalid measurements', () => {
  expect(isRuntimeStall('event-loop', 500)).toBe(false);
  expect(isRuntimeStall('event-loop', 500.01)).toBe(true);
  expect(isRuntimeStall('gc', 200)).toBe(false);
  expect(isRuntimeStall('gc', 200.01)).toBe(true);
  expect(isRuntimeStall('gc', Number.NaN)).toBe(false);
  expect(isSlowRuntimeJob(job(200))).toBe(false);
  expect(isSlowRuntimeJob(job(201))).toBe(true);
  expect(isSlowRuntimeJob(job(50, 50))).toBe(false);
  expect(isSlowRuntimeJob(job(50.01, 50))).toBe(true);
});

it('summarizes GC and cleanup ticks in constant space and resets each window', () => {
  const summary = createRuntimeSummary();
  summary.gc(10.125);
  summary.gc(201.25);
  summary.gc(-1);
  summary.gc(Number.NaN);
  summary.job(job(50, 50));
  summary.job(job(51, 50));
  expect(summary.take()).toEqual({
    cleanupTicks: 2,
    gcCount: 2,
    gcMaxMs: 201.25,
    gcTotalMs: 211.38,
    jobRuns: 2,
    slowJobs: 1,
  });
  expect(summary.take()).toEqual({ cleanupTicks: 0, gcCount: 0, gcMaxMs: 0, gcTotalMs: 0, jobRuns: 0, slowJobs: 0 });
});

it.effect('registers one process hook and releases it with the host scope', () =>
  Effect.gen(function* monitorLifecycle() {
    const scope = yield* Scope.make();
    yield* startProcessObservability('owners').pipe(Scope.provide(scope));
    expect(globalThis.ontosRuntimeJobObserver).toBeDefined();
    expect(renderBundleLoads.hasSubscribers).toBe(true);
    expect(serverRequests.hasSubscribers).toBe(true);
    expect(globalThis.ontosSpiceDbClientObserver).toBeDefined();
    expect(globalThis.ontosSpiceDbFirstRpcStarted).toBeDefined();
    yield* Scope.close(scope, yield* Effect.exit(Effect.void));
    expect(globalThis.ontosRuntimeJobObserver).toBeUndefined();
    expect(renderBundleLoads.hasSubscribers).toBe(false);
    expect(serverRequests.hasSubscribers).toBe(false);
    expect(globalThis.ontosSpiceDbClientObserver).toBeUndefined();
    expect(globalThis.ontosSpiceDbFirstRpcStarted).toBeUndefined();
  }),
);

const LoggedEvent = Schema.fromJsonString(
  Schema.Struct({
    epoch: Schema.Number,
    event: Schema.String,
    fields: Schema.Record(Schema.String, Schema.Json),
    pid: Schema.Number,
  }),
);

/** One request to an owner's server, from start to settle, as the server runtime traces it. */
const serve = (owner: string, path: string) => {
  const trace = { distDirectory: `/srv/app/verticals/${owner}/dist`, path };
  serverRequests.start.publish(trace);
  serverRequests.asyncEnd.publish(trace);
};

it.effect("logs each owner's first request and first read once and keeps them out of a readable summary", () =>
  Effect.gen(function* ownerFirsts() {
    // The monitor samples on native intervals; only those are driven by hand.
    yield* Effect.acquireRelease(
      Effect.sync(() => rstest.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })),
      () => Effect.sync(() => rstest.useRealTimers()),
    );
    const output = yield* TestConsole.make;
    yield* startProcessObservability('owners').pipe(Effect.provideService(Console.Console, output));
    const owners = Array.from({ length: 32 }, (_, index) => `commerce-customer-context-${String(index)}`);
    for (const owner of owners) {
      serve(owner, '/.well-known/ontos-module-manifest.json?private=1');
      for (let read = 0; read < 1000; read += 1) {
        serve(owner, `/${owner}-api/reads/records`);
      }
    }
    rstest.advanceTimersByTime(20_000);

    const lines = (yield* output.logLines).map(String);
    const events = yield* Effect.all(lines.map((line) => Schema.decodeEffect(LoggedEvent)(line)));
    const pathsOf = (event: string) =>
      events.filter((logged) => logged.event === event).map(({ fields }) => [fields['owner'], fields['path']]);
    expect(pathsOf('owner.first-request')).toEqual(
      owners.map((owner) => [owner, '/.well-known/ontos-module-manifest.json']),
    );
    expect(pathsOf('owner.first-read')).toEqual(owners.map((owner) => [owner, `/${owner}-api/reads/records`]));

    // The log platform cuts a message at 8192 bytes, which leaves a longer summary unreadable.
    const summaries = lines.filter((line) => line.includes('"event":"runtime.summary"'));
    expect(summaries).toHaveLength(2);
    for (const summary of summaries) {
      expect(Buffer.byteLength(summary)).toBeLessThan(5000);
      expect(summary).not.toContain('first');
    }
    const { fields } = events[lines.indexOf(summaries[1] ?? '')] ?? {};
    expect(fields?.['ownerWarmState']).toEqual(
      owners.map((owner) => ({
        owner,
        requests: 1001,
        ssrBundleFailures: 0,
        ssrBundleLoads: 0,
        ssrBundleTotalMs: 0,
      })),
    );
  }),
);

const occupancy = {
  bulkImportsRunning: 2,
  bulkImportsWaiting: 0,
  maxConnections: 10,
  poolId: 1,
  used: 10,
  waiting: 0,
};

it('keeps the peaks of a pool that something waited for and leaves a merely busy pool out', () => {
  const pressure = createPoolPressure();
  const busy = { ...occupancy, poolId: 2 };
  pressure.sample([occupancy, busy]);
  pressure.sample([{ ...occupancy, bulkImportsWaiting: 7, waiting: 5 }, busy]);
  pressure.sample([{ ...occupancy, used: 3 }, busy]);
  expect(pressure.take()).toEqual([
    {
      maxConnections: 10,
      peakBulkImportsRunning: 2,
      peakBulkImportsWaiting: 7,
      peakUsed: 10,
      peakWaiting: 5,
      poolId: 1,
      samples: 3,
      waitingSamples: 1,
    },
  ]);
  expect(pressure.take()).toEqual([]);
});

it.effect('logs one pressure record for the native pool of the process, whichever owners draw from it', () =>
  Effect.gen(function* poolPressure() {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        rstest.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        globalThis.ontosDatabasePoolRegistry = {
          acquire: () => Effect.die('The monitor opens no pool'),
          occupancy: Effect.succeed([{ ...occupancy, waiting: 5 }]),
        };
      }),
      () =>
        Effect.sync(() => {
          rstest.useRealTimers();
          Reflect.deleteProperty(globalThis, 'ontosDatabasePoolRegistry');
        }),
    );
    const output = yield* TestConsole.make;
    yield* startProcessObservability('owners').pipe(Effect.provideService(Console.Console, output));
    yield* TestClock.adjust('1 second');
    rstest.advanceTimersByTime(20_000);

    const lines = (yield* output.logLines).map(String);
    const events = yield* Effect.all(lines.map((line) => Schema.decodeEffect(LoggedEvent)(line)));
    const pressure = events.filter(({ event }) => event === 'runtime.pool-pressure');
    expect(pressure).toHaveLength(1);
    expect(pressure[0]?.fields).toMatchObject({ peakUsed: 10, peakWaiting: 5, poolId: 1 });
    expect(pressure[0]?.fields['waitingSamples']).toBe(pressure[0]?.fields['samples']);
  }),
);

it('names only the app ids a unit process was started with', () => {
  const entry = '/srv/app/scripts/zerops/serve-units.mts';
  expect(processUnits(['node', entry, '--port-offset', '2000', 'catalog', 'party-registry'])).toEqual([
    'catalog',
    'party-registry',
  ]);
  expect(
    processUnits(['node', entry, 'postgres://user:secret@db/app', 'jana@example.test', '--token=secret', 'A_KEY']),
  ).toEqual([]);
  expect(processUnits(['node', entry, 'a'.repeat(65)])).toEqual([]);
  expect(
    processUnits(['node', entry, ...Array.from({ length: 70 }, (_, index) => `unit-${String(index)}`)]),
  ).toHaveLength(64);
  expect(processUnits(['node', '/srv/app/scripts/zerops/app-host.mts', 'catalog'])).toEqual([]);
});

it('reports a busy pool that nothing waited for, lists a bounded number and starts each window empty', () => {
  const pools = createPoolWindow();
  pools.sample([{ ...occupancy, used: 4 }]);
  pools.sample([{ ...occupancy, used: 2, waiting: 1 }]);
  expect(pools.take()).toEqual({
    pools: [{ maxConnections: 10, peakUsed: 4, peakWaiting: 1, poolId: 1, samples: 2 }],
    poolsSeen: 1,
  });
  expect(pools.take()).toEqual({ pools: [], poolsSeen: 0 });
  pools.sample(Array.from({ length: 12 }, (_, poolId) => ({ ...occupancy, poolId })));
  const many = pools.take();
  expect(many.pools).toHaveLength(8);
  expect(many.poolsSeen).toBe(12);
});

it.effect('ties the units, the pools and the event loop of one process together by pid and epoch', () =>
  Effect.gen(function* processIdentity() {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const { argv } = process;
        rstest.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        process.argv = ['node', '/srv/app/scripts/zerops/serve-units.mts', 'catalog', 'tax'];
        globalThis.ontosDatabasePoolRegistry = {
          acquire: () => Effect.die('The monitor opens no pool'),
          occupancy: Effect.succeed([occupancy]),
        };
        return argv;
      }),
      (argv) =>
        Effect.sync(() => {
          process.argv = argv;
          rstest.useRealTimers();
          Reflect.deleteProperty(globalThis, 'ontosDatabasePoolRegistry');
        }),
    );
    const output = yield* TestConsole.make;
    yield* startProcessObservability('owners').pipe(Effect.provideService(Console.Console, output));
    yield* TestClock.adjust('1 second');
    rstest.advanceTimersByTime(10_000);

    const lines = (yield* output.logLines).map(String);
    const events = yield* Effect.all(lines.map((line) => Schema.decodeEffect(LoggedEvent)(line)));
    const started = events.filter(({ event }) => event === 'runtime.process');
    expect(started).toHaveLength(1);
    expect(started[0]?.fields).toMatchObject({ units: ['catalog', 'tax'] });
    const summary = events.find(({ event }) => event === 'runtime.summary');
    expect(summary?.fields).toMatchObject({
      pools: [{ maxConnections: 10, peakUsed: 10, peakWaiting: 0, poolId: 1 }],
      poolsSeen: 1,
    });
    expect(summary?.fields['eventLoopP99Ms']).toBeDefined();
    const epoch = Math.round(performance.timeOrigin);
    expect(events.every((logged) => logged.pid === process.pid && logged.epoch === epoch)).toBe(true);
  }),
);

it('measures CPU since the last alert tick, not since the last summary', () => {
  const tick = createAlertWindow(0, { system: 0, user: 0 });
  tick(250, { system: 10_000, user: 200_000 });
  tick(500, { system: 40_000, user: 300_000 });
  expect(tick(1200, { system: 60_000, user: 900_000 })).toEqual({ windowCpuMs: 620, windowMs: 700 });
});

/** One representative record as Node's console prints it, which formats its arguments with `format`. */
const printedBy = Effect.fnUntraced(function* printedBy(loggers: readonly Logger.Logger<unknown, void>[]) {
  const output = yield* TestConsole.make;
  yield* Effect.logInfo('A governed Read was served', {
    failure: { _tag: 'OwnerRefused', code: 'owner_refused', reason: 'Jana Nováková' },
    moduleKey: 'commerce.catalog',
    readKey: 'commerce.catalog.search-source',
  }).pipe(
    Effect.annotateLogs({ correlationId: '00000000-0000-4000-8000-000000000000', process: 'owners' }),
    Effect.provideService(Logger.CurrentLoggers, new Set(loggers)),
    Effect.provideService(Console.Console, output),
  );
  return format(...(yield* output.logLines));
});

it.effect('prints a record of either logger on one line and still redacts its failure', () =>
  Effect.gen(function* singleLineRecords() {
    yield* startProcessObservability('owners');
    const plain = yield* printedBy([Logger.defaultLogger]);
    expect(plain).toContain('Jana');
    expect(plain).not.toContain('\n');
    const redacted = yield* printedBy(redactingRuntimeLoggers);
    expect(redacted).toContain("readKey: 'commerce.catalog.search-source'");
    expect(redacted).toContain('code=owner_refused');
    expect(redacted).not.toContain('Jana');
    expect(redacted).not.toContain('\n');
  }),
);
