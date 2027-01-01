import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { union } from './compare.ts';
import type { LogRecord, RunInput } from './matched.ts';
import { matched, percentile, rowsOf, spread } from './matched.ts';

// Synthetic numbers only. Never paste a measured run here.
const run = (
  window: string | undefined,
  block: string,
  arm: string,
  at: number,
  times: readonly number[],
  client = 'desktop',
): RunInput => ({
  window,
  block,
  arm,
  rows: times.map((ms, index) => ({ client, cell: 'A08-add', at: at + index, ms: Math.abs(ms), ok: ms >= 0 })),
});
/** Both arms of one block. Windows lie 100 s apart; `first` names the arm that ran first. */
const pair = (
  index: number,
  a: readonly number[],
  b: readonly number[],
  { first = 'A', client = 'desktop' } = {},
): RunInput[] => {
  const at = index * 100_000;
  const later = at + 50_000;
  return [
    run(`w${index}`, '1', 'A', first === 'A' ? at : later, a, client),
    run(`w${index}`, '1', 'B', first === 'A' ? later : at, b, client),
  ];
};
/** One block per window in alternating order; `effects` are the B - A differences. A negative time is a failure. */
const blocks = (effects: readonly number[], control = 1000) =>
  effects.flatMap((effect, index) =>
    pair(index, [control], [control + effect], { first: index % 2 === 0 ? 'A' : 'B' }),
  );
const CONDITIONS = {
  imports: 'idle',
  renewals: 'unchanged',
  site: 'isolated',
  build: 'abc',
  replay: 'r1',
  backlog: 0,
  catalog: 350,
  cpu: 2,
  memory: 4096,
  warmup: 'warm',
  shopperRefreshes: 'live',
  revision: 1,
  seed: 7,
};
type Change = (item: RunInput, index: number) => NonNullable<RunInput['conditions']>;
const controlled = (runs: readonly RunInput[], change: Change = () => ({})) =>
  runs.map((item, index) => ({
    ...item,
    targetCost: item.arm === 'A' ? 0 : 500,
    conditions: { ...CONDITIONS, imports: item.arm === 'A' ? 'idle' : 'fixed', ...change(item, index) },
  }));
/** The first cell, which every comparison has. */
const first = (runs: readonly RunInput[]) => {
  const [cell] = matched(runs).cells;
  assert(cell);
  return cell;
};

test('the basic math', () => {
  assert.deepEqual(spread([4, 1, 3, 2]), { n: 4, median: 2.5, min: 1, max: 4 });
  assert.deepEqual(spread([Infinity, 1, Infinity]), { n: 3, median: Infinity, min: 1, max: Infinity });
  assert.deepEqual(spread([]), { n: 0 });
  assert.equal(percentile([4, 1, 3, 2], 0.75), 3);
  assert.equal(
    union([
      [20, 30],
      [0, 10],
      [2, 5],
      [8, 12],
    ]),
    22,
  );
});

test('windows are the sample', () => {
  const cell = first(blocks([100, 300, 200, 400]));
  assert.deepEqual(cell.effect, {
    n: 4,
    median: 250,
    min: 100,
    max: 400,
    coverage: 0.875,
    direction: 'B slower in every window',
  });
  assert.deepEqual(cell.orders, { AB: 2, BA: 2, overlap: 0 });
  assert.deepEqual(cell.problems, []);
  // Many actions in one window still weigh as one window.
  const busy = pair(9, Array<number>(50).fill(10), Array<number>(50).fill(9010));
  const heavy = first([...blocks([100, 300, 200]), ...busy]);
  assert.equal(heavy.effect.n, 4);
  assert.equal(heavy.effect.median, 250);
});

test('a weak design is named', () => {
  assert.deepEqual(first(blocks([100, -100])).problems, ['fewer than 3 windows']);
  assert.equal(first(blocks([100, -100])).effect.direction, 'mixed');
  assert.deepEqual(first(blocks([1, 2, 3])).problems, ['AB and BA not balanced']);
  const overlap = [run('w9', '1', 'A', 900_000, [1000]), run('w9', '1', 'B', 900_500, [1000])];
  assert.deepEqual(first([...blocks([1, 2, 3, 4]), ...overlap]).problems, ['arms overlap in time']);
  const short = first([...blocks([1, 2, 3, 4, 5]), ...pair(9, [1000, 1000], [1000], { first: 'B' })]);
  assert.deepEqual([short.unpaired, short.problems], [1, ['actions without a counterpart']]);
  assert.throws(() => matched([run('w', '1', 'A', 0, [1]), run('w', '1', 'A', 9, [1])]), /two runs/u);
  assert.throws(() => matched([run('w', '1', 'C', 0, [1])]), /arm/u);
  assert.throws(() => matched([run('w', '1', 'A', 0, [])]), /no timed action/u);
  assert.throws(() => matched([]), /No runs/u);
  assert.throws(() => matched([run(undefined, '1', 'A', 0, [1])]), /name/u);
});

test('a missing arm or a repeated window stops the comparison', () => {
  assert.throws(() => matched([...blocks([1, 2]), run('w9', '1', 'A', 900_000, [1000])]), /lacks one arm/u);
  const renamed = pair(0, [1000], [1001]).map((item) => ({ ...item, window: 'again' }));
  assert.throws(() => matched([...blocks([1, 2]), ...renamed]), /windows overlap/u);
});

test('only a complete controlled design is more than a pilot', () => {
  const runs = blocks([100, 300, 200, 400]);
  assert.deepEqual(matched(controlled(runs)).design, { factor: 'imports', A: 'idle', B: 'fixed', warnings: [] });
  assert.equal(first(controlled(runs)).claim, 'controlled comparison');
  assert.equal(first(controlled(blocks([100, 300]))).claim, 'descriptive pilot');

  const warned = (items: readonly RunInput[], expected: string[]) => {
    assert.deepEqual(matched(items).design.warnings, expected);
    const { claim, effect } = first(items);
    assert.equal(claim, 'descriptive pilot');
    assert.equal(effect.median, 250);
  };
  warned(runs, ['conditions not declared', 'target cost not measured']);
  warned(
    controlled(runs).map(({ conditions: { seed: _seed, ...conditions }, ...item }) => ({ ...item, conditions })),
    ['conditions not declared: seed'],
  );
  warned(
    controlled(runs, () => ({ imports: 'idle' })),
    ['the arms have the same conditions'],
  );
  warned(
    controlled(runs, () => ({ site: 'shared' })),
    ['the site is not isolated'],
  );
  const unmoved = 'target cost did not change the same way in every block';
  warned(
    controlled(runs).map((item) => ({ ...item, targetCost: 5 })),
    [unmoved],
  );
  warned(
    controlled(runs).map((item, index) => ({ ...item, targetCost: index === 1 ? 0 : item.targetCost + 1 })),
    [unmoved],
  );
});

test('contradicting conditions stop the comparison', () => {
  const runs = blocks([100, 300, 200, 400]);
  const rejects = (change: Change, message: RegExp) => assert.throws(() => matched(controlled(runs, change)), message);
  rejects(({ arm }) => ({ cpu: arm === 'A' ? 2 : 4 }), /differ in cpu/u);
  rejects(({ window }) => ({ catalog: window === 'w0' ? 1 : 2 }), /differ in catalog/u);
  rejects(({ arm = '' }) => ({ seed: arm }), /block differ in seed/u);
  rejects(({ arm = '' }) => ({ renewals: arm }), /more than one factor/u);
  rejects((_, index) => ({ imports: `level ${index}` }), /several imports/u);
  rejects(() => ({ cpu: Number.NaN }), /name/u);
  rejects(() => ({ weather: 'sunny' }), /known/u);
  rejects((_, index): ReturnType<Change> => (index === 0 ? { weather: 'sunny' } : {}), /known/u);
  // A revision may move on between blocks.
  assert.deepEqual(matched(controlled(runs, ({ window = '' }) => ({ revision: window }))).design.warnings, []);

  const [head, ...rest] = controlled(runs);
  assert(head);
  assert.throws(() => matched([{ ...head, conditions: undefined }, ...rest]), /declare no conditions/u);
  assert.throws(() => matched([{ ...head, conditions: { imports: 'idle' } }, ...rest]), /do not declare/u);
  assert.throws(() => matched([{ ...head, targetCost: undefined }, ...rest]), /no target cost/u);
  assert.throws(() => matched([{ ...head, targetCost: Infinity }, ...rest]), /finite/u);
});

test('a slow failure stays in the result', () => {
  const cell = first([...blocks([1, 2, 3, 4]), ...pair(9, [1000], [-30_000])]);
  assert.equal(cell.failedPairs, 1);
  assert.deepEqual([cell.B.n, cell.B.failures, cell.B.slowestFailedMs, cell.B.max], [5, 1, 30_000, null]);
  assert.equal(cell.effect.n, 4);
  assert(cell.problems.includes('failed actions'));
});

test('a percentile needs its own cell to be large enough', () => {
  const cellOf = (count: number, windows: number, client = 'desktop') => {
    const times = Array<number>(count).fill(5);
    return first(Array.from({ length: windows }, (_, index) => pair(index, times, times, { client })).flat()).A;
  };
  assert.equal(cellOf(7, 3).p75, 5);
  assert(!('p75' in cellOf(6, 3)));
  assert(!('p75' in cellOf(50, 2)));
  assert(!('p95' in cellOf(400, 3)));
  assert.equal(cellOf(67, 3, 'k6').p95, 5);
  assert(!('p95' in cellOf(66, 3, 'k6')));
  assert(!('p99' in cellOf(333, 3, 'k6')));
  assert.equal(cellOf(334, 3, 'k6').p99, 5);
});

test('clients are never mixed', () => {
  const both = [...pair(0, [1], [1]), ...pair(0, [9], [9], { client: 'mobile' })];
  assert.deepEqual(
    matched(both).cells.map(({ client, A }) => [client, A.median]),
    [
      ['desktop', 1],
      ['mobile', 9],
    ],
  );
});

test('browser and k6 output is read', () => {
  const at = '2027-01-01T00:00:00.000Z';
  const step = { schema: 'akros-shopper/1', type: 'step', layout: 'mobile', pass: 2, op: 'C04-press', at, ms: 90 };
  const call = { schema: 1, journey: 'B', action: 'quote-quantity', kind: 'api', at, ms: 40, ok: false, trace: 'x' };
  const rows = rowsOf([
    { schema: 'akros-shopper/1', type: 'run-start', at },
    { ...step, marks: { price: 50 }, outcome: 'shown' },
    { ...step, outcome: 'missed' },
    call,
    { schema: 1, journey: 'B', action: 'journey', at, requests: 9, ok: true },
  ]);
  assert.deepEqual(
    rows.map(({ client, cell, ms, ok }) => [client, cell, ms, ok]),
    [
      ['mobile', 'C04-press pass 2', 90, true],
      ['mobile', 'C04-press pass 2 price', 50, true],
      ['mobile', 'C04-press pass 2', 90, false],
      ['k6', 'B quote-quantity', 40, false],
    ],
  );
  assert.throws(() => rowsOf([{ ...call, action: 'https://x/?a=b' }]), /unexpected characters/u);
  assert.throws(() => rowsOf([{ ...call, ms: null }]), /duration/u);
});

test('the command rejects a copied or repeated file', (context) => {
  const folder = mkdtempSync(join(tmpdir(), 'akros-compare-'));
  context.after(() => rmSync(folder, { recursive: true }));
  const at = '2027-01-01T00:00:00.000Z';
  const call = { schema: 1, journey: 'B', action: 'quote', kind: 'api', at, ms: 40, ok: true };
  const compare = (b: LogRecord, fileB = 'b.ndjson') => {
    writeFileSync(join(folder, 'a.ndjson'), JSON.stringify(call));
    writeFileSync(join(folder, 'b.ndjson'), JSON.stringify(b));
    const runs = ['a.ndjson', fileB].map((file, index) => ({ file, window: 'w', block: '1', arm: 'AB'[index] }));
    writeFileSync(join(folder, 'runs.json'), JSON.stringify(runs));
    const script = fileURLToPath(new URL('compare.ts', import.meta.url));
    return spawnSync(process.execPath, [script, 'matched', join(folder, 'runs.json')], { encoding: 'utf8' });
  };
  const later = { ...call, at: '2027-01-01T00:01:00.000Z', ms: 50 };
  const result: ReturnType<typeof matched> = JSON.parse(compare(later).stdout);
  assert.equal(result.cells[0]?.effect.median, 10);
  assert.match(compare(call).stderr, /same content/u);
  assert.match(compare(later, 'a.ndjson').stderr, /listed twice/u);
});
