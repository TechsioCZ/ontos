import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assess,
  digest,
  ingest,
  openLedger,
  plan,
  record,
  signoff,
  template,
  verifyCatalog,
  withBlood,
} from './ledger.mjs';
import { priority, render } from './report.mjs';

// Synthetic source and two-domain release. Never use a customer ledger in automated tests.
const both = ['B2C', 'B2B'];
const source = [
  '## 27. Prerequisites',
  '- [ ] Check the copy',
  '## 29. Launch',
  ...Array.from({ length: 6 }, (_, index) => `- [ ] Control ${index + 1}`),
  '| UAT-05 | P | Compare | Same |',
].join('\n');
const catalog = {
  revision: 'fixture',
  sha: 'a'.repeat(40),
  branch: 'test',
  sourceSha256: digest(source),
  items: {
    ...Object.fromEntries(
      source.split('\n').flatMap((line, index) => {
        if (!line.startsWith('- [ ]')) return [];
        const id = index === 1 ? 'AC-27-01' : `AC-29-0${index - 2}`;
        return [
          [
            id,
            {
              line: index + 1,
              domains: both,
              text: line.slice(6),
              section: 'Checks',
              extra: 'Compare',
              cases: ['UAT-05'],
              scope: 'required',
            },
          ],
        ];
      }),
    ),
    'UAT-05': {
      line: 10,
      domains: both,
      mode: 'P',
      action: 'Compare',
      expected: 'Same',
      method: 'agent',
      setup: 'Start',
      steps: ['Compare'],
      proof: 'Report',
      state: 'unknown',
      refs: [],
      tests: [],
      finding: 'Unknown',
      coverage: 'None',
      scope: 'required',
    },
  },
};
const release = {
  environment: 'qa',
  web: 'web-1',
  cms: 'cms-1',
  origins: { B2C: 'https://shop.example', B2B: 'https://b2b.example' },
  database: 'AKROS_WMS_TEST',
  copyDate: '2024-01-01',
  accountingPeriod: '2024',
  currentSamplesProof: 'comparison-1',
  orderDateProof: 'period-confirmation-1',
  fixtureRevision: 'v1',
  isolated: true,
  anonymized: true,
  mailCaptured: true,
  shippingOff: true,
  comgateSandbox: true,
  environmentProof: 'QA-1',
  scopeProof: 'Scope-1',
  decisions: {},
  combinations: { 'UAT-05@B2B': ['a', 'b'] },
};
const ctx = plan(catalog, release);
const regular = 'UAT-05@B2B@a';
const sign = (domain) => `${signoff}@${domain}@all`;
const run = (key, second = 1, context = ctx) => ({
  ...template(context, key),
  tester: 'QA',
  device: 'desktop',
  inputs: 'sample',
  actual: 'matched',
  at: `2024-01-02T10:00:${String(second).padStart(2, '0')}Z`,
  proof: 'private/record',
  status: 'pass',
});
const approval = (domain, second) => ({ ...run(sign(domain), second), akrosApproval: 'A', teamApproval: 'B' });
function ledger(t, context = ctx) {
  const db = openLedger(':memory:', context);
  t.after(() => db.close());
  return db;
}

test('a removed source row, changed expectation, invalid link or loss of one launch domain fails verification', () => {
  verifyCatalog(catalog, source);
  assert.throws(() => verifyCatalog(catalog, `${source}\n- [ ] New criterion`));
  for (const mutate of [
    (c) => delete c.items['AC-29-03'],
    (c) => {
      c.items['UAT-05'].expected = 'Changed';
    },
    (c) => {
      c.items['AC-27-01'].cases = ['UAT-09'];
    },
    (c) => {
      c.items[signoff].domains = ['B2C'];
    },
  ]) {
    const changed = structuredClone(catalog);
    mutate(changed);
    assert.throws(() => verifyCatalog(changed, source));
  }
});

test('sign-off requires every mandatory combination, both approvals, and fresh results on both domains', (t) => {
  const db = ledger(t);
  for (const key of ctx.slots.keys()) if (!key.startsWith(signoff) && key !== regular) record(db, ctx, run(key));
  assert.throws(() => record(db, ctx, approval('B2C', 2)), /required checks/);
  assert.equal(assess(db, ctx).rows.find((r) => r.id === 'UAT-05').status, 'unrun');
  record(db, ctx, run(regular, 3));
  assert.throws(() => record(db, ctx, run(sign('B2C'), 4)), /akrosApproval/);
  assert.throws(() => record(db, ctx, approval('B2B', 2)), /predates/);
  record(db, ctx, approval('B2C', 4));
  assert.equal(assess(db, ctx).go, false);
  record(db, ctx, approval('B2B', 4));
  assert.equal(assess(db, ctx).go, true);
  record(db, ctx, { ...run(regular, 4), status: 'fail', defect: 'QA-2' });
  assert.equal(assess(db, ctx).go, false);
  record(db, ctx, run(regular, 6));
  record(db, ctx, { ...run(regular, 5), status: 'blocked' });
  const current = assess(db, ctx);
  assert.equal(current.rows.find((r) => r.id === 'UAT-05').status, 'pass');
  assert.deepEqual(current.rows.find((r) => r.id === signoff).statuses, ['unrun', 'unrun']);
  assert.equal(current.history.filter((r) => r.slot === regular).length, 4);
  assert.equal(current.go, false);
  assert.throws(() => record(db, ctx, run(regular, 6)), /UNIQUE/);
});

test('environment, scope and release identity cannot be bypassed with a stale template or incomplete proof', (t) => {
  const db = ledger(t);
  record(db, ctx, run(regular));
  for (const edit of [
    { web: 'web-2' },
    { cms: 'cms-2' },
    { fixtureRevision: 'v2' },
    { scopeProof: 'Scope-2' },
    { combinations: {} },
  ]) {
    const candidate = plan(catalog, { ...release, ...edit });
    assert.throws(() => record(db, candidate, run(regular)), /Stale candidate/);
    const state = assess(db, candidate);
    assert.equal(state.history.length, 1);
    assert(state.rows.every((row) => row.status === 'unrun'));
  }
  for (const edit of [
    { isolated: false },
    { shippingOff: false },
    { comgateSandbox: false },
    { copyDate: '2024-02-31' },
    { currentSamplesProof: '' },
    { orderDateProof: '' },
    { environmentProof: '' },
    { origins: { B2C: 'https://same.example', B2B: 'https://same.example' } },
  ]) {
    const unsafe = plan(catalog, { ...release, ...edit });
    assert.throws(() => record(db, unsafe, run(regular, 3, unsafe)), /Unverified/);
  }
  for (const edit of [
    { status: 'fail' },
    { status: 'skipped' },
    { proof: ' ' },
    { domain: 'missing' },
    { at: '2024-02-31T12:00:00Z' },
    { at: '2023-10-01T10:00:00Z' },
  ]) {
    assert.throws(() => record(db, ctx, { ...run(regular, 2), ...edit }));
  }
  assert.throws(() => plan(catalog, { ...release, combinations: { 'UAT-05@B2B': [] } }), /combinations/);
  assert.throws(() => plan(catalog, { ...release, decisions: { 'AC-27-01': { outcome: 'defer' } } }), /Unexpected/);
  assert(plan({ ...catalog, revision: '0.4' }, { ...release, copyDate: '2025-12-31' }).missing.includes('copyDate'));
});

test('a blocked B2C prerequisite is not shown as a B2B blocker, and precedes dependent work', (t) => {
  const db = ledger(t);
  record(db, ctx, { ...run('UAT-05@B2C@all'), status: 'blocked' });
  record(db, ctx, { ...run('AC-27-01@B2C@all'), status: 'blocked' });
  record(db, ctx, run(regular));
  const state = assess(db, ctx);
  const first = state.rows.toSorted((a, b) => priority(a) - priority(b))[0];
  assert.equal(first.id, 'UAT-05');
  assert.equal(first.status, 'blocked');
  assert.deepEqual(first.byDomain, { B2C: 'blocked', B2B: 'unrun' });
  record(db, ctx, run('UAT-05@B2B@b'));
  const result = assess(db, ctx);
  assert.deepEqual(result.rows.find((row) => row.id === 'UAT-05').byDomain, { B2C: 'blocked', B2B: 'pass' });
  assert.match(render(ctx, result), /data-status="blocked" data-b2c="blocked" data-b2b="pass"/);
});

test('open mandatory expectations must be resolved, not waived; promoted proposals become required', (t) => {
  const draft = structuredClone(catalog);
  draft.items['UAT-05'].mode = 'O W01';
  draft.items['NEW-01'] = { ...draft.items['UAT-05'], mode: 'N', scope: 'proposal' };
  const unresolved = plan(draft, release);
  const db = ledger(t, unresolved);
  assert.throws(() => record(db, unresolved, run(regular, 1, unresolved)), /Resolve/);
  assert.throws(() => plan(draft, { ...release, decisions: { 'UAT-05': { outcome: 'defer' } } }), /waiver/);
  const accept = { outcome: 'include', reason: 'Agreed', proof: 'Decision' };
  const included = plan(draft, { ...release, decisions: { 'UAT-05': accept, 'NEW-01': accept } });
  assert.deepEqual(included.unresolved, []);
  assert.equal(included.rows.find((r) => r.id === 'NEW-01').required, true);
});

test('a green reporter run stays separate, excludes raw details and escapes user text in the report', (t) => {
  const db = ledger(t);
  const report = {
    schemaVersion: 'report-1',
    run: {
      id: 'run-1',
      project: { id: 'akros-e2e' },
      summary: { selected: 1 },
      runner: { version: 'test' },
      startedAt: '2024-01-02T09:00:00Z',
      finishedAt: '2024-01-02T09:00:01Z',
      results: [
        {
          selected: true,
          file: 'test.ts',
          source: { line: 1 },
          titlePath: ['UAT-05'],
          targetId: 'desktop',
          status: 'passed',
          attempts: [{ error: { message: 'do not retain' } }],
        },
      ],
    },
  };
  ingest(db, report, '<script>bad()</script>', 'No UAT credit');
  assert.throws(() => ingest(db, report, 'copy', 'duplicate'), /UNIQUE/);
  record(db, ctx, { ...run(regular), status: 'blocked', actual: '<img src=x>' });
  const state = assess(db, ctx);
  assert.equal(state.go, false);
  assert.equal(state.rows.find((r) => r.id === 'UAT-05').status, 'blocked');
  assert.doesNotMatch(JSON.stringify(state.signals), /do not retain/);
  const html = render(ctx, state);
  assert.doesNotMatch(html, /<script>bad|<img src=x>/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.match(html, /NO-GO/);
});

test('Blood assertions are a complete reference layer, not a build change or acceptance credit', (t) => {
  const db = ledger(t);
  const tests = ['server/least_order_tests.blood:39', 'tests/e2e/journeys/review.e2e.ts:13'];
  const reference = { sha: 'b'.repeat(40), items: { 'UAT-05': { tests, reuse: '<script>not a result</script>' } } };
  const annotated = withBlood(ctx, reference);
  assert.equal(annotated.key, ctx.key);
  assert.equal(annotated.snapshot, ctx.snapshot);
  assert.deepEqual(assess(db, annotated), assess(db, ctx));
  const html = render(annotated, assess(db, annotated), [
    { ids: ['UAT-05'], title: 'Boundary', text: 'Referral', journey: 'minimum' },
  ]);
  assert.match(html, /data-kind="case" data-evidence="blood-only"/);
  assert.match(html, /server\/least_order_tests.blood:39/);
  assert.match(html, /npm run run:parity -- parity\/minimum.e2e.ts/);
  assert.match(html, /&lt;script&gt;not a result/);
  assert.doesNotMatch(html, /<script>not a result/);
  assert.throws(() => withBlood(ctx, { ...reference, items: {} }), /scenario IDs/);
  assert.throws(() => withBlood(ctx, { ...reference, sha: 'main' }));
  for (const sample of [
    { reuse: '' },
    { tests: ['../receipt.blood:1'] },
    { tests: ['server/spec.blood:0'] },
    { tests: [tests[0], tests[0]] },
    { status: 'pass' },
  ]) {
    assert.throws(() =>
      withBlood(ctx, { ...reference, items: { 'UAT-05': { ...reference.items['UAT-05'], ...sample } } }),
    );
  }
});

test('the side by side grid keeps absent targets distinct from a pass and never merges runs', (t) => {
  const state = assess(ledger(t), ctx);
  const signal = (target, status) => ({
    started: '2024-01-02T09:00:00Z',
    label: 'matrix',
    note: 'diagnostic',
    results: [{ file: 'parity/a.e2e.ts', line: 9, target, status, title: '<A>' }],
  });
  state.signals = [signal('blood-mobile', 'passed'), signal('current-desktop', 'failed')];
  const html = render(ctx, state);
  const matrices = html.match(/<table class="comparison">.*?<\/table>/gsu);
  assert.equal(matrices.length, 2);
  assert.match(matrices[0], /&lt;A&gt;<\/td><td>—<\/td><td>—<\/td><td>—<\/td><td><span class="tag pass"/);
  assert.doesNotMatch(matrices[0], /tag fail/);
  assert.match(matrices[1], /tag fail/);
  assert.doesNotMatch(matrices[1], /tag pass/);
});
