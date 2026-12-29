import { describe, expect, it } from 'effect-rstest';

import { addedLines, diagnosticLedger } from '../ci/typecheck-diagnostics.mts';

const sample = 'pkg/index.ts';
const fixture = 'rules/invalid/example.ts';
const control = 'control.ts';
const project = 'pkg/tsconfig.json';
const built = `10:22:30 AM - Building project '${project}'...`;
const typescript = `${control}(2,14): error TS2322: Wrong type`;
const effect = `${control}(3,1): error TS377001: Unused effect. effect(floatingEffect)`;
const proof = [built, typescript, effect];
const mismatch = `${sample}(2,10): error TS2322: Wrong type`;
const floating = `${sample}(1,1): error TS377001: Unused. effect(floatingEffect)`;
const inspect = (lines: readonly string[], maximum = false, exit = 2) => {
  const ledger = diagnosticLedger({
    changed: new Map([[sample, new Set([2])]]),
    fixtures: new Set([fixture]),
    maximum,
    probe: control,
    sources: new Set([sample, fixture]),
  });
  for (const line of lines) {
    ledger.consume(line);
  }
  return ledger.finish(exit, [project]);
};

describe('whole-repo gate', () => {
  it('handles additions, deletions, multiple hunks and header-like source lines', () => {
    const diff = [
      'diff --git a/app/a.ts b/app/a.ts',
      '--- a/app/a.ts',
      '+++ b/app/a.ts',
      '@@ -1 +1,2 @@',
      '+++ b/app/not-a-file',
      '+foo',
      '@@ -9 +10,0 @@',
      '@@ -12 +13 @@',
      'diff --git a/app/b.ts b/app/b.ts',
      '--- a/app/b.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
    ];
    expect(addedLines(diff.join('\n'))).toEqual(new Map([['a.ts', new Set([1, 2, 13])]]));
    expect(() => addedLines(`${diff.join('\n')}\ndiff --git a/x b/x\n+++ x`)).toThrow('Unexpected diff path');
  });

  it('blocks changed lines outside app without charging a same-named app file', () => {
    const file = 'ops/test.mjs';
    const changed = addedLines(`diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -0,0 +2 @@`);
    const ledger = diagnosticLedger({
      changed,
      fixtures: new Set(),
      maximum: false,
      probe: control,
      sources: new Set([file, `../${file}`]),
    });
    const error = mismatch.replace(sample, file);
    for (const line of [...proof, error, `../${error}`]) {
      ledger.consume(line);
    }
    expect(ledger.finish(2, [project]).failures).toEqual([`../${error}`]);
    expect(() => addedLines('diff --git a/x b/x\n+++ b/../x')).toThrow('Unexpected repository path');
  });

  it('requires both diagnostic controls, expected exit, and proof the whole graph ran', () => {
    for (const lines of [
      [built, typescript],
      [built, effect],
      [typescript, effect],
    ]) {
      expect(inspect(lines).failures).toHaveLength(1);
    }
    for (const exit of [0, 1, 3, 137]) {
      expect(inspect(proof, true, exit).failures).toHaveLength(1);
    }
    expect(inspect([`10:22:30 AM - Project '${project}' is up to date`, typescript, effect]).failures).toEqual([]);
  });

  it('counts unique sites, separating intentional fixtures and dependencies from live reports', () => {
    const result = inspect([
      ...proof,
      mismatch,
      `./${mismatch}`,
      `${fixture}(1,5): error TS1064: Invalid async type predicate`,
      'node_modules/lib/index.d.ts(3,5): error TS2307: Missing',
      floating,
    ]);
    expect(result.totals).toEqual({ dependencies: 1, effect: 1, fixtures: 1, typescript: 1 });
    expect(result.failures).toEqual([mismatch, floating]);
  });

  it('blocks reviewed rules globally and other high-signal errors on added lines, not old debt or the maximum survey', () => {
    const missing = `${sample}(2,4): error TS377013: Missing. effect(missingEffectContext)`;
    const rule = `${sample}(8,4): error TS377021: Invalid. effect(leakingRequirements)`;
    const lines = [...proof, mismatch, mismatch.replace('(2,', '(3,'), missing, rule, floating];
    expect(inspect(lines).failures).toEqual([mismatch, missing, rule, floating]);
    expect(inspect(lines, true).failures).toEqual([]);
  });

  it('blocks unchanged Effect sites by code or name while separating fixtures and dependencies', () => {
    const sites = Object.entries({
      TS377030: 'anyUnknownInErrorContext',
      TS377032: 'strictEffectProvide',
      TS377037: 'schemaSyncInEffect',
    }).flatMap(([code, name], index) => [
      `${sample}(8,4): error ${code}: Invalid`,
      `${sample}(9,${index + 1}): error TS377999: Invalid. effect(${name})`,
    ]);
    const lines = [
      ...proof,
      ...sites,
      ...sites.map((line) => line.replace(sample, fixture)),
      ...sites.map((line) => `node_modules/${line}`),
      `${sample}(10,1): error TS377013: Missing. effect(missingEffectContext)`,
    ];
    for (const maximum of [false, true]) {
      const result = inspect(lines, maximum);
      expect(result.failures).toEqual(maximum ? [] : sites);
      expect(result.totals).toEqual({ dependencies: 6, effect: 7, fixtures: 6, typescript: 0 });
    }
  });

  it('fails both modes on crashes, malformed diagnostics, unknown inputs, config and syntax failures', () => {
    const bad = [
      'thread worker panicked at x',
      'error TS18003: No inputs',
      'malformed): error X: unknown',
      'other.ts(1,1): error TS2345: Unknown source',
      `${fixture}(1,1): error TS1005: Expected ;`,
    ];
    for (const maximum of [true, false]) {
      expect(inspect([...proof, ...bad], maximum).failures).toEqual(bad);
    }
  });
});
