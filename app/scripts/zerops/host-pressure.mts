import { Clock, Console, Effect, FileSystem, Schedule, Schema } from 'effect';

/*
 * What the machine under the processes was short of. When every process stalls at once with little CPU of its own, only
 * these counters tell a missing CPU, paging and a slow disk apart. All are totals since boot: two records are subtracted.
 */

/** `some avg10=0.00 … total=123`: microseconds in which at least one task (`some`) or every task (`full`) waited. */
const pressureTotal = (text: string, kind: 'full' | 'some') =>
  new RegExp(`^${kind} .*total=(?<total>\\d+)$`, 'mu').exec(text)?.groups?.['total'];
/** The number behind `name` in a file of `name value` lines. */
const counter = (text: string, name: string) =>
  new RegExp(`^${name} (?<value>\\d+)$`, 'mu').exec(text)?.groups?.['value'];
/** Time the hypervisor gave to another guest: the eighth number of the `cpu` line of `/proc/stat`, in ticks. */
const stolen = (text: string) => /^cpu +(?:\d+ ){7}(?<steal>\d+)/mu.exec(text)?.groups?.['steal'];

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
  const [cpu, io, memory, paging, quota, memoryInfo, processor] = yield* Effect.all(
    [
      read('/proc/pressure/cpu'),
      read('/proc/pressure/io'),
      read('/proc/pressure/memory'),
      read('/proc/vmstat'),
      read('/sys/fs/cgroup/cpu.stat'),
      read('/proc/meminfo'),
      read('/proc/stat'),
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
    memoryAvailableKb: /^MemAvailable: +(?<kilobytes>\d+) kB$/mu.exec(memoryInfo)?.groups?.['kilobytes'],
    memoryWaitedUs: pressureTotal(memory, 'some'),
    swappedInPages: counter(paging, 'pswpin'),
  };
  return Object.fromEntries(
    Object.entries(counters).flatMap(([name, value]) => (value === undefined ? [] : [[name, Number(value)] as const])),
  );
});

/** One record every 10 s, the window of the processes' own summaries, for as long as the host runs. */
export const reportHostPressure = Effect.gen(function* report() {
  const fields = yield* hostPressure();
  const record = { at: yield* Clock.currentTimeMillis, event: 'runtime.host' as const, fields };
  yield* Console.log(yield* Schema.encodeEffect(HostRecordJson)(record).pipe(Effect.orDie));
}).pipe(Effect.repeat(Schedule.spaced('10 seconds')), Effect.forkScoped);
