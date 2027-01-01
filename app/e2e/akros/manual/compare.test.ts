import assert from 'node:assert/strict';
import { test } from 'node:test';
import { associate, attribute, type Quote, type Span } from './compare.ts';
const traceId = (label: string) => Buffer.from(label).toString('hex').padStart(32, '0');
let nextId = 0;
const quote = (trace: string, duration: number, change: Partial<Quote> = {}): Quote => ({
  trace: traceId(trace),
  tag: 'desktop',
  label: 'B Add',
  duration,
  errors: [],
  ...change,
});
const span = (trace: string, kind: string, startMs: number, ms: number, change: Partial<Span> = {}): Span => ({
  trace: traceId(trace),
  sid: (++nextId).toString(16).padStart(16, '0'),
  span: kind,
  us: startMs * 1000,
  ms,
  service: 'stage.owners',
  pool_ms: 0,
  quote_route: 0,
  ...change,
});
const server = (trace: string, startMs: number, ms: number) =>
  span(trace, 'http.server', startMs, ms, { quote_route: 1 });
const IMPORTS = [
  { coverage: 'complete', us: 0, ms: 1000 },
  { us: 100_000, ms: 100 },
] as const;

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
  assert(row?.linked);
  assert.deepEqual([row.sqlMs, row.serverOnlyMs, row.uncoveredMs], [150, 450, 400]);
  assert.deepEqual([row.gateMs, row.longestDriverHandoffMs, row.sqlCalls, row.transactions], [30, 7, 2, 1]);
  assert.deepEqual(row.sqlByService, { 'stage.owners': { calls: 1, ms: 100 }, 'stage.app': { calls: 1, ms: 100 } });
});

test('exposure is an import active at the first server start, not an overlap', () => {
  const exposed = (start: number) => attribute([quote('t', 900)], [server('t', start, 800)], IMPORTS)[0]?.exposed;
  assert.deepEqual([99, 100, 199, 200].map(exposed), [false, true, true, false]);
});

test('no import is unknown unless the list is declared complete', () => {
  const exposed = (start: number, imports: Parameters<typeof attribute>[2]) =>
    attribute([quote('t', 900)], [server('t', start, 800)], imports)[0]?.exposed;
  const [complete, active] = IMPORTS;
  assert.deepEqual([exposed(150, [active]), exposed(500, [active]), exposed(500, [])], [true, null, null]);
  assert.deepEqual([exposed(500, [complete]), exposed(999, IMPORTS), exposed(1000, IMPORTS)], [false, false, null]);
  assert.throws(() => exposed(500, [{ ...complete, coverage: 'partial' }]), /Coverage/u);
  assert.throws(() => exposed(500, [{ us: Number.NaN, ms: 100 }]), /start time/u);
  assert.throws(() => exposed(500, [{ us: 0, ms: -1 }]), /duration/u);

  const quotes = [quote('a', 900), quote('b', 500)];
  const result = associate(attribute(quotes, [server('a', 150, 50), server('b', 500, 50)], [active]));
  assert.deepEqual([result.pairs, result.unknownPairs, result.switched.n], [1, 1, 0]);
  assert.deepEqual(result.warnings, ['pairs with unknown import exposure are left out', 'no pair switched exposure']);
  assert.throws(() => attribute([quote('a', 1), quote('a', 1)], [], IMPORTS), /listed twice/u);
});

test('only matched pairs that switched exposure are compared', () => {
  const cases: [string, string, number, number][] = [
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

test('export retries cannot multiply executions, and an ambiguous span is not usable', () => {
  const request = server('t', 0, 100);
  const exec = span('t', 'action', 5, 70, {
    operation: 'demo.merchandise.place-storefront-order',
    parent: request.sid,
  });
  const tx = span('t', 'sql.transaction', 10, 60, { parent: exec.sid });
  const price = span('t', 'Merchandise.quoteOrder', 15, 50, { parent: tx.sid });
  const sql = span('t', 'postgres', 20, 10, { parent: price.sid, phase: 'snapshot' });
  const other = span('x', 'postgres', 100, 1, { sid: sql.sid });
  const rows = [sql, other, tx, price, exec, request, { ...exec }, { ...sql }, server('t', 0, 100)];
  const [row] = attribute([quote('t', 100)], rows, []);
  assert(row?.linked);
  assert.equal(row.sqlCalls, 1);
  assert.equal(row.orderActions, 1);
  assert.equal(row.pricedActions, 1);
  assert.deepEqual(row.functions['Merchandise.quoteOrder'], { calls: 1, ms: 50, maxMs: 50 });
  assert.throws(() => attribute([quote('t', 100)], [...rows, { ...sql, ms: 50 }], []), /Conflicting/u);
});

test('a missing trace cannot join unlinked traffic or accept a zero identifier', () => {
  const missing = quote('x', 10, { trace: null });
  assert.equal(attribute([missing, missing], [server('x', 0, 10)], [])[0]?.linked, false);
  for (const trace of ['', '0'.repeat(32), 'not-an-id']) {
    assert.throws(() => attribute([missing], [{ ...server('x', 0, 10), trace }], []), /trace id/u);
  }
  assert.throws(() => attribute([quote('x', 1, { trace: '0'.repeat(32) })], [], []), /trace id/u);
  assert.throws(() => attribute([missing], [{ ...server('x', 0, 10), sid: '0'.repeat(16) }], []), /span id/u);
});

test('phase coverage excludes time with overlapping unknown work; routine and control counts are separate', () => {
  const rows = [
    server('q', 0, 100),
    span('q', 'postgres', 0, 10, { dbop: 'BEGIN' }),
    span('q', 'postgres', 10, 30, { routine: 'trust.lock_access_scope_fence', phase: 'routine_lock' }),
    span('q', 'postgres', 30, 20, { phase: 'arbitrary_private_text' }),
    span('q', 'postgres', 50, 10, { phase: 'scope' }),
    span('q', 'postgres', 60, 10, { routine: 'storefront_registry.read_current_storefront_application' }),
    span('q', 'Merchandise.quoteOrder', 10, 40),
  ];
  const [row] = attribute([quote('q', 100)], rows, []);
  assert(row?.linked);
  assert.deepEqual(row.sqlKinds, { control: 1, named: 2, other: 2 });
  assert.equal(row.phaseCoverage, 40 / 70);
  assert.deepEqual(row.sqlByPhase.unknown, { calls: 2, ms: 30 });
  assert.equal(row.pricedActions, 0);
  assert.equal(row.unattachedPricingCalls, 1);
  assert.equal(JSON.stringify(row).includes('arbitrary_private_text'), false);
});
