import { Clock, Console, Effect, FileSystem, Schedule, Schema } from 'effect';

/*
 * What the machine under the processes was short of. When every process stalls at once with little CPU of its own, only
 * these counters tell a missing CPU, paging and a slow disk apart. All are totals since boot: two records are subtracted.
 *
 * CPU and memory counters are this container's own. The disk waits are the whole machine's, other containers included:
 * the kernel keeps none per container here (a container 9 minutes old showed 35 minutes of them). Paging must come from
 * the cgroup for the same reason: `/proc/vmstat` counts every container, and its jumps were read as this one's.
 */

/** `some avg10=0.00 … total=123`: microseconds in which at least one task (`some`) or every task (`full`) waited. */
const pressureTotal = (text: string, kind: 'full' | 'some') =>
  new RegExp(`^${kind} .*total=(?<total>\\d+)$`, 'mu').exec(text)?.groups?.['total'];
/** The number behind `name` in a file of `name value` lines. */
const counter = (text: string, name: string) =>
  new RegExp(`^${name} (?<value>\\d+)$`, 'mu').exec(text)?.groups?.['value'];
/** Time the hypervisor gave to another guest: the eighth number of the `cpu` line of `/proc/stat`, in ticks. */
const stolen = (text: string) => /^cpu +(?:\d+ ){7}(?<steal>\d+)/mu.exec(text)?.groups?.['steal'];

/** `Name:   123 kB`, as `/proc/meminfo` and a process's `status` write it. */
const kilobytes = (text: string, name: string) =>
  new RegExp(`^${name}:\\s+(?<value>\\d+) kB$`, 'mu').exec(text)?.groups?.['value'];

/** The processes that hold the most memory of their own, by name and pid: what a full machine is full of. */
const LARGEST_PROCESSES = 10;
const largestProcesses = Effect.fnUntraced(function* largestProcesses(read: (file: string) => Effect.Effect<string>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const entries = yield* fileSystem.readDirectory('/proc').pipe(Effect.orElseSucceed(() => []));
  const processes = yield* Effect.forEach(
    entries.filter((entry) => /^\d+$/u.test(entry)),
    (pid) =>
      read(`/proc/${pid}/status`).pipe(
        Effect.map((status) => {
          const name = /^Name:\s+(?<name>\S+)/u.exec(status)?.groups?.['name'] ?? 'ended';
          return [`process.${name}.${pid}.ownKb`, Number(kilobytes(status, 'RssAnon') ?? 0)] as const;
        }),
      ),
    { concurrency: 8 },
  );
  return processes
    .filter(([, own]) => own > 0)
    .toSorted(([, left], [, right]) => right - left)
    .slice(0, LARGEST_PROCESSES);
});

const HostRecordJson = Schema.fromJsonString(
  Schema.Struct({
    at: Schema.Number,
    event: Schema.Literal('runtime.host'),
    fields: Schema.Record(Schema.String, Schema.Number),
  }),
);

export const hostPressure = Effect.fn('Zerops.hostPressure')(function* hostPressure() {
  const fileSystem = yield* FileSystem.FileSystem;
  // Not every kernel or container shows every file; its counters are then left out of the record.
  const read = (file: string) => fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ''));
  const [cpu, io, memory, paging, quota, memoryInfo, processor, memoryBrake, memoryEvents] = yield* Effect.all(
    [
      read('/proc/pressure/cpu'),
      read('/proc/pressure/io'),
      read('/proc/pressure/memory'),
      read('/sys/fs/cgroup/memory.stat'),
      read('/sys/fs/cgroup/cpu.stat'),
      read('/proc/meminfo'),
      read('/proc/stat'),
      read('/sys/fs/cgroup/memory.high'),
      read('/sys/fs/cgroup/memory.events'),
    ],
    { concurrency: 'unbounded' },
  );
  const counters = {
    cpuStolenTicks: stolen(processor),
    cpuThrottledUs: counter(quota, 'throttled_usec'),
    cpuWaitedUs: pressureTotal(cpu, 'some'),
    diskAllWaitedUs: pressureTotal(io, 'full'),
    diskWaitedUs: pressureTotal(io, 'some'),
    majorPageFaults: counter(paging, 'pgmajfault'),
    memoryAllWaitedUs: pressureTotal(memory, 'full'),
    memoryAvailableKb: kilobytes(memoryInfo, 'MemAvailable'),
    // Above this many bytes the kernel makes every allocating process wait; `max` is no such limit.
    memoryBrakeBytes: /^(?<bytes>\d+)$/mu.exec(memoryBrake)?.groups?.['bytes'],
    memoryBrakedTimes: counter(memoryEvents, 'high'),
    memoryCachedKb: kilobytes(memoryInfo, 'Cached'),
    memoryOfProcessesKb: kilobytes(memoryInfo, 'AnonPages'),
    // Files in a memory-backed file system count here, and no process owns them.
    memoryShmemKb: kilobytes(memoryInfo, 'Shmem'),
    memoryTotalKb: kilobytes(memoryInfo, 'MemTotal'),
    memoryWaitedUs: pressureTotal(memory, 'some'),
    // Pages of the processes' own memory that had been swapped out and were needed again.
    swappedInPages: counter(paging, 'workingset_refault_anon'),
  };
  return Object.fromEntries([
    ...Object.entries(counters).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, Number(value)] as const],
    ),
    ...(yield* largestProcesses(read)),
  ]);
});

/** One record every 10 s, the window of the processes' own summaries, for as long as the host runs. */
export const reportHostPressure = Effect.gen(function* report() {
  const fields = yield* hostPressure();
  const record = { at: yield* Clock.currentTimeMillis, event: 'runtime.host' as const, fields };
  yield* Console.log(yield* Schema.encodeEffect(HostRecordJson)(record).pipe(Effect.orDie));
}).pipe(Effect.repeat(Schedule.spaced('10 seconds')), Effect.forkScoped);
