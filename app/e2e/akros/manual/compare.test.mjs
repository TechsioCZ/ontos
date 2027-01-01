import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { associate, attribute, matched, percentile, rowsOf, spread, union } from './compare.mjs';

// Synthetic numbers only. Never paste a measured run here.
const run = (window, block, arm, at, times, client = 'desktop') => ({
  window,
  block,
  arm,
  rows: times.map((ms, index) => ({ client, cell: 'A08-add', at: at + index, ms: Math.abs(ms), ok: ms >= 0 })),
});
/** Both arms of one block. Windows lie 100 s apart; `first` names the arm that ran first. */
const pair = (index, a, b, { first = 'A', client = 'desktop' } = {}) => {
  const at = index * 100_000;
  const later = at + 50_000;
  return [
    run(`w${index}`, '1', 'A', first === 'A' ? at : later, a, client),
    run(`w${index}`, '1', 'B', first === 'A' ? later : at, b, client),
  ];
};
/** One block per window in alternating order; `effects` are the B - A differences. A negative time is a failure. */
const blocks = (effects, control = 1000) =>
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
const controlled = (runs, change = () => ({})) =>
  runs.map((item, index) => ({
    ...item,
    targetCost: item.arm === 'A' ? 0 : 500,
    conditions: { ...CONDITIONS, imports: item.arm === 'A' ? 'idle' : 'fixed', ...change(item, index) },
  }));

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
  const [cell] = matched(blocks([100, 300, 200, 400])).cells;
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
  const busy = pair(9, Array(50).fill(10), Array(50).fill(9010));
  const [heavy] = matched([...blocks([100, 300, 200]), ...busy]).cells;
  assert.equal(heavy.effect.n, 4);
  assert.equal(heavy.effect.median, 250);
});

test('a weak design is named', () => {
  const first = (runs) => matched(runs).cells[0];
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
  const good = matched(controlled(runs));
  assert.deepEqual(good.design, { factor: 'imports', A: 'idle', B: 'fixed', warnings: [] });
  assert.equal(good.cells[0].claim, 'controlled comparison');
  assert.equal(matched(controlled(blocks([100, 300]))).cells[0].claim, 'descriptive pilot');

  const warned = (items, expected) => {
    const { design, cells } = matched(items);
    assert.deepEqual(design.warnings, expected);
    assert.equal(cells[0].claim, 'descriptive pilot');
    assert.equal(cells[0].effect.median, 250);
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
  const rejects = (change, message) => assert.throws(() => matched(controlled(runs, change)), message);
  rejects(({ arm }) => ({ cpu: arm === 'A' ? 2 : 4 }), /differ in cpu/u);
  rejects(({ window }) => ({ catalog: window === 'w0' ? 1 : 2 }), /differ in catalog/u);
  rejects(({ arm }) => ({ seed: arm }), /block differ in seed/u);
  rejects(({ arm }) => ({ renewals: arm }), /more than one factor/u);
  rejects((_, index) => ({ imports: `level ${index}` }), /several imports/u);
  rejects(() => ({ cpu: Number.NaN }), /name/u);
  rejects(() => ({ weather: 'sunny' }), /known/u);
  rejects((_, index) => (index === 0 ? { weather: 'sunny' } : {}), /known/u);
  // A revision may move on between blocks.
  assert.deepEqual(matched(controlled(runs, ({ window }) => ({ revision: window }))).design.warnings, []);

  const [head, ...rest] = controlled(runs);
  assert.throws(() => matched([{ ...head, conditions: undefined }, ...rest]), /declare no conditions/u);
  assert.throws(() => matched([{ ...head, conditions: { imports: 'idle' } }, ...rest]), /do not declare/u);
  assert.throws(() => matched([{ ...head, targetCost: undefined }, ...rest]), /no target cost/u);
  assert.throws(() => matched([{ ...head, targetCost: Infinity }, ...rest]), /finite/u);
});

test('a slow failure stays in the result', () => {
  const [cell] = matched([...blocks([1, 2, 3, 4]), ...pair(9, [1000], [-30_000])]).cells;
  assert.equal(cell.failedPairs, 1);
  assert.deepEqual([cell.B.n, cell.B.failures, cell.B.slowestFailedMs, cell.B.max], [5, 1, 30_000, null]);
  assert.equal(cell.effect.n, 4);
  assert(cell.problems.includes('failed actions'));
});

test('a percentile needs its own cell to be large enough', () => {
  const cellOf = (count, windows, client) =>
    matched(
      Array.from({ length: windows }, (_, index) =>
        pair(index, Array(count).fill(5), Array(count).fill(5), { client }),
      ).flat(),
    ).cells[0].A;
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

const quote = (trace, duration, change = {}) => ({
  trace,
  tag: 'desktop',
  label: 'B Add',
  duration,
  errors: [],
  ...change,
});
const span = (trace, kind, startMs, ms, change = {}) => ({
  trace,
  span: kind,
  us: startMs * 1000,
  ms,
  service: 'stage.owners',
  pool_ms: 0,
  quote_route: 0,
  ...change,
});
const server = (trace, startMs, ms) => span(trace, 'http.server', startMs, ms, { quote_route: 1 });
const IMPORTS = [
  { coverage: 'complete', us: 0, ms: 1000 },
  { us: 100_000, ms: 100 },
];

test('a quote is split without counting parallel work twice', () => {
  const [row] = attribute(
    [quote('t', 1000)],
    [
      server('t', 300, 600),
      span('t', 'http.server', 350, 200),
      span('t', 'sql.transaction', 400, 200, { pool_ms: 7 }),
      span('t', 'postgres', 400, 100, { pool_ms: 7 }),
      span('t', 'postgres', 450, 100, { service: 'stage.app' }),
      span('t', 'ModuleStateGate.recheckWrite', 700, 30),
      span('other', 'postgres', 0, 5000),
    ],
    IMPORTS,
  );
  assert.deepEqual([row.sqlMs, row.serverOnlyMs, row.uncoveredMs], [150, 450, 400]);
  assert.deepEqual([row.gateMs, row.longestPoolWaitMs, row.sqlCalls, row.transactions], [30, 7, 2, 1]);
  assert.deepEqual(row.sqlByService, { 'stage.owners': { calls: 1, ms: 100 }, 'stage.app': { calls: 1, ms: 100 } });
});

test('exposure is an import active at the first server start, not an overlap', () => {
  const exposed = (start) => attribute([quote('t', 900)], [server('t', start, 800)], IMPORTS)[0].exposed;
  assert.deepEqual([99, 100, 199, 200].map(exposed), [false, true, true, false]);
});

test('no import is unknown unless the list is declared complete', () => {
  const exposed = (start, imports) => attribute([quote('t', 900)], [server('t', start, 800)], imports)[0].exposed;
  const [complete, active] = IMPORTS;
  assert.deepEqual([exposed(150, [active]), exposed(500, [active]), exposed(500, [])], [true, null, null]);
  assert.deepEqual([exposed(500, [complete]), exposed(999, IMPORTS), exposed(1000, IMPORTS)], [false, false, null]);
  assert.throws(() => exposed(500, [{ ...complete, coverage: 'partial' }]), /Coverage/u);
  assert.throws(() => exposed(500, [{ ms: 100 }]), /start time/u);
  assert.throws(() => exposed(500, [{ us: 0, ms: null }]), /duration/u);

  const quotes = [quote('a', 900), quote('b', 500)];
  const result = associate(attribute(quotes, [server('a', 150, 50), server('b', 500, 50)], [active]));
  assert.deepEqual([result.pairs, result.unknownPairs, result.switched.n], [1, 1, 0]);
  assert.deepEqual(result.warnings, ['pairs with unknown import exposure are left out', 'no pair switched exposure']);
  assert.throws(() => attribute([quote('a', 1), quote('a', 1)], [], IMPORTS), /listed twice/u);
});

test('the command rejects a copied or repeated file', (context) => {
  const folder = mkdtempSync(join(tmpdir(), 'akros-compare-'));
  context.after(() => rmSync(folder, { recursive: true }));
  const at = '2027-01-01T00:00:00.000Z';
  const call = { schema: 1, journey: 'B', action: 'quote', kind: 'api', at, ms: 40, ok: true };
  const compare = (b, fileB = 'b.ndjson') => {
    writeFileSync(join(folder, 'a.ndjson'), JSON.stringify(call));
    writeFileSync(join(folder, 'b.ndjson'), JSON.stringify(b));
    const runs = ['a.ndjson', fileB].map((file, index) => ({ file, window: 'w', block: '1', arm: 'AB'[index] }));
    writeFileSync(join(folder, 'runs.json'), JSON.stringify(runs));
    const script = fileURLToPath(new URL('compare.mjs', import.meta.url));
    return spawnSync(process.execPath, [script, 'matched', join(folder, 'runs.json')], { encoding: 'utf8' });
  };
  const later = { ...call, at: '2027-01-01T00:01:00.000Z', ms: 50 };
  assert.equal(JSON.parse(compare(later).stdout).cells[0].effect.median, 10);
  assert.match(compare(call).stderr, /same content/u);
  assert.match(compare(later, 'a.ndjson').stderr, /listed twice/u);
});

test('only matched pairs that switched exposure are compared', () => {
  const cases = [
    ['a1', 'B Add', 900, 150],
    ['a2', 'B Add', 500, 500],
    ['b1', 'A Add', 400, 500],
    ['b2', 'A Add', 300, 150],
    ['c1', 'C Add', 9000, 500],
    ['c2', 'C Add', 100, 600],
    ['d1', 'C Lone', 9000, 150],
  ];
  const quotes = [...cases.map(([id, label, ms]) => quote(id, ms, { label })), quote('e1', 700, { label: 'C Lost' })];
  const spans = cases.map(([id, , , start]) => server(id, start, 50));
  const result = associate(attribute(quotes, spans, IMPORTS));
  assert.equal(result.claim, 'association only');
  assert.deepEqual([result.unlinked, result.unmatchedGroups, result.pairs], [1, 2, 3]);
  assert.deepEqual(result.switched, { n: 2, median: 150, min: -100, max: 400, slower: 1 });
  assert.equal(result.exposedLater, 0);
  const cluster = result.clusters.find((item) => item.cluster === 'desktop B');
  assert.deepEqual(cluster?.withoutIt, { n: 1, median: -100, min: -100, max: -100, slower: 0 });
});
