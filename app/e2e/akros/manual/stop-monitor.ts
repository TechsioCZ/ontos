/**
 * Emergency stop for a load run, proven on an inert target only. It sends no traffic, no signals and opens no network.
 *
 *   <sampler> | node manual/stop-monitor.ts
 *
 * stdin: one JSON sample per line (`FIELDS`), counters counted from the start of the run. The first sample must be idle.
 * stdout: one JSON decision per line.
 *   go    the injector may work until `until` and no longer; only the next fresh sample extends it
 *   stop  work ends now; `reason` is a fixed code
 *   end   `drained` says whether two fresh samples after the stop proved that nothing is running
 * A dead monitor, a dead sampler or a lost pipe therefore stops the run as well: nobody extends the permit.
 * Exit 0: ended by the operator (Ctrl-C) or the duration cap, and drained. Exit 1: anything else.
 * Samples are polled, so a cap can be overshot by one sampling interval: the injector needs its own caps too.
 */
import type { Readable } from 'node:stream';

/** Hard caps. A caller may only tighten them. */
export const LIMITS = Object.freeze({
  durationMs: 600_000,
  drainMs: 30_000,
  sampleAgeMs: 5000,
  silenceMs: 5000,
  samples: 3000,
  vus: 10,
  startsPerMinute: 6,
  requests: 1800,
  dryRuns: 500,
  evidenceBytes: 50_000_000,
  generatorCpuPercent: 80,
  minDbHeadroomPercent: 30,
});
type LimitName = keyof typeof LIMITS;
type Limits = Record<LimitName, number>;
export type LimitChanges = { readonly [Name in LimitName]?: number | undefined };

const MAX_LINE = 4096;
const MAX_CLOCK_SKEW_MS = 1000;
const MINUTE_MS = 60_000;
const ERROR_SHARE = 0.05;
const TICK_MS = 250;
const PLANNED = new Set(['operator', 'duration-cap']);

/** Must be zero at the start and may never fall. */
const COUNTERS = [
  'starts',
  'requests',
  'errors',
  'droppedStarts',
  'dryRuns',
  'evidenceBytes',
  'restarts',
  'wrongResults',
  'unexpectedWrites',
] as const;
const COUNTS = ['at', 'vus', 'inFlight', ...COUNTERS] as const;
const PERCENTS = ['dbHeadroomPercent', 'generatorCpuPercent'] as const;
export const FIELDS = Object.freeze(['target', 'healthy', ...COUNTS, ...PERCENTS]);

type Sample = Readonly<
  { target: string; healthy: boolean } & Record<(typeof COUNTS)[number] | (typeof PERCENTS)[number], number>
>;
export type Decision =
  | { readonly decision: 'go'; readonly until: number }
  | { readonly decision: 'stop'; readonly reason: string }
  | { readonly decision: 'end'; readonly drained: boolean; readonly reason: string };
export type Result = { readonly clean: boolean; readonly drained: boolean; readonly reason: string };
type Stop = { reason: string; readonly mono: number; readonly wall: number };

export type MonitorOptions = {
  /** Receives every decision. */
  readonly emit: (decision: Decision) => void;
  /** Tighter limits. */
  readonly limits?: LimitChanges | undefined;
  /** Epoch milliseconds, compared with the sample's own time. */
  readonly wall?: () => number;
  /** Steady milliseconds, for every duration. */
  readonly mono?: () => number;
};

const isLimitName = (name: string): name is LimitName => Object.hasOwn(LIMITS, name);

const isLooser = (name: LimitName, value: number): boolean =>
  name === 'minDbHeadroomPercent' ? value < LIMITS[name] : value > LIMITS[name];

const tighten = (changes: LimitChanges): Limits => {
  const caps: Limits = { ...LIMITS };
  for (const [name, value] of Object.entries(changes)) {
    if (!isLimitName(name) || value === undefined || !Number.isFinite(value) || value <= 0 || isLooser(name, value)) {
      throw new Error(`Limit ${name} is unknown, invalid or looser than the hard cap.`);
    }
    caps[name] = value;
  }
  return caps;
};

const isCount = (value: unknown): boolean => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isPercent = (value: unknown): boolean => typeof value === 'number' && value >= 0 && value <= 100;

/** Exactly the known fields, each a plain measurement. */
const isSample = (value: unknown): value is Sample => {
  if (typeof value !== 'object' || value === null) return false;
  const fields = new Map<string, unknown>(Object.entries(value));
  return (
    fields.size === FIELDS.length &&
    FIELDS.every((name) => fields.has(name)) &&
    typeof fields.get('target') === 'string' &&
    typeof fields.get('healthy') === 'boolean' &&
    COUNTS.every((name) => isCount(fields.get(name))) &&
    PERCENTS.every((name) => isPercent(fields.get(name)))
  );
};

/** The sample, or null when a field is missing, unknown or not a plain measurement. */
const parse = (line: string): Sample | null => {
  let sample: unknown;
  try {
    sample = JSON.parse(line);
  } catch {
    return null;
  }
  return isSample(sample) && sample.errors <= sample.requests ? sample : null;
};

export const createMonitor = ({
  emit,
  limits = {},
  wall = Date.now,
  mono = () => performance.now(),
}: MonitorOptions) => {
  const caps = tighten(limits);
  const startedAt = mono();
  let heardAt = startedAt;
  let samples = 0;
  /** Accepted samples back to the last one that is at least a minute old. */
  const recent: Sample[] = [];
  /** Set once, never cleared. */
  let stopped: Stop | null = null;
  let idle: Sample | null = null;
  let result: Result | null = null;

  /** The stop in force: the first one wins. */
  const halt = (reason: string): Stop => {
    if (stopped !== null) return stopped;
    const first: Stop = { reason, mono: mono(), wall: wall() };
    stopped = first;
    emit({ decision: 'stop', reason });
    return first;
  };
  const stop = (reason: string): void => {
    halt(reason);
  };

  const end = ({ reason }: Stop, drained: boolean): void => {
    if (result !== null) return;
    result = { clean: drained && PLANNED.has(reason), drained, reason };
    emit({ decision: 'end', drained, reason });
  };

  /** Why this sample cannot be trusted, or null. */
  const distrust = (sample: Sample): string | null => {
    if (sample.target !== 'inert') return 'target-not-inert';
    const age = wall() - sample.at;
    if (age > caps.sampleAgeMs) return 'stale-sample';
    if (age < -MAX_CLOCK_SKEW_MS) return 'clock-skew';
    const last = recent.at(-1);
    if (last === undefined) {
      return ([...COUNTERS, 'vus', 'inFlight'] as const).every((name) => sample[name] === 0)
        ? null
        : 'not-idle-at-start';
    }
    if (sample.at <= last.at) return 'repeated-sample';
    return COUNTERS.every((name) => sample[name] >= last[name]) ? null : 'counter-reset';
  };

  /** The next trusted sample, or the reason to distrust the line. */
  const judge = (line: string): Sample | string => {
    if (samples > caps.samples) return 'sample-cap';
    const sample = parse(line);
    return sample === null ? 'malformed-sample' : (distrust(sample) ?? sample);
  };

  /** The safety limit this sample breaks, or null. `base` is the start of its minute. */
  const breach = (sample: Sample, base: Sample): string | null => {
    const errors = sample.errors - base.errors;
    const checks: readonly (readonly [reason: string, isBroken: boolean])[] = [
      ['unhealthy', !sample.healthy],
      ['restart', sample.restarts > 0],
      ['wrong-result', sample.wrongResults > 0],
      ['unexpected-write', sample.unexpectedWrites > 0],
      ['db-headroom', sample.dbHeadroomPercent < caps.minDbHeadroomPercent],
      ['generator-cpu', sample.generatorCpuPercent > caps.generatorCpuPercent],
      ['dropped-starts', sample.droppedStarts > 0],
      ['error-share', errors > 0 && errors >= (sample.requests - base.requests) * ERROR_SHARE],
      ['vu-cap', sample.vus > caps.vus],
      ['start-rate-cap', sample.starts - base.starts > caps.startsPerMinute],
      ['request-cap', sample.requests >= caps.requests],
      ['dry-run-cap', sample.dryRuns >= caps.dryRuns],
      ['evidence-cap', sample.evidenceBytes >= caps.evidenceBytes],
    ];
    return checks.find(([, isBroken]) => isBroken)?.[0] ?? null;
  };

  /** Two samples taken after the stop, both idle, with no work started or sent between them. */
  const drain = (sample: Sample, since: Stop): void => {
    if (sample.at <= since.wall) return;
    if (sample.vus > 0 || sample.inFlight > 0) {
      idle = null;
    } else if (idle !== null && idle.starts === sample.starts && idle.requests === sample.requests) {
      end(since, true);
    } else {
      idle = sample;
    }
  };

  /** Time limits; call it regularly, because silence brings no sample to react to. */
  const tick = (): void => {
    if (result !== null) return;
    const now = mono();
    if (stopped === null) {
      if (now - startedAt >= caps.durationMs) stop('duration-cap');
      else if (now - heardAt > caps.silenceMs) stop('samples-missing');
    } else if (now - stopped.mono > caps.drainMs) {
      end(stopped, false);
    }
  };

  const accept = (line: string): void => {
    tick();
    if (result !== null) return;
    samples += 1;
    const sample = judge(line);
    if (typeof sample === 'string') {
      // Before the stop it is the reason to stop; after it, the drain can no longer be proven.
      if (stopped === null) stop(sample);
      else end(stopped, false);
      return;
    }
    heardAt = mono();
    recent.push(sample);
    while (recent[1] !== undefined && recent[1].at <= sample.at - MINUTE_MS) recent.shift();
    const broken = breach(sample, recent[0] ?? sample);
    if (stopped === null) {
      if (broken === null) emit({ decision: 'go', until: sample.at + caps.sampleAgeMs });
      else stop(broken);
      return;
    }
    if (broken !== null && PLANNED.has(stopped.reason)) {
      stopped.reason = broken;
    }
    drain(sample, stopped);
  };

  /** No sample can come any more. */
  const close = (reason = 'input-closed'): void => {
    end(halt(reason), false);
  };

  return { accept, close, stop, tick, result: (): Result | null => result };
};

/** Feeds a byte stream to a monitor until the run has ended. */
export const watch = ({
  input,
  tickMs = TICK_MS,
  ...options
}: MonitorOptions & { readonly input: Readable; readonly tickMs?: number }): {
  readonly stop: (reason: string) => void;
  readonly done: Promise<Result>;
} => {
  const monitor = createMonitor(options);
  const done = new Promise<Result>((resolve) => {
    let rest = '';

    const settle = (): void => {
      const result = monitor.result();
      if (result === null) return;
      clearInterval(timer);
      input.destroy();
      resolve(result);
    };
    const finish = (reason: string): void => {
      monitor.close(reason);
      settle();
    };

    const timer = setInterval(() => {
      monitor.tick();
      settle();
    }, tickMs);
    input.on('data', (chunk: Buffer | string) => {
      const lines = (rest + chunk.toString()).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        monitor.accept(line.length > MAX_LINE ? '' : line);
      }
      if (rest.length > MAX_LINE) finish('oversized-sample');
      else settle();
    });
    input.on('end', () => finish('input-closed'));
    input.on('error', () => finish('input-failed'));
  });

  return { done, stop: monitor.stop };
};

if (import.meta.main) {
  // Nobody can read a decision any more; the last permit runs out by itself.
  process.stdout.on('error', () => process.exit(1));
  const run = watch({
    input: process.stdin,
    emit: (decision) => process.stdout.write(`${JSON.stringify(decision)}\n`),
  });
  // A second Ctrl-C ends the process at once, which also lets the permit run out.
  process.once('SIGINT', () => run.stop('operator'));
  process.once('SIGTERM', () => run.stop('operator'));
  const { clean } = await run.done;
  process.exitCode = clean ? 0 : 1;
}
