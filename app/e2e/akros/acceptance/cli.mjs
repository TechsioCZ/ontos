import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assess, filled, ingest, openLedger, plan, record, template, verifyCatalog, withBlood } from './ledger.mjs';
import { priority, render, summary } from './report.mjs';

const help = `AKROS · set AKROS_UAT to the private directory with source.md, catalog.json, release.json.
  check | report | gate                  validate, refresh report.html, or exit 1 on NO-GO
  queue [B2C|B2B] [prefix]               incomplete required rows, mismatches first
  show ID                                full card, slots, history and related IDs
  template ID@B2C@all                    print a build-bound blank JSON record
  record result.json                     append a completed record or array, refresh report
  ingest .e2e/report.json label note     import one diagnostic run, not acceptance credit
  history [ID]                           JSON lines for this and previous candidates`;
const dir = resolve(process.env.AKROS_UAT || process.cwd());
const file = (name) => resolve(dir, name);
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const print = (value) => console.log(JSON.stringify(value, null, 2));
function main([command, ...args]) {
  if (!command || ['help', '--help'].includes(command)) {
    console.log(help);
    return;
  }
  process.umask(0o077);
  const catalog = json(file('catalog.json'));
  verifyCatalog(catalog, readFileSync(file('source.md'), 'utf8'));
  const candidate = plan(catalog, json(file('release.json')));
  const ctx = existsSync(file('blood.json')) ? withBlood(candidate, json(file('blood.json'))) : candidate;
  const notes = existsSync(file('observations.json')) ? json(file('observations.json')) : [];
  assert(Array.isArray(notes), 'Expected an array of observations');
  for (const note of notes) {
    assert(
      filled(note.title) &&
        filled(note.text) &&
        Array.isArray(note.ids) &&
        note.ids.length &&
        note.ids.every((id) => Object.hasOwn(catalog.items, id)),
      'Invalid observation or unknown ID',
    );
    for (const [suite, name] of [
      ['scenarios', note.probe],
      ['parity', note.journey],
    ]) {
      if (name !== undefined)
        assert(
          filled(name) &&
            /^[a-z0-9-]+$/u.test(name) &&
            existsSync(new URL(`../${suite}/${name}.e2e.ts`, import.meta.url)),
          `Unknown ${suite} test: ${name}`,
        );
    }
    if (note.proof)
      assert(
        /^evidence\/[a-zA-Z0-9_./-]+$/u.test(note.proof) && !note.proof.includes('..') && existsSync(file(note.proof)),
        `Missing local evidence: ${note.proof}`,
      );
  }
  if (command === 'check') {
    console.log(
      `OK · ${ctx.rows.length} rows, ${ctx.slots.size} slots · ${ctx.key}. This is a structure check, not a release verdict.`,
    );
    if (ctx.blood) console.log(`Blood · ${Object.keys(ctx.blood.items).length} reference cards at ${ctx.blood.sha}`);
    return;
  }
  if (command === 'template') {
    print(template(ctx, args[0]));
    return;
  }
  const db = openLedger(file('ledger.sqlite'), ctx);
  try {
    if (command === 'record') {
      const entries = [].concat(json(args[0]));
      assert(entries.length, 'Empty batch');
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const entry of entries) record(db, ctx, entry);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } else if (command === 'ingest') ingest(db, json(args[0]), args[1], args[2]);
    const result = assess(db, ctx);
    if (['history', 'show'].includes(command)) {
      const [id] = args;
      if (id || command === 'show') assert(Object.hasOwn(catalog.items, id), `Unknown ID: ${id}`);
      const history = result.history.filter((entry) => !id || entry.id === id);
      if (command === 'history') for (const entry of history) console.log(JSON.stringify(entry));
      else
        print({
          row: result.rows.find((row) => row.id === id),
          blood: ctx.blood?.items[id] && { sha: ctx.blood.sha, ...ctx.blood.items[id] },
          related: result.rows.filter((row) => row.cases?.includes(id)).map((row) => row.id),
          missing: ctx.missing,
          observations: notes.filter((note) => note.ids.includes(id)),
          history,
        });
    } else if (command === 'queue') {
      const [domain, prefix = ''] = args;
      assert(!domain || ['B2C', 'B2B'].includes(domain), 'Domain must be B2C or B2B');
      for (const row of result.rows.sort((a, b) => priority(a) - priority(b) || a.line - b.line)) {
        if (!row.required || !row.id.startsWith(prefix)) continue;
        for (const [i, key] of row.keys.entries()) {
          if (row.statuses[i] === 'pass' || (domain && ctx.slots.get(key).domain !== domain)) continue;
          console.log([key, row.statuses[i], row.state ?? 'check', row.action ?? row.text].join('\t'));
        }
      }
    } else if (['report', 'record', 'ingest', 'gate'].includes(command)) {
      const temp = file(`.report-${process.pid}.tmp`);
      writeFileSync(temp, render(ctx, result, notes), { flag: 'wx' });
      renameSync(temp, file('report.html'));
      console.log(summary(ctx, result));
      if (command === 'gate' && !result.go) process.exitCode = 1;
    } else throw new Error(help);
  } finally {
    db.close();
  }
}
try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
