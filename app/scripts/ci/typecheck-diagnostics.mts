import { ok } from 'node:assert/strict';
import path from 'node:path';

import { appRelative } from './typecheck-inventory.mts';

// A rename is a new file to the gate. Use Git's hunk sizes, not the number of '+' characters in the text.
export const addedLines = (diff: string) => {
  const added = new Map<string, Set<number>>();
  let lines: Set<number> | null = null;
  let header = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      lines = null;
      header = true;
    } else if (header && line.startsWith('+++ ')) {
      header = false;
      if (line !== '+++ /dev/null') {
        ok(line.startsWith('+++ b/'), `Unexpected diff path: ${line}`);
        lines = new Set<number>();
        added.set(appRelative(line.slice('+++ b/'.length).replace(/\t$/u, '')), lines);
      }
    } else if (line.startsWith('@@ ') && lines !== null) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(?<start>\d+)(?:,(?<count>\d+))? @@/u.exec(line);
      ok(hunk, `Invalid diff range: ${line}`);
      const start = Number(hunk[1]);
      const end = start + Number(hunk[2] ?? 1);
      for (let row = start; row < end; row += 1) {
        lines.add(row);
      }
    }
  }
  return added;
};

// Globally enforce resolution, stale directives, unreachable/partial control flow, floating effects,
// unsafe channel assertions and nested promises, even on lines outside the change.
const blocking = new Set([
  'TS2307',
  'TS2578',
  'TS7027',
  'TS7028',
  'TS7030',
  'TS377000',
  'TS377001',
  'TS377030',
  'TS377032',
  'TS377037',
  'anyUnknownInErrorContext',
  'strictEffectProvide',
  'schemaSyncInEffect',
  'TS377058',
  'TS377075',
  'TS377108',
  'classSelfMismatch',
  'duplicatePackage',
  'effectFnImplicitAny',
  'emptySchemaStructInTool',
  'errorPayloadShadowsName',
  'experimentalApiUsage',
  'floatingEffectInVitest',
  'genericEffectServices',
  'missingLayerContext',
  'missingStarInYieldEffectGen',
  'nonObjectEffectServiceType',
  'obsoleteMatchImport',
  'obsoleteSchemaImport',
  'outdatedApi',
  'overriddenSchemaConstructor',
  'schemaClassObjectLiteral',
  'schemaLiteralNonFinite',
  'schemaOpaqueInstanceMember',
  'catchUnfailableEffect',
  'effectGenUsesAdapter',
  'effectInVoidSuccess',
  'lazyPromiseInEffectSync',
  'leakingRequirements',
  'runEffectInsideEffect',
  'scopeInLayerEffect',
  'tryCatchInEffectGen',
]);
const reviewOnChange = new Set([
  'missingEffectContext',
  'missingEffectError',
  'missingReturnYieldStar',
  'effectInFailure',
  'returnEffectInGen',
  'layerMergeAllWithDependencies',
  'globalErrorInEffectCatch',
  'effectFnIife',
]);
const located = /^(?<file>.+)\((?<row>\d+),(?<column>\d+)\): (?:error|warning) (?<code>TS\d+): /u;
// Parser and project errors are not intentional type-level negative controls. The 1xxx range also
// contains semantic diagnostics (e.g. TS1064 on an invalid async type predicate), not just syntax.
const structural = /^TS(?:100[2359]|1010|1109|1128|113[156]|116[01]|138[12]|1700[28]|5\d{3}|605[39]|630[567]|6310)$/u;
const crash =
  /panicked at|^panic:|^fatal (?:runtime )?error:|^Unhandled case|^Segmentation fault|^(?:runtime: )?out of memory/iu;
const buildEvent = / - (?:Building project '(?<built>.+)'\.\.\.|Project '(?<cached>.+?)' is up to date)/u;

const isRegression = (code: string, rule: string, changed: boolean) =>
  blocking.has(code) || blocking.has(rule) || (changed && (!code.startsWith('TS377') || reviewOnChange.has(rule)));

export const diagnosticLedger = (input: {
  readonly changed: ReadonlyMap<string, ReadonlySet<number>>;
  readonly fixtures: ReadonlySet<string>;
  readonly maximum: boolean;
  readonly probe: string;
  readonly sources: ReadonlySet<string>;
}) => {
  const projects = new Set<string>();
  const sites = new Set<string>();
  const probe = new Set<string>();
  const totals = { dependencies: 0, effect: 0, fixtures: 0, typescript: 0 };
  const byRule = new Map<string, number>();
  const failures: string[] = [];
  const record = (line: string, match: RegExpExecArray) => {
    const [, location, row, column, code] = match;
    ok(location !== undefined && row !== undefined && column !== undefined && code !== undefined);
    const file = path.isAbsolute(location) ? path.relative('.', location) : path.normalize(location);
    if (file === input.probe) {
      probe.add(code);
      return;
    }
    const key = `${file}:${row}:${column}:${code}`;
    if (sites.has(key)) {
      return;
    }
    sites.add(key);
    if (structural.test(code)) {
      failures.push(line);
    }
    if (file.split('/').includes('node_modules')) {
      totals.dependencies += 1;
      return;
    }
    if (input.fixtures.has(file)) {
      totals.fixtures += 1;
      return;
    }
    const effect = code.startsWith('TS377');
    totals[effect ? 'effect' : 'typescript'] += 1;
    const rule = /effect\((?<name>\w+)\)/u.exec(line)?.[1] ?? code;
    byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
    const changed = input.changed.get(file)?.has(Number(row)) === true;
    const regression = isRegression(code, rule, changed);
    if (!structural.test(code) && (!input.sources.has(file) || (!input.maximum && regression))) {
      failures.push(line);
    }
  };
  const consume = (line: string) => {
    const match = located.exec(line);
    if (match) {
      record(line, match);
      return;
    }
    const progress = buildEvent.exec(line);
    const project = progress?.[1] ?? progress?.[2];
    if (project !== undefined) {
      projects.add(path.normalize(project));
    } else if (crash.test(line) || /^(?:error|warning) |^\S.*\): (?:error|warning) /u.test(line)) {
      failures.push(line);
    }
  };
  const finish = (exit: number, planned: readonly string[]) => {
    const missing = planned.filter((name) => !projects.has(name));
    if (missing.length > 0) {
      failures.push(`No compiler evidence for: ${missing.join(', ')}`);
    }
    // The control is compiled by the same build. Stock tsrs, a disabled plugin and truncated output must fail.
    if (exit !== 2 || !probe.has('TS2322') || !probe.has('TS377001') || probe.size !== 2) {
      failures.push(`Expected TypeScript and Effect control diagnostics; got ${[...probe].join(', ')} (exit ${exit})`);
    }
    return { byRule: [...byRule].toSorted((a, b) => b[1] - a[1]), failures, totals };
  };
  return { consume, finish };
};
