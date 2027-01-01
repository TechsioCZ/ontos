import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { LogRecord } from './matched.ts';
import { matched, rowsOf } from './matched.ts';

// The record shapes of `browser.ts` and `k6-guest.ts` with synthetic numbers. Never paste a measured run here.
type Make = (at: number, ms: number) => readonly LogRecord[];
type Damage = (records: readonly LogRecord[]) => readonly LogRecord[];
type Test = (record: LogRecord) => boolean;
type Result = ReturnType<typeof matched>;

const utc = (ms: number) => new Date(Date.UTC(2027, 0, 1) + ms).toISOString();

const OPEN_CART = (quote: string) => ['cart', 'checkout-options', quote, 'recommendations'];
const CHECKOUT = ['delivery', 'quote-pickup-cash', 'address', 'review', 'quote-review'];
const K6_ACTIONS = {
  A: ['home', 'category', 'subcategory', 'product-2', 'product-2', 'variants', 'add']
    .concat(OPEN_CART('quote-cart'))
    .concat(CHECKOUT),
  B: ['direct-47', 'variants', 'add', ...OPEN_CART('quote-cart'), 'quote-quantity', ...OPEN_CART('quote-reload')]
    .concat(['direct-47', 'add-again', ...OPEN_CART('quote-cart-final')])
    .concat(CHECKOUT),
};
const isQuote = (action: string) => /^(?:add|quote-)/u.test(action);

/** One k6 run of the journeys A and B. */
function k6Run(at: number, ms: number): LogRecord[] {
  const plannedJourneys = Object.keys(K6_ACTIONS).join('');
  let clock = at;
  return Object.entries(K6_ACTIONS).flatMap(([journey, actions]) => {
    const startedAt = clock;
    const calls = actions.map((action) => {
      clock += 2000;
      return {
        schema: 1,
        journey,
        plannedJourneys,
        at: utc(clock),
        action,
        kind: isQuote(action) ? 'api' : 'rsc-as-document',
        method: isQuote(action) ? 'POST' : 'GET',
        status: 200,
        errorCode: null,
        connectMs: 0,
        ttfbMs: ms - 10,
        ms,
        protocol: 'HTTP/2.0',
        cache: null,
        trace: '0'.repeat(32),
        ok: true,
        failed: [],
      };
    });
    const quotes = actions.filter(isQuote).length;
    const end = { at: utc(startedAt), endedAt: utc(clock + 1000), action: 'journey' };
    return [...calls, { schema: 1, journey, ...end, requests: actions.length, quotes, ok: true }];
  });
}

const STEPS = [
  ...['home', 'category', 'subcategory', 'product-2', 'open-2', 'close-variant', 'back-to-list', 'revisit-2'],
  ...['reopen-2', 'add', 'cart-final', 'delivery', 'pickup-and-cash', 'address', 'address-input', 'review'],
].map((step, index) => `A${String(index + 1).padStart(2, '0')}-${step}`);

/** One browser run of journey A in two passes. */
function browserRun(at: number, ms: number): LogRecord[] {
  const run = `run-${at}`;
  let clock = at;
  const emit = (record: LogRecord): LogRecord => ({ schema: 'akros-shopper/1', run, ...record });
  const visits = [1, 2].flatMap((pass) => {
    const startedAt = clock;
    const write = (record: LogRecord) =>
      emit({ attempt: `${run}-A${pass}`, path: 'A', pass, layout: 'desktop', ...record });
    const steps = STEPS.map((op) => {
      clock += 2000;
      const marks: Record<string, number> = op.endsWith('product-2') ? { price: ms - 20 } : {};
      const times = { at: utc(clock), end: utc(clock + ms), ms };
      return write({ type: 'step', op, ...times, marks, outcome: 'shown', transition: 'same-document' });
    });
    clock += 3000;
    const now = utc(clock);
    return [
      write({ type: 'journey-start', at: utc(startedAt), browserCache: pass === 1 ? 'empty' : 'kept', position: 1 }),
      ...steps,
      write({ type: 'review', at: now, lines: 1, outcome: 'could be sent', quotes: 4, plannedQuotes: 4 }),
      write({ type: 'cleanup', at: now, end: now, outcome: 'empty', removed: 1 }),
      write({ type: 'journey-end', at: utc(startedAt), end: now, outcome: 'verified', findings: [], cartEmpty: true }),
    ];
  });
  return [
    emit({ type: 'run-start', at: utc(at), importRunning: null, layout: 'desktop', order: 'A', passes: 2 }),
    ...visits,
    emit({ type: 'run-end', at: utc(clock), outcome: 'verified' }),
  ];
}

const CONDITIONS = {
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
/** Four windows in alternating order, B 50 ms slower. `damage` changes the records of the last B run only. */
const design = (make: Make, damage: Damage = (records) => records) =>
  [0, 1, 2, 3].flatMap((index) =>
    ['A', 'B'].map((arm) => {
      const isFirst = (arm === 'A') === (index % 2 === 0);
      const records = make(index * 3_600_000 + (isFirst ? 0 : 1_200_000), arm === 'A' ? 100 : 150);
      return {
        window: `w${index}`,
        block: '1',
        arm,
        targetCost: arm === 'A' ? 0 : 500,
        conditions: { ...CONDITIONS, imports: arm === 'A' ? 'idle' : 'fixed' },
        records: index === 3 && arm === 'B' ? damage(records) : records,
      };
    }),
  );
const compare = (runs: ReturnType<typeof design>) =>
  matched(runs.map(({ records, ...run }) => ({ ...run, rows: rowsOf(records) })));
const claims = ({ cells }: Result) => [...new Set(cells.map(({ claim }) => claim))];
const cellOf = ({ cells }: Result, wanted: string) => {
  const found = cells.find(({ cell }) => cell === wanted);
  assert(found, wanted);
  return found;
};

/** Every cell is a pilot, the damaged run is named, and nothing else changes in the cell `early`. */
function assertDowngraded(make: Make, damage: Damage, problems: string[], early: string): Result {
  const result = compare(design(make, damage));
  assert.deepEqual(claims(result), ['descriptive pilot']);
  assert.deepEqual(result.design.warnings, ['some runs are incomplete or failed']);
  const cell = cellOf(result, early);
  assert.deepEqual(result.design.incomplete, [{ client: cell.client, window: 'w3', block: '1', arm: 'B', problems }]);
  assert.deepEqual([cell.effect.n, cell.effect.median, cell.problems], [4, 50, []]);
  return result;
}
const change =
  (isTarget: Test, changes: LogRecord): Damage =>
  (records) =>
    records.map((record) => (isTarget(record) ? { ...record, ...changes } : record));
const without =
  (isTarget: Test): Damage =>
  (records) =>
    records.filter((record) => !isTarget(record));
const isK6End =
  (journey: string): Test =>
  (record) =>
    record.journey === journey && record.action === 'journey';
const isVisitEnd: Test = ({ type, pass }) => type === 'journey-end' && pass === 2;

test('whole runs of both clients stay a controlled comparison', () => {
  for (const make of [k6Run, browserRun]) {
    const result = compare(design(make));
    assert.deepEqual(result.design, { factor: 'imports', A: 'idle', B: 'fixed', warnings: [] });
    assert.deepEqual(claims(result), ['controlled comparison']);
  }
});

test('a k6 run that stopped or failed a journey check is not controlled evidence', () => {
  const downgraded = (damage: Damage, problems: string[]) => assertDowngraded(k6Run, damage, problems, 'A home');
  downgraded(without(isK6End('B')), ['B did not finish']);
  downgraded(change(isK6End('B'), { ok: false, quotes: 9 }), ['B failed a check']);
  downgraded((records) => [...records, ...records.slice(-1)], ['B finished more than once']);
  downgraded(
    without(({ journey, action }) => journey === 'B' && action === 'quote-reload'),
    ['B lacks some of its requests'],
  );
  downgraded(
    without(({ journey, kind }) => journey === 'B' && kind !== undefined),
    ['B has no timed action', 'B lacks some of its requests'],
  );
});

test('a failed k6 request stays in the result with the actions it prevented', () => {
  const abort: Damage = (records) => {
    const index = records.findIndex(({ journey, action }) => journey === 'B' && action === 'quote-quantity');
    const failure = { ...records[index], status: 503, ms: 30_000, ok: false, failed: ['status 200'] };
    return [...records.slice(0, index), failure];
  };
  const result = assertDowngraded(k6Run, abort, ['B did not finish'], 'B add');
  const failed = cellOf(result, 'B quote-quantity');
  assert.deepEqual([failed.failedPairs, failed.B.failures], [1, 1]);
  assert.deepEqual([failed.B.slowestFailedMs, failed.B.max], [30_000, null]);
  assert.deepEqual(failed.problems, ['failed actions']);
  const prevented = cellOf(result, 'B quote-reload');
  assert.deepEqual([prevented.unpaired, prevented.A.n, prevented.B.n], [1, 4, 3]);
  assert.deepEqual(prevented.problems, ['actions without a counterpart']);
});

test('a k6 run must hold exactly the journeys it was asked for', () => {
  const downgraded = (damage: Damage, problems: string[]) => assertDowngraded(k6Run, damage, problems, 'A home');
  const isRequest: Test = ({ kind }) => kind !== undefined;
  // B was stopped before its first request ended, so it left no record at all.
  downgraded(
    without(({ journey }) => journey === 'B'),
    ['B has no timed action', 'B did not finish'],
  );
  downgraded(change(isRequest, { plannedJourneys: 'A' }), ['B was not planned']);
  downgraded(
    change(({ journey, kind }) => journey === 'B' && kind !== undefined, { plannedJourneys: 'BA' }),
    ['more than one run in the file'],
  );
  const unplanned = compare(design((at, ms) => change(isRequest, { plannedJourneys: undefined })(k6Run(at, ms))));
  assert.deepEqual(claims(unplanned), ['descriptive pilot']);
  assert.equal(unplanned.design.incomplete?.length, 8);
  assert.deepEqual(unplanned.design.incomplete?.[0]?.problems, ['no record of the planned journeys']);
});

test('runs that were asked for different journeys are not a controlled comparison', () => {
  const onlyA: Damage = (records) =>
    records.filter(({ journey }) => journey === 'A').map((record) => ({ ...record, plannedJourneys: 'A' }));
  const result = compare(design(k6Run, onlyA));
  assert.equal(result.design.incomplete, undefined);
  assert.deepEqual(result.design.warnings, ['the runs do not cover the same journeys']);
  assert.deepEqual(claims(result), ['descriptive pilot']);
});

test('a browser run that stopped or was not verified is not controlled evidence', () => {
  const downgraded = (damage: Damage, problems: string[]) =>
    assertDowngraded(browserRun, damage, problems, 'A01-home pass 1');
  const isRunEnd: Test = ({ type }) => type === 'run-end';
  downgraded(without(isRunEnd), ['the run did not finish']);
  downgraded(change(isRunEnd, { outcome: 'not verified' }), ['the run was not verified']);
  downgraded(without(isVisitEnd), ['A2 did not finish']);
  // Every step was shown; only the final record knows about the finding, the failed check or the full cart.
  downgraded(change(isVisitEnd, { outcome: 'findings', findings: ['focus did not return'] }), ['A2 failed a check']);
  downgraded(change(isVisitEnd, { outcome: 'check', what: 'the cart' }), ['A2 failed a check']);
  downgraded(change(isVisitEnd, { cartEmpty: false }), ['A2 failed a check']);
  // Planned in `run-start`, never begun.
  downgraded(
    without(({ pass }) => pass === 2),
    ['A2 has no timed action', 'A2 did not finish'],
  );
  downgraded(
    without(({ type }) => type === 'run-start'),
    ['no record of the planned journeys'],
  );
  downgraded(
    change(({ type }) => type === 'step', { run: 'other' }),
    ['more than one run in the file'],
  );
});

test('a failed browser step stays in the result with the steps it prevented', () => {
  const abort: Damage = (records) => {
    const index = records.findIndex(({ pass, op }) => pass === 2 && op === 'A10-add');
    const shown = records[index];
    assert(shown);
    const { marks: _marks, transition: _transition, ...step } = shown;
    const failure = { outcome: 'timeout', what: 'the cart took the goods' };
    return [
      ...records.slice(0, index),
      { ...step, ms: 30_000, ...failure },
      { ...records.find(isVisitEnd), ...failure },
      { ...records.at(-1), outcome: 'not verified' },
    ];
  };
  const problems = ['the run was not verified', 'A2 failed a check'];
  const result = assertDowngraded(browserRun, abort, problems, 'A10-add pass 1');
  const failed = cellOf(result, 'A10-add pass 2');
  assert.deepEqual([failed.failedPairs, failed.B.failures], [1, 1]);
  assert.equal(cellOf(result, 'A16-review pass 2').unpaired, 1);
});

test('the command downgrades a cut file and rejects an empty one', (context) => {
  const folder = mkdtempSync(join(tmpdir(), 'akros-compare-runs-'));
  context.after(() => rmSync(folder, { recursive: true }));
  const command = (make: Make, damage?: Damage) => {
    const runs = design(make, damage).map(({ records, ...run }, index) => {
      const file = `${index}.ndjson`;
      writeFileSync(join(folder, file), records.map((record) => `${JSON.stringify(record)}\n`).join(''));
      return { ...run, file };
    });
    writeFileSync(join(folder, 'runs.json'), JSON.stringify(runs));
    const script = fileURLToPath(new URL('compare.ts', import.meta.url));
    return spawnSync(process.execPath, [script, 'matched', join(folder, 'runs.json')], { encoding: 'utf8' });
  };
  for (const make of [k6Run, browserRun]) {
    const whole: Result = JSON.parse(command(make).stdout);
    assert.deepEqual(claims(whole), ['controlled comparison']);
    const cut: Result = JSON.parse(command(make, (records) => records.slice(0, -1)).stdout);
    assert.deepEqual(claims(cut), ['descriptive pilot']);
    assert.equal(cut.design.incomplete?.length, 1);
    const empty = command(make, () => []);
    assert.notEqual(empty.status, 0);
    assert.equal(empty.stdout, '');
    assert.match(empty.stderr, /no timed action/u);
  }
  // A browser that started and never acted.
  assert.match(command(browserRun, (records) => records.slice(0, 2)).stderr, /no timed action/u);
});
