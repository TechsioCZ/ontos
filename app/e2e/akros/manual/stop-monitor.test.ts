import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMonitor, LIMITS, watch } from './stop-monitor.ts';
import type { Decision, LimitChanges } from './stop-monitor.ts';

const EPOCH = 1_800_000_000_000;
const IDLE = {
  target: 'inert',
  healthy: true,
  vus: 0,
  inFlight: 0,
  starts: 0,
  requests: 0,
  errors: 0,
  droppedStarts: 0,
  dryRuns: 0,
  evidenceBytes: 0,
  restarts: 0,
  wrongResults: 0,
  unexpectedWrites: 0,
  dbHeadroomPercent: 90,
  generatorCpuPercent: 5,
};

/** A monitor on a hand-moved clock. The "target" is only the numbers a test puts into a sample. */
const fixture = (limits?: LimitChanges) => {
  let now = 0;
  const decisions: Decision[] = [];
  const latest = (): Decision => {
    const decision = decisions.at(-1);
    assert.ok(decision);
    return decision;
  };
  const monitor = createMonitor({
    emit: (decision) => decisions.push(decision),
    limits,
    mono: () => now,
    wall: () => EPOCH + now,
  });
  const sample = (change: Readonly<Record<string, unknown>> = {}, afterMs = 1000): Decision => {
    now += afterMs;
    monitor.accept(JSON.stringify({ ...IDLE, at: EPOCH + now, ...change }));
    return latest();
  };
  const wait = (ms: number): Decision => {
    now += ms;
    monitor.tick();
    return latest();
  };
  return { decisions, monitor, sample, wait };
};
const stopFor = (reason: string): Decision => ({ decision: 'stop', reason });

test('a fresh healthy sample permits work only until it goes stale', () => {
  const { sample } = fixture();
  assert.deepEqual(sample(), { decision: 'go', until: EPOCH + 1000 + LIMITS.sampleAgeMs });
  assert.equal(sample({ requests: 30, starts: 1, vus: 1 }).decision, 'go');
});

test('hard caps can be tightened, never loosened', () => {
  assert.ok(Object.isFrozen(LIMITS));
  for (const limits of [
    { vus: LIMITS.vus + 1 },
    { minDbHeadroomPercent: 1 },
    { vus: Number.NaN },
    { vus: undefined },
    { silenceMs: 0 },
    { other: 1 },
  ]) {
    assert.throws(() => fixture(limits), /Limit/u);
  }
  const { sample } = fixture({ vus: 1 });
  sample();
  assert.deepEqual(sample({ vus: 2 }), stopFor('vu-cap'));
});

test('every broken limit stops the run', () => {
  const cases = {
    'db-headroom': { dbHeadroomPercent: LIMITS.minDbHeadroomPercent - 1 },
    'dropped-starts': { droppedStarts: 1 },
    'dry-run-cap': { dryRuns: LIMITS.dryRuns },
    'error-share': { errors: 5, requests: 100 },
    'evidence-cap': { evidenceBytes: LIMITS.evidenceBytes },
    'generator-cpu': { generatorCpuPercent: 81 },
    'request-cap': { requests: LIMITS.requests },
    restart: { restarts: 1 },
    'start-rate-cap': { starts: LIMITS.startsPerMinute + 1 },
    'unexpected-write': { unexpectedWrites: 1 },
    unhealthy: { healthy: false },
    'vu-cap': { vus: LIMITS.vus + 1 },
    'wrong-result': { wrongResults: 1 },
  };
  for (const [reason, change] of Object.entries(cases)) {
    const { sample } = fixture();
    sample();
    assert.deepEqual(sample(change), stopFor(reason));
  }
});

test('starts and errors are judged over the last minute', () => {
  const { sample } = fixture();
  sample();
  for (let step = 1; step <= 40; step += 1) {
    // Six starts a minute, for two minutes.
    assert.equal(sample({ requests: step * 10, starts: Math.floor(step / 3.4) }, 3000).decision, 'go');
  }
  // 9 of the last 200 requests are below 5 %. 12 are not, although they are only 3 % of the whole run.
  assert.equal(sample({ errors: 9, requests: 410, starts: 11 }, 3000).decision, 'go');
  assert.deepEqual(sample({ errors: 12, requests: 420, starts: 11 }, 3000), stopFor('error-share'));
});

test('a sample that cannot be trusted stops the run', () => {
  const cases = {
    'clock-skew': { at: EPOCH + 2000 + 1001 },
    'counter-reset': { starts: 0 },
    'malformed-sample': { vus: null },
    'repeated-sample': { at: EPOCH + 1000 },
    'stale-sample': { at: EPOCH + 2000 - LIMITS.sampleAgeMs - 1 },
    'target-not-inert': { target: 'https://shop.example' },
  };
  for (const [reason, change] of Object.entries(cases)) {
    const { monitor, sample, decisions } = fixture();
    sample({}, 0);
    sample({ starts: 1 });
    assert.deepEqual(sample({ starts: 1, ...change }), stopFor(reason), reason);
    assert.equal(monitor.result(), null);
    assert.equal(decisions.filter(({ decision }) => decision === 'stop').length, 1);
  }
});

test('missing, unknown and unreadable metrics are malformed', () => {
  const { healthy, ...withoutHealth } = { ...IDLE, at: EPOCH };
  assert.equal(healthy, true);
  for (const line of [
    '',
    'null',
    '[]',
    '{',
    JSON.stringify(withoutHealth),
    JSON.stringify({ ...IDLE, at: EPOCH, extra: 1 }),
    JSON.stringify({ ...IDLE, at: EPOCH, errors: 1 }),
    JSON.stringify({ ...IDLE, at: EPOCH, requests: -1 }),
    JSON.stringify({ ...IDLE, at: EPOCH, dbHeadroomPercent: '90' }),
  ]) {
    const { decisions, monitor } = fixture();
    monitor.accept(line);
    assert.deepEqual(decisions, [stopFor('malformed-sample')]);
  }
});

test('a run that is already moving is refused', () => {
  assert.deepEqual(fixture().sample({ vus: 1 }), stopFor('not-idle-at-start'));
});

test('silence stops the run, before the first sample too', () => {
  assert.deepEqual(fixture().wait(LIMITS.silenceMs + 1), stopFor('samples-missing'));
  const { sample, wait } = fixture();
  sample();
  assert.equal(wait(LIMITS.silenceMs).decision, 'go');
  assert.deepEqual(wait(1), stopFor('samples-missing'));
});

test('a late sample cannot hide a silence that no timer noticed', () => {
  const { decisions, sample } = fixture();
  sample();
  sample({}, LIMITS.silenceMs + 1);
  assert.deepEqual(decisions.at(-1), stopFor('samples-missing'));
});

test('duration and the number of samples are bounded', () => {
  const long = fixture({ durationMs: 3000 });
  long.sample();
  long.sample();
  assert.deepEqual(long.wait(1000), stopFor('duration-cap'));
  const many = fixture({ samples: 2 });
  many.sample();
  many.sample();
  assert.deepEqual(many.sample(), stopFor('sample-cap'));
});

test('the stop is final and the drain needs two idle samples without new work', () => {
  const { decisions, monitor, sample } = fixture();
  sample();
  sample({ inFlight: 1, requests: 5, starts: 1, vus: 1 });
  monitor.stop('operator');
  monitor.stop('unhealthy');
  sample({ inFlight: 1, requests: 5, starts: 1, vus: 1 });
  sample({ requests: 6, starts: 1 });
  sample({ requests: 7, starts: 1 });
  assert.equal(monitor.result(), null);
  sample({ requests: 7, starts: 1 });
  assert.deepEqual(monitor.result(), { clean: true, drained: true, reason: 'operator' });
  sample({ requests: 7, starts: 1 });
  assert.deepEqual(
    decisions.map(({ decision }) => decision),
    ['go', 'go', 'stop', 'end'],
  );
});

test('a drained run is clean only when its end was planned and nothing broke on the way out', () => {
  const broken = fixture();
  broken.sample();
  broken.sample({ healthy: false });
  broken.sample();
  broken.sample();
  assert.deepEqual(broken.monitor.result(), { clean: false, drained: true, reason: 'unhealthy' });

  const late = fixture();
  late.sample();
  late.monitor.stop('operator');
  late.sample({ wrongResults: 1 });
  late.sample({ wrongResults: 1 });
  assert.deepEqual(late.monitor.result(), { clean: false, drained: true, reason: 'wrong-result' });
});

test('a drain that is late or unreadable is not proven', () => {
  const late = fixture();
  late.sample();
  late.monitor.stop('operator');
  late.sample({ vus: 1 });
  late.wait(LIMITS.drainMs);
  assert.deepEqual(late.monitor.result(), { clean: false, drained: false, reason: 'operator' });

  const unreadable = fixture();
  unreadable.sample();
  unreadable.monitor.stop('operator');
  unreadable.monitor.accept('x');
  assert.equal(unreadable.monitor.result()?.drained, false);
});

test('a silent stream is stopped by the timer alone', async () => {
  const decisions: Decision[] = [];
  const run = watch({
    emit: (decision) => decisions.push(decision),
    input: new PassThrough(),
    limits: { drainMs: 20, silenceMs: 20 },
    tickMs: 5,
  });
  assert.deepEqual(await run.done, { clean: false, drained: false, reason: 'samples-missing' });
  assert.deepEqual(decisions[0], stopFor('samples-missing'));
});

test('an endless line is cut off', async () => {
  const input = new PassThrough();
  const run = watch({ emit: () => undefined, input });
  input.write('x'.repeat(5000));
  assert.equal((await run.done).reason, 'oversized-sample');
});

test('the command permits, stops when its input closes and repeats no input', { timeout: 20_000 }, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('stop-monitor.ts', import.meta.url))], {
    env: {},
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  const closed = new Promise<number | null>((resolve) => {
    child.on('close', resolve);
  });
  child.stdin.write(`${JSON.stringify({ ...IDLE, at: Date.now() })}\n`);
  child.stdin.end(`${JSON.stringify({ ...IDLE, at: Date.now() + 1, target: 'secret-host' })}\n`);
  assert.equal(await closed, 1);
  const [go, ...rest] = output
    .trim()
    .split('\n')
    .map((line): unknown => JSON.parse(line));
  assert.ok(typeof go === 'object' && go !== null && 'decision' in go);
  assert.equal(go.decision, 'go');
  assert.deepEqual(rest, [
    stopFor('target-not-inert'),
    { decision: 'end', drained: false, reason: 'target-not-inert' },
  ]);
  assert.doesNotMatch(output, /secret/u);
});
