/**
 * Emergency stop for a load run, proven on an inert target only. It sends no traffic, no signals and opens no network.
 *
 *   <sampler> | node manual/stop-monitor.mjs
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
];
const COUNTS = ['at', 'vus', 'inFlight', ...COUNTERS];
const PERCENTS = ['dbHeadroomPercent', 'generatorCpuPercent'];
export const FIELDS = Object.freeze(['target', 'healthy', ...COUNTS, ...PERCENTS]);

const tighten = (changes) => {
  for (const [name, value] of Object.entries(changes)) {
    const looser = name === 'minDbHeadroomPercent' ? value < LIMITS[name] : value > LIMITS[name];
    if (!Object.hasOwn(LIMITS, name) || !Number.isFinite(value) || value <= 0 || looser) {
      throw new Error(`Limit ${name} is unknown, invalid or looser than the hard cap.`);
    }
  }
  return { ...LIMITS, ...changes };
};

/** The sample, or null when a field is missing, unknown or not a plain measurement. */
const parse = (line) => {
  let sample;
  try {
    sample = JSON.parse(line);
  } catch {
    return null;
  }
  const valid =
    typeof sample === 'object' &&
    sample !== null &&
    Object.keys(sample).length === FIELDS.length &&
    FIELDS.every((name) => Object.hasOwn(sample, name)) &&
    typeof sample.target === 'string' &&
    typeof sample.healthy === 'boolean' &&
    COUNTS.every((name) => Number.isSafeInteger(sample[name]) && sample[name] >= 0) &&
    PERCENTS.every((name) => Number.isFinite(sample[name]) && sample[name] >= 0 && sample[name] <= 100) &&
    sample.errors <= sample.requests;
  return valid ? sample : null;
};

/**
 * @param {object} options
 * @param {(decision: object) => void} options.emit - Receives every decision.
 * @param {Partial<typeof LIMITS>} [options.limits] - Tighter limits.
 * @param {() => number} [options.wall] - Epoch milliseconds, compared with the sample's own time.
 * @param {() => number} [options.mono] - Steady milliseconds, for every duration.
 */
export const createMonitor = ({ emit, limits = {}, wall = Date.now, mono = () => performance.now() }) => {
  const caps = tighten(limits);
  const startedAt = mono();
  let heardAt = startedAt;
  let samples = 0;
  /** Accepted samples back to the last one that is at least a minute old. */
  let recent = [];
  /** Set once, never cleared. */
  let stopped = null;
  let idle = null;
  let result = null;

  const stop = (reason) => {
    if (stopped !== null) return;
    stopped = { reason, mono: mono(), wall: wall() };
    emit({ decision: 'stop', reason });
  };

  const end = (drained) => {
    if (result !== null) return;
    result = { clean: drained && PLANNED.has(stopped.reason), drained, reason: stopped.reason };
    emit({ decision: 'end', drained, reason: stopped.reason });
  };

  /** Why this sample cannot be trusted, or null. */
  const distrust = (sample) => {
    if (sample === null) return 'malformed-sample';
    if (sample.target !== 'inert') return 'target-not-inert';
    const age = wall() - sample.at;
    if (age > caps.sampleAgeMs) return 'stale-sample';
    if (age < -MAX_CLOCK_SKEW_MS) return 'clock-skew';
    const last = recent.at(-1);
    if (last === undefined) {
      return [...COUNTERS, 'vus', 'inFlight'].every((name) => sample[name] === 0) ? null : 'not-idle-at-start';
    }
    if (sample.at <= last.at) return 'repeated-sample';
    return COUNTERS.every((name) => sample[name] >= last[name]) ? null : 'counter-reset';
  };

  /** The safety limit this sample breaks, or null. `recent` already ends with it. */
  const breach = (sample) => {
    const base = recent[0];
    const errors = sample.errors - base.errors;
    const broken = [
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
    ].find(([, isBroken]) => isBroken);
    return broken === undefined ? null : broken[0];
  };

  /** Two samples taken after the stop, both idle, with no work started or sent between them. */
  const drain = (sample) => {
    if (sample.at <= stopped.wall) return;
    if (sample.vus > 0 || sample.inFlight > 0) {
      idle = null;
    } else if (idle !== null && idle.starts === sample.starts && idle.requests === sample.requests) {
      end(true);
    } else {
      idle = sample;
    }
  };

  /** Time limits; call it regularly, because silence brings no sample to react to. */
  const tick = () => {
    if (result !== null) return;
    const now = mono();
    if (stopped === null) {
      if (now - startedAt >= caps.durationMs) stop('duration-cap');
      else if (now - heardAt > caps.silenceMs) stop('samples-missing');
    } else if (now - stopped.mono > caps.drainMs) {
      end(false);
    }
  };

  const accept = (line) => {
    tick();
    if (result !== null) return;
    samples += 1;
    const sample = samples > caps.samples ? null : parse(line);
    const doubt = samples > caps.samples ? 'sample-cap' : distrust(sample);
    if (doubt !== null) {
      // Before the stop it is the reason to stop; after it, the drain can no longer be proven.
      if (stopped === null) stop(doubt);
      else end(false);
      return;
    }
    heardAt = mono();
    recent.push(sample);
    while (recent.length > 1 && recent[1].at <= sample.at - MINUTE_MS) recent.shift();
    const broken = breach(sample);
    if (stopped === null) {
      if (broken === null) emit({ decision: 'go', until: sample.at + caps.sampleAgeMs });
      else stop(broken);
      return;
    }
    if (broken !== null && PLANNED.has(stopped.reason)) {
      stopped.reason = broken;
    }
    drain(sample);
  };

  /** No sample can come any more. */
  const close = (reason = 'input-closed') => {
    stop(reason);
    end(false);
  };

  return { accept, close, stop, tick, result: () => result };
};

/**
 * Feeds a byte stream to a monitor until the run has ended.
 * @returns {{ stop: (reason: string) => void, done: Promise<{ clean: boolean, drained: boolean, reason: string }> }}
 */
export const watch = ({ input, tickMs = TICK_MS, ...options }) => {
  const monitor = createMonitor(options);
  const { promise: done, resolve } = Promise.withResolvers();
  let rest = '';

  const settle = () => {
    if (monitor.result() === null) return;
    clearInterval(timer);
    input.destroy();
    resolve(monitor.result());
  };
  const finish = (reason) => {
    monitor.close(reason);
    settle();
  };

  const timer = setInterval(() => {
    monitor.tick();
    settle();
  }, tickMs);
  input.on('data', (chunk) => {
    const lines = (rest + chunk.toString()).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      monitor.accept(line.length > MAX_LINE ? '' : line);
    }
    if (rest.length > MAX_LINE) finish('oversized-sample');
    else settle();
  });
  input.on('end', () => finish('input-closed'));
  input.on('error', () => finish('input-failed'));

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
