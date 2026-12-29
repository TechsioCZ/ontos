import { ok } from 'node:assert/strict';
import { hash } from 'node:crypto';
import path from 'node:path';

import { Schema } from 'effect';

export const PluginSettings = Schema.Record(Schema.String, Schema.Unknown);
const Mode = Schema.Literals(['focused', 'maximum']);
const severity = Schema.Record(Schema.String, Schema.Literals(['off', 'suggestion', 'warning', 'error']));
const settings = {
  diagnostics: Schema.optionalKey(Schema.Literal(true)),
  diagnosticSeverity: severity,
  ignoreEffectErrorsInTscExitCode: Schema.optionalKey(Schema.Literal(false)),
};
const pattern = Schema.String.check(Schema.isPattern(/\S/u));
const enabled = Schema.is(
  Schema.Struct({
    ...settings,
    diagnostics: Schema.Literal(true),
    name: Schema.Literal('@effect/language-service'),
    overrides: Schema.Array(
      Schema.Struct({
        exclude: Schema.optionalKey(Schema.Array(pattern)),
        include: Schema.NonEmptyArray(pattern),
        options: Schema.Struct(settings),
      }),
    ),
  }),
);

// Check ordinary builds before the audit overlay can conceal a weakened test override.
export const assertOrdinaryPolicy = (plugin: typeof PluginSettings.Type) => {
  ok(enabled(plugin), 'Expected enabled Effect diagnostics with valid severity overrides');
  const { diagnosticSeverity, overrides } = plugin;
  for (const rule of ['anyUnknownInErrorContext', 'strictEffectProvide', 'schemaSyncInEffect']) {
    ok(diagnosticSeverity[rule] === 'error', `Expected ${rule} to be an error`);
    for (const override of overrides) {
      const level = override.options.diagnosticSeverity[rule];
      ok(level === undefined || level === 'error', `Override weakens ${rule}`);
    }
  }
};

// Sorted category:name pairs from the reviewed @effect/tsgo diagnostics table, independent of prose and row order.
const inventoryDigest = '5db0cdaa4de0375bbe709df268cae082747de9d1d7076411cdfaca74ed07ca26';
const selectedRules = (mode: typeof Mode.Type, readme: string) => {
  const inventory: string[] = [];
  const selected: string[] = [];
  let category = '';
  for (const line of readme.split('\n')) {
    const heading = /<strong>(?<category>[^<]+)<\/strong>/u.exec(line)?.[1];
    if (heading !== undefined) {
      category = heading;
    }
    if (!line.includes('docs/rules/')) {
      continue;
    }
    const name = /<code>(?<rule>\w+)<\/code>/u.exec(line)?.[1];
    ok(
      name !== undefined && line.includes('<td>Deprecated:') === (name === 'preferSchemaOverJson'),
      'Unexpected Effect diagnostic row',
    );
    inventory.push(`${category}:${name}`);
    const focused = (category === 'Correctness' || category === 'Anti-pattern') && name !== 'unstableApiUsage';
    if (mode === 'maximum' ? name !== 'preferSchemaOverJson' : focused) {
      selected.push(name);
    }
  }
  ok(
    hash('sha256', inventory.toSorted().join('\n')) === inventoryDigest,
    'Review changed @effect/tsgo diagnostic inventory',
  );
  return Object.fromEntries(selected.map((name) => [name, 'error'] as const));
};

// In TS 7 an outDir also constrains the implicit rootDir, even when noEmit is true. Test and
// tooling projects import sibling sources; only emitters need a redirected declaration tree.
export const buildOutputs = (directory: string, noEmit: boolean) => {
  const tsBuildInfoFile = path.join(directory, 'build.tsbuildinfo');
  return noEmit ? { tsBuildInfoFile } : { outDir: path.join(directory, 'declarations'), tsBuildInfoFile };
};

export const auditOptions = (mode: typeof Mode.Type, plugin: typeof PluginSettings.Type, readme: string) => {
  // Refine in place: decoding with a stripping schema would silently lose unrelated compiler settings.
  ok(enabled(plugin), 'Expected enabled Effect diagnostics with valid severity overrides');
  const rules = selectedRules(mode, readme);
  const overrides = plugin.overrides.map((entry) => ({
    ...entry,
    options: { ...entry.options, diagnosticSeverity: { ...entry.options.diagnosticSeverity, ...rules } },
  }));
  const options = {
    allowJs: true,
    allowUnreachableCode: false,
    allowUnusedLabels: false,
    checkJs: true,
    noCheck: false,
    noUncheckedSideEffectImports: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    plugins: [{ ...plugin, diagnosticSeverity: { ...plugin.diagnosticSeverity, ...rules }, overrides }],
  };
  return mode === 'maximum' ? { ...options, skipLibCheck: false } : options;
};
