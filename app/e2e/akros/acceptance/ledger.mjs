import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const filled = (value) => typeof value === 'string' && value.trim().length > 0;
const unique = (values) =>
  Array.isArray(values) && values.length > 0 && values.every(filled) && new Set(values).size === values.length;
const requiredText = (row, fields, label) => {
  for (const field of fields) assert(filled(row[field]), `${label}: missing ${field}`);
};
const domains = ['B2C', 'B2B'];
const pending = (item) => item.scope !== 'required' || item.state === 'decision' || item.mode?.startsWith('O');
export const signoff = 'AC-29-06';
const validDate = (date) =>
  typeof date === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/u.test(date) &&
  Number.isFinite(Date.parse(date)) &&
  new Date(date).toISOString().slice(0, 10) === date;

// Validate the two independent source inventories. Links describe coverage, not inherited passes.
export function verifyCatalog(catalog, source) {
  const { items, sourceSha256, sha } = catalog;
  assert.equal(digest(source), sourceSha256, 'Source differs from the reviewed revision');
  assert.match(sha, /^[a-f0-9]{40}$/u);
  requiredText(catalog, ['revision', 'branch'], 'catalog');
  const expected = new Set();
  let section = 0;
  let index = 0;
  const lines = source.split(/\r?\n/u);
  for (const [i, line] of lines.entries()) {
    const title = /^## (\d+)\. /u.exec(line);
    if (title) {
      section = Number(title[1]);
      index = 0;
    }
    if (line.startsWith('- [ ]')) {
      const id = `AC-${String(section).padStart(2, '0')}-${String(++index).padStart(2, '0')}`;
      const row = items[id];
      assert.equal(row?.line, i + 1, id);
      assert.equal(row.text, line.slice(5).trim(), id);
      assert(!expected.has(id), `Duplicate ${id}`);
      expected.add(id);
    }
    if (/^\| [A-Z0-9]{3}-\d+ \|/u.test(line)) {
      const [id, mode, action, result] = line.slice(1, -1).trim().split(' | ');
      const row = items[id];
      assert.equal(row?.line, i + 1, id);
      assert.deepEqual([row.mode, row.action, row.expected], [mode, action, result], id);
      assert(!expected.has(id), `Duplicate ${id}`);
      expected.add(id);
    }
  }
  assert.deepEqual(new Set(Object.keys(items)), expected, 'Missing or unexpected catalog IDs');
  for (const id of [signoff, 'UAT-05', 'AC-27-01']) {
    assert.deepEqual(new Set(items[id]?.domains), new Set(domains), `Missing launch control for both domains: ${id}`);
  }
  if (catalog.revision === '0.4') {
    assert.equal(expected.size, 499);
    assert.equal(Object.keys(items).filter((id) => id.startsWith('AC-')).length, 231);
  }
  for (const [id, row] of Object.entries(items)) {
    assert(unique(row.domains) && row.domains.every((d) => domains.includes(d)), `${id}: domains`);
    if (id.startsWith('AC-')) {
      requiredText(row, ['text', 'section'], id);
      assert(
        Array.isArray(row.cases) &&
          new Set(row.cases).size === row.cases.length &&
          row.cases.every((c) => items[c]?.mode),
        `${id}: links`,
      );
      assert(typeof row.extra === 'string' && (row.cases.length || filled(row.extra)), `${id}: no procedure`);
      const later = /^AC-(07|12|13|14|21|28)-|^AC-16-0[45]$/u.test(id);
      assert.equal(row.scope, later ? 'later' : 'required', id);
    } else {
      requiredText(row, ['action', 'expected', 'mode', 'method', 'setup', 'proof', 'finding', 'coverage'], id);
      assert(['browser', 'agent', 'human', 'integration', 'calculation'].includes(row.method), id);
      assert(unique(row.steps), `${id}: steps`);
      assert(['partial', 'unknown', 'decision', 'mismatch'].includes(row.state), id);
      assert(
        Array.isArray(row.refs) &&
          Array.isArray(row.tests) &&
          [...row.refs, ...row.tests].every((ref) => /^app\/[^:]+:[1-9]\d*$/u.test(ref)),
        `${id}: evidence`,
      );
      if (['mismatch', 'partial'].includes(row.state)) assert(row.refs.length, `${id}: missing source`);
      const linked = Object.values(items).filter((other) => other.cases?.includes(id));
      const scope = linked.length && linked.every((other) => other.scope === 'later') ? 'later' : 'required';
      assert.equal(row.scope, { N: 'proposal', V: 'reference', R: 'postponed', P: scope, O: scope }[row.mode[0]], id);
    }
  }
}

// A second implementation supplies useful assertions, never results or changes to the candidate.
export function withBlood(ctx, blood) {
  assert.match(blood.sha, /^[a-f0-9]{40}$/u);
  const cases = ctx.rows.filter((row) => row.mode);
  assert.deepEqual(new Set(Object.keys(blood.items)), new Set(cases.map((row) => row.id)), 'Blood scenario IDs');
  for (const { id } of cases) {
    const item = blood.items[id];
    assert.deepEqual(Object.keys(item).sort(), ['reuse', 'tests'], `${id}: Blood reference fields`);
    requiredText(item, ['reuse'], id);
    assert(Array.isArray(item.tests) && new Set(item.tests).size === item.tests.length, `${id}: Blood assertions`);
    for (const ref of item.tests) {
      assert.match(ref, /^(?:[\w-]+\/)+[\w.-]+\.(?:blood|e2e\.ts):[1-9]\d*$/u, `${id}: Blood assertion path`);
    }
  }
  return { ...ctx, blood };
}

export function plan(catalog, release) {
  const { items } = catalog;
  const unresolved = [];
  const rows = [];
  const slots = new Map();
  const missing = [];
  const combinations = new Set(Object.keys(release.combinations));
  for (const id of Object.keys(release.decisions))
    assert(Object.hasOwn(items, id) && pending(items[id]), `Unexpected scope decision: ${id}`);
  for (const [id, item] of Object.entries(items)) {
    const decision = release.decisions[id];
    const required = item.scope === 'required' || decision?.outcome === 'include';
    if (pending(item)) {
      if (!decision?.outcome) unresolved.push(id);
      else {
        assert(
          decision.outcome === 'include' || (decision.outcome === 'defer' && !required),
          `${id}: invalid scope or mandatory waiver`,
        );
        requiredText(decision, ['reason', 'proof'], id);
      }
    }
    const keys = [];
    for (const domain of item.domains) {
      const pair = `${id}@${domain}`;
      combinations.delete(pair);
      const variants = Object.hasOwn(release.combinations, pair) ? release.combinations[pair] : ['all'];
      assert(unique(variants) && variants.every((name) => !name.includes('@')), `${pair}: combinations`);
      for (const variant of variants) {
        const key = `${pair}@${variant}`;
        slots.set(key, { id, domain, variant });
        keys.push(key);
      }
    }
    rows.push({ id, ...item, required, keys, decision });
  }
  assert.equal(combinations.size, 0, `Unknown combinations: ${[...combinations]}`);
  for (const f of [
    'environment',
    'web',
    'cms',
    'accountingPeriod',
    'currentSamplesProof',
    'orderDateProof',
    'fixtureRevision',
    'environmentProof',
    'scopeProof',
  ])
    if (!filled(release[f])) missing.push(f);
  for (const f of ['isolated', 'anonymized', 'mailCaptured', 'shippingOff', 'comgateSandbox'])
    if (release[f] !== true) missing.push(f);
  if (release.database !== 'AKROS_WMS_TEST') missing.push('AKROS_WMS_TEST');
  if (
    !validDate(release.copyDate) ||
    Date.parse(release.copyDate) > Date.now() ||
    (catalog.revision === '0.4' && release.copyDate < '2026-01-01')
  )
    missing.push('copyDate');
  const hosts = new Set();
  for (const d of domains) {
    const origin = release.origins[d];
    if (
      !URL.canParse(origin) ||
      new URL(origin).origin !== origin ||
      !origin.startsWith('https://') ||
      hosts.has(origin)
    )
      missing.push(d);
    hosts.add(origin);
  }
  // Whitespace and object key ordering are not new builds. Keep ordered steps and all evidence inputs.
  const snapshot = JSON.stringify({ catalog, release }, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
  return { catalog, release, snapshot, key: digest(snapshot), missing, unresolved, rows, slots };
}

export function template(ctx, key) {
  const slot = ctx.slots.get(key);
  assert(slot, `Unknown slot: ${key}`);
  return {
    candidate: ctx.key,
    ...slot,
    at: '',
    tester: '',
    device: '',
    inputs: '',
    actual: '',
    status: '',
    proof: '',
    defect: '',
    fix: '',
    ...(slot.id === signoff ? { akrosApproval: '', teamApproval: '' } : {}),
  };
}

export function openLedger(path, ctx) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS candidates(key TEXT PRIMARY KEY, snapshot TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS results(seq INTEGER PRIMARY KEY, candidate TEXT REFERENCES candidates(key), slot TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(candidate,slot,at)) STRICT;
    CREATE TABLE IF NOT EXISTS diagnostics(id TEXT PRIMARY KEY, started TEXT NOT NULL, body TEXT NOT NULL) STRICT;`);
  db.prepare('INSERT OR IGNORE INTO candidates VALUES (?,?)').run(ctx.key, ctx.snapshot);
  return db;
}

export function record(db, ctx, entry) {
  requiredText(
    entry,
    ['candidate', 'id', 'domain', 'variant', 'at', 'tester', 'device', 'inputs', 'actual', 'status', 'proof'],
    'result',
  );
  assert.equal(entry.candidate, ctx.key, 'Stale candidate: export a new template');
  const key = `${entry.id}@${entry.domain}@${entry.variant}`;
  const slot = ctx.slots.get(key);
  assert(
    slot && slot.id === entry.id && slot.domain === entry.domain && slot.variant === entry.variant,
    `Unknown slot: ${key}`,
  );
  assert(['pass', 'fail', 'blocked'].includes(entry.status), 'Expected pass, fail or blocked');
  assert(
    validDate(entry.at.slice(0, 10)) &&
      /^.{10}T\d\d:\d\d:\d\d(?:\.\d{1,3})?(Z|[+-]\d\d:\d\d)$/u.test(entry.at) &&
      Date.parse(entry.at) <= Date.now(),
    'Expected a timestamp with timezone, not in the future',
  );
  const at = new Date(entry.at).toISOString();
  if (entry.status === 'pass') {
    assert(!ctx.missing.length, `Unverified environment/scope: ${ctx.missing.join(', ')}`);
    const observedDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague' }).format(new Date(at));
    assert(observedDate >= ctx.release.copyDate, 'Result predates data copy');
    assert(!ctx.unresolved.includes(entry.id), 'Resolve this decision before passing');
    if (entry.id === signoff) {
      requiredText(entry, ['akrosApproval', 'teamApproval'], 'joint sign-off');
      const summary = assess(db, ctx);
      assert(
        !ctx.unresolved.length &&
          summary.rows.every((row) => !row.required || row.id === signoff || row.status === 'pass'),
        'Resolve all required checks before sign-off',
      );
      assert(
        summary.history.every((run) => run.candidate !== ctx.key || run.at <= at),
        'Sign-off predates results',
      );
    }
  }
  if (entry.status === 'fail') requiredText(entry, ['defect'], 'failure');
  db.prepare('INSERT INTO results(candidate,slot,at,body) VALUES(?,?,?,?)').run(
    ctx.key,
    key,
    at,
    JSON.stringify({ ...entry, at }),
  );
}

// A reporter result is never a UAT result. Only retain the allow-listed, non-customer fields.
export function ingest(db, report, label, note) {
  assert.equal(report.schemaVersion, 'report-1');
  const { run } = report;
  assert(run.project.id === 'akros-e2e' && filled(label) && filled(note), 'Expected AKROS e2e, label and context');
  const results = run.results
    .filter((r) => r.selected)
    .map((r) => ({
      file: r.file,
      line: r.source.line,
      title: r.titlePath.join(' / '),
      target: r.targetId,
      status: r.status,
      error: r.attempts.at(-1)?.error?.code ?? '',
    }));
  assert(results.length && results.length === run.summary.selected, 'Empty or incomplete selection');
  requiredText(run, ['id', 'startedAt', 'finishedAt'], 'diagnostic');
  const diagnostic = {
    label,
    note,
    id: run.id,
    started: run.startedAt,
    finished: run.finishedAt,
    source: run.vcs?.commit,
    dirty: run.vcs?.dirty,
    runner: run.runner.version,
    status: run.status,
    results,
  };
  db.prepare('INSERT INTO diagnostics VALUES(?,?,?)').run(run.id, run.startedAt, JSON.stringify(diagnostic));
}

const outcome = (statuses) => ['fail', 'blocked', 'unrun', 'pass'].find((s) => statuses.includes(s));

export function assess(db, ctx) {
  const history = db
    .prepare('SELECT slot,body FROM results ORDER BY at,seq')
    .all()
    .map((row) => ({ ...JSON.parse(row.body), slot: row.slot }));
  const signals = db
    .prepare('SELECT body FROM diagnostics ORDER BY started DESC')
    .all()
    .map((r) => JSON.parse(r.body));
  const latest = new Map();
  const approvals = ctx.rows.find((r) => r.id === signoff).keys;
  for (const entry of history) {
    if (entry.candidate !== ctx.key) continue;
    if (entry.id !== signoff) for (const key of approvals) latest.delete(key);
    latest.set(entry.slot, entry);
  }
  const rows = ctx.rows.map((row) => {
    const statuses = row.keys.map((k) => latest.get(k)?.status ?? 'unrun');
    const byDomain = Object.fromEntries(
      row.domains.map((domain) => [
        domain,
        outcome(statuses.filter((_, i) => ctx.slots.get(row.keys[i]).domain === domain)),
      ]),
    );
    return { ...row, status: outcome(statuses), statuses, byDomain };
  });
  const required = rows.filter((r) => r.required);
  const go =
    required.length > 0 && !ctx.missing.length && !ctx.unresolved.length && required.every((r) => r.status === 'pass');
  return { rows, history, signals, go };
}
