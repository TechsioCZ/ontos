import { readFileSync } from 'node:fs';

import { expect, it } from 'effect-rstest';

import akros from '../../akros-storefront/tsconfig.json' with { type: 'json' };
import n1 from '../../n1-storefront/tsconfig.json' with { type: 'json' };
import oxlint from '../../tools/oxlint/effect-native/tsconfig.json' with { type: 'json' };
import browser from '../../e2e/akros/tsconfig.json' with { type: 'json' };
import baseConfig from '../../tsconfig.base.json' with { type: 'json' };
import { assertOrdinaryPolicy, auditOptions, buildOutputs } from '../ci/typecheck-policy.mts';

const readme = readFileSync(new URL('../../node_modules/@effect/tsgo/README.md', import.meta.url), 'utf-8');
const plugin = {
  diagnostics: true,
  diagnosticSeverity: { globalConsole: 'error', unstableApiUsage: 'off' },
  name: '@effect/language-service',
  overrides: [
    { exclude: ['**/strict/**'], include: ['**/tests/**'], options: { diagnosticSeverity: { floatingEffect: 'off' } } },
    { include: ['**/scripts/**'], options: { diagnosticSeverity: { unstableApiUsage: 'warning' } } },
  ],
  skipDisabledOptimization: true,
};

it('keeps strict Effect errors in projects with their own plugin list', () => {
  for (const project of [akros, n1, oxlint, browser]) {
    const plugins = project.compilerOptions.plugins.filter((entry) => entry.name === '@effect/language-service');
    expect(plugins).toHaveLength(1);
    for (const entry of plugins) {
      assertOrdinaryPolicy(entry);
    }
  }
});

it('requires ordinary errors in the checked-in base and every override before focused promotion', () => {
  const [ordinary] = baseConfig.compilerOptions.plugins;
  if (!ordinary) {
    throw new Error('Missing Effect plugin');
  }
  assertOrdinaryPolicy(ordinary);
  for (const rule of ['anyUnknownInErrorContext', 'strictEffectProvide', 'schemaSyncInEffect']) {
    const diagnosticSeverity = { ...ordinary.diagnosticSeverity, [rule]: 'warning' };
    expect(() => assertOrdinaryPolicy({ ...ordinary, diagnosticSeverity })).toThrow(rule);
    const overrides = [
      ...ordinary.overrides,
      { include: ['**/tests/**'], options: { diagnosticSeverity: { [rule]: 'off' } } },
    ];
    const weakened = { ...ordinary, overrides };
    expect(() => assertOrdinaryPolicy(weakened)).toThrow(rule);
    expect(
      auditOptions('maximum', weakened, readme).plugins[0]?.overrides.at(-1)?.options.diagnosticSeverity[rule],
    ).toBe('error');
  }
});

it('promotes only the 47 focused rules on an empty severity map', () => {
  const safetyTable = readme.slice(readme.indexOf('<strong>Correctness'), readme.indexOf('<strong>Effect-native'));
  const names = Array.from(safetyTable.matchAll(/<code>(?<rule>\w+)<\/code>/gu), ([, rule]) => {
    if (rule === undefined) {
      throw new Error('Missing rule');
    }
    return rule;
  });
  const active = names.filter((name) => name !== 'unstableApiUsage');
  expect(active).toHaveLength(47);
  const base = { ...plugin, diagnosticSeverity: {}, overrides: [] };
  expect(auditOptions('focused', base, readme).plugins).toEqual([
    { ...base, diagnosticSeverity: Object.fromEntries(active.map((name) => [name, 'error'])) },
  ]);
});

it('strengthens both scopes without replacing existing settings or mutating the source', () => {
  const original = structuredClone(plugin);
  const focused = auditOptions('focused', plugin, readme);
  expect(focused).not.toHaveProperty('skipLibCheck');
  expect(focused).toMatchObject({
    allowJs: true,
    allowUnreachableCode: false,
    allowUnusedLabels: false,
    checkJs: true,
    noCheck: false,
    noUncheckedSideEffectImports: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    plugins: [
      {
        ...plugin,
        diagnosticSeverity: { ...plugin.diagnosticSeverity, emptySchemaStructInTool: 'error' },
        overrides: [
          { ...plugin.overrides[0], options: { diagnosticSeverity: { floatingEffect: 'error' } } },
          { options: { diagnosticSeverity: { catchUnfailableEffect: 'error', unstableApiUsage: 'warning' } } },
        ],
      },
    ],
  });
  const maximum = auditOptions('maximum', plugin, readme);
  expect(maximum).toHaveProperty('skipLibCheck', false);
  const names = Array.from(readme.matchAll(/docs\/rules\/[^\n]+?<code>(?<rule>\w+)<\/code>/gu), ([, rule]) => {
    if (rule === undefined) {
      throw new Error('Missing rule');
    }
    return rule;
  });
  const active = names.filter((name) => name !== 'preferSchemaOverJson');
  expect(active).toHaveLength(159);
  const diagnosticSeverity = Object.fromEntries(active.map((name) => [name, 'error']));
  const overrides = plugin.overrides.map((entry) => ({ ...entry, options: { diagnosticSeverity } }));
  expect(maximum.plugins).toEqual([{ ...plugin, diagnosticSeverity, overrides }]);
  expect(plugin).toEqual(original);
});

it('rejects category and name drift even when the number of rules stays unchanged', () => {
  for (const change of ['<strong>Correctness</strong>', '<code>floatingEffect</code>', 'Deprecated:']) {
    expect(() => auditOptions('focused', plugin, readme.replaceAll(change, 'changed'))).toThrow();
  }
});

it('rejects disabled diagnostics and malformed overrides rather than silently dropping them', () => {
  for (const change of [
    { diagnostics: false },
    { ignoreEffectErrorsInTscExitCode: true },
    { overrides: {} },
    { overrides: [null] },
    { overrides: [{ include: ['**'], options: { diagnosticSeverity: [] } }] },
    { overrides: [{ include: ['**'], options: { diagnostics: false, diagnosticSeverity: {} } }] },
  ]) {
    expect(() => auditOptions('maximum', { ...plugin, ...change }, readme)).toThrow();
  }
});

it('isolates build state without constraining sibling imports in no-emit test projects', () => {
  const tsBuildInfoFile = 'cache/build.tsbuildinfo';
  expect(buildOutputs('cache', true)).toEqual({ tsBuildInfoFile });
  expect(buildOutputs('cache', false)).toEqual({ outDir: 'cache/declarations', tsBuildInfoFile });
});
