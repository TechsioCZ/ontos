import { expect, it } from 'effect-rstest';

import { runProductionOxlint } from './production-oxlint.mts';

// End-to-end checks of the production configuration through the Oxlint binary: the plugins load,
// the configuration enables their rules, and its path overrides apply. Rule behaviour itself is
// covered in-process by the RuleTester suites.
//
// Every assertion below reads one shared run. Loading each configured JavaScript plugin in a cold
// Oxlint process dominates the cost, the staged files below occupy disjoint paths, and each
// assertion selects its own files out of the report, so one run answers all three questions.

const constructorFactory = [
  'interface CustomerSchemaDependency {',
  '  readonly read: () => number;',
  '}',
  '',
  'export const makeCustomerSchema = (dependency: CustomerSchemaDependency) => dependency;',
  '',
].join('\n');
const constructorConsumer = "import { makeCustomerSchema } from './factory.ts';\n\nvoid makeCustomerSchema;\n";
const nodeTestImport = "import { test } from 'node:test';\ntest('example', () => {});\n";
const nativeApiCode = 'const runner = import(`node:test`); const assertion = require(`node:assert/strict`);\n';
const nativeImportCode = 'effect-native(no-unregistered-native-test-imports)';
const nativeToolingTest = 'scripts/native-api.test.mts';
const nativeToolingSpec = 'scripts/example.spec.mts';
const restrictedImportCode = 'eslint(no-restricted-imports)';
const applicationRunner = 'apps/demo/tests/runner.test.ts';
const e2eRunner = 'apps/demo/tests/e2e/runner.test.ts';
const storefrontVitest = 'akros-storefront/tests/runner.test.ts';
const storefrontRstest = 'n1-storefront/tests/runner.test.ts';
const restrictedRunner = "import { test } from '@rstest/core';\n\nvoid test;\n";

const source = 'apps/demo/src/check.ts';
const serviceConsumer = 'apps/demo/src/services/consumer.ts';
const testingConsumer = 'packages/core-runtime/src/testing/consumer.ts';
const applicationTest = 'apps/demo/tests/y.test.ts';
const e2eTest = 'apps/demo/tests/e2e/y.test.ts';
const handlers = 'apps/demo/src/handlers.ts';
const discardedAssignment = 'apps/demo/src/discarded-assignment.ts';
const observedValues = 'apps/demo/src/observed-values.ts';
const orderedProperties = 'apps/demo/src/ordered-properties.ts';
const unorderedProperties = 'apps/demo/src/unordered-properties.ts';
const componentStyle = 'apps/demo/src/named-component.tsx';
const chainedPromise = 'apps/demo/src/chained-promise.ts';
const wildcardExport = 'apps/demo/src/exports.ts';
const nestedConditional = 'apps/demo/src/nested-conditional.ts';
const developmentAdapter = 'packages/shared-contracts/tooling/modern-config.ts';
const neighboringLibrary = 'packages/shared-contracts/tooling/library.ts';
const nestedLookalike = 'packages/unrelated/packages/shared-contracts/tooling/modern-config.ts';
const scaffoldEntry = 'scripts/scaffolding/action-http/scaffold.mts';
const scaffoldNeighbor = 'apps/demo/src/load.ts';
const computedModule = "export const load = (source: string) => import(new URL('file://' + source).href);";
const adapterPrimitives = [
  "import { Cause, Effect } from 'effect';",
  'export const execute = Effect.runCallback;',
  'export const provide = Effect.provide;',
  'export const forward = Cause.squash;',
].join('\n');

const validRoutes = [
  'apps/shell-super-app/src/routes/[lang]/$.tsx',
  'apps/shell-super-app/src/routes/[lang]/$.data.ts',
  'apps/shell-super-app/src/routes/[lang]/$.data.client.ts',
  'apps/shell-super-app/src/routes/[lang]/modules/[moduleId]/page.data.client.ts',
];
const invalidRoutes = [
  'apps/another-owner/src/routes/[lang]/$.tsx',
  'apps/shell-super-app/src/routes/[lang]/$rogue.tsx',
  'apps/shell-super-app/src/routes/[lang]/$.custom.ts',
  'apps/shell-super-app/src/routes/[lang]/page.data.custom.ts',
  'apps/another-owner/src/$.tsx',
];
const routes: readonly string[] = [...validRoutes, ...invalidRoutes];

// Property keys that name domain vocabulary must not be read as function names.
const domainVocabulary = [
  "import { Match } from 'effect';",
  '',
  "type Event = { readonly _tag: 'OrderPlaced' } | { readonly _tag: 'OrderShipped' };",
  "type Row = { readonly kind: 'order_placed' } | { readonly kind: 'order_shipped' };",
  '',
  'export const describeEvent = Match.type<Event>().pipe(',
  '  Match.tags({',
  "    OrderPlaced: () => 'placed',",
  "    OrderShipped: () => 'shipped',",
  '  }),',
  '  Match.exhaustive,',
  ');',
  '',
  "export const describeRow = Match.type<Row>().pipe(Match.discriminatorsExhaustive('kind')({",
  "  order_placed: () => 'placed',",
  "  order_shipped: () => 'shipped',",
  '}));',
  '',
  '// A sibling SonarJS rule proves the plugin ran on this file.',
  'export const duplicated = (flag: boolean) => (flag ? describeEvent : describeEvent);',
  '',
].join('\n');

// Listed as pairs rather than an object literal so a duplicated path shortens the staged record
// without shortening this list, which the file-count assertion then reports.
const staged: readonly (readonly [string, string])[] = [
  [source, 'export const check = (value: unknown) => value instanceof Error;\n'],
  ['apps/demo/src/services/factory.ts', constructorFactory],
  [serviceConsumer, constructorConsumer],
  ['packages/core-runtime/src/testing/factory.ts', constructorFactory],
  [testingConsumer, constructorConsumer],
  [applicationTest, nodeTestImport],
  [e2eTest, nodeTestImport],
  [nativeToolingTest, nativeApiCode],
  [nativeToolingSpec, nativeApiCode],
  [applicationRunner, restrictedRunner],
  [e2eRunner, restrictedRunner],
  [storefrontVitest, "import { test } from 'vitest';\n\nvoid test;\n"],
  [storefrontRstest, restrictedRunner],
  [handlers, domainVocabulary],
  [discardedAssignment, 'export const read = () => { let value = 1; value = 2; return value; };\n'],
  [
    observedValues,
    'export const read = () => { let value = 1; const first = value; value = 2; return [first, value]; };\n',
  ],
  [
    orderedProperties,
    "export const grant = (audience: string) => ({ assertion: 'signed', audience, expiresAt: 1 });\n",
  ],
  [
    unorderedProperties,
    "export const grant = (audience: string) => ({ audience, assertion: 'signed', expiresAt: 1 });\n",
  ],
  [nestedConditional, "export const choose = (outer: boolean, inner: boolean) => outer ? (inner ? 'a' : 'b') : 'c';\n"],
  [componentStyle, 'export function Card() { return <p>Example</p>; }'],
  [chainedPromise, 'export const read = () => Promise.resolve(1).then((value) => value + 1);'],
  [wildcardExport, "export * from './check.ts';"],
  [developmentAdapter, adapterPrimitives],
  [neighboringLibrary, adapterPrimitives],
  [nestedLookalike, adapterPrimitives],
  [scaffoldEntry, computedModule],
  [scaffoldNeighbor, computedModule],
  ...routes.map((file) => [file, 'export const value = 1;\n'] as const),
];

const run = runProductionOxlint(Object.fromEntries(staged));

const codesFor = (file: string): readonly string[] =>
  run.diagnostics.filter(({ filename }) => filename === file).map(({ code }) => code);

it('production configuration loads every repository plugin and scopes its overrides by path', () => {
  expect(run.numberOfFiles).toBe(staged.length);
  expect(run.exitCode).toBe(1);
  // effect-native and anti-slop rules from the base configuration.
  expect(codesFor(source)).toContain('effect-native(no-instanceof)');
  expect(codesFor(source)).toContain('anti-slop(no-unknown-parameters)');
  // anti-slop-effect is enabled, and switched off for the guarded core-runtime testing entrypoint.
  expect(codesFor(serviceConsumer)).toContain('anti-slop-effect(no-service-constructor-imports)');
  expect(codesFor(testingConsumer)).not.toContain('anti-slop-effect(no-service-constructor-imports)');
  // The test import policy applies to application tests, not to e2e adapters: native runner APIs need a
  // structural native registration, and the Rstest restriction keeps the same boundary.
  expect(codesFor(applicationTest)).toContain(nativeImportCode);
  expect(codesFor(e2eTest)).not.toContain(nativeImportCode);
  expect(codesFor(applicationRunner)).toContain(restrictedImportCode);
  expect(codesFor(e2eRunner)).not.toContain(restrictedImportCode);
  expect(codesFor(storefrontVitest)).toContain(restrictedImportCode);
  expect(codesFor(storefrontRstest)).not.toContain(restrictedImportCode);
});

it('production configuration rejects dynamic native test API access in an unregistered tooling test', () => {
  expect(codesFor(nativeToolingTest).filter((code) => code === nativeImportCode)).toHaveLength(2);
});

it('production configuration rejects unregistered .spec.mts native imports', () => {
  expect(codesFor(nativeToolingSpec).filter((code) => code === nativeImportCode)).toHaveLength(2);
});

it('keeps the three blocking main checks disabled by the new upstream preset', () => {
  expect(codesFor(componentStyle)).toContain('react(function-component-definition)');
  expect(codesFor(chainedPromise)).toContain('promise(prefer-await-to-then)');
  expect(codesFor(wildcardExport)).toContain('sonarjs(no-wildcard-import)');
});

it('allows a computed import only in the Codesmith discovery entrypoint', () => {
  expect(codesFor(scaffoldEntry)).not.toContain('react-doctor(no-dynamic-import-path)');
  expect(codesFor(scaffoldNeighbor)).toContain('react-doctor(no-dynamic-import-path)');
});

it('production route filename override admits exact native splat filenames and keeps nearby rejections', () => {
  // The shared run also lints files outside the route set, so the filename diagnostics are
  // selected from the staged routes rather than from the whole report.
  const named = run.diagnostics
    .filter(({ code, filename }) => code === 'github(filenames-match-regex)' && routes.includes(filename))
    .map(({ filename }) => filename)
    .toSorted();
  expect(named).toEqual(invalidRoutes.toSorted());
});

it('production registers only the development-server adapter as an outer Effect boundary', () => {
  for (const code of [
    'effect-native(no-bare-effect-run)',
    'effect-native(no-effect-provide-in-library)',
    'effect-native(no-local-defect-seam)',
  ]) {
    expect(codesFor(developmentAdapter)).not.toContain(code);
    expect(codesFor(neighboringLibrary)).toContain(code);
    expect(codesFor(nestedLookalike)).toContain(code);
  }
});

it('production SonarJS configuration accepts Match.tags and discriminator keys that mirror domain vocabulary', () => {
  const sonarCodes = codesFor(handlers).filter((code) => code.startsWith('sonarjs('));
  expect(sonarCodes, 'the SonarJS plugin must run on the fixture').toContain('sonarjs(no-all-duplicated-branches)');
  expect(sonarCodes, 'domain-vocabulary keys are not function names').not.toContain('sonarjs(function-name)');
});

it('production rejects overwritten assignments without rejecting observed values', () => {
  expect(codesFor(discardedAssignment)).toContain('eslint(no-useless-assignment)');
  expect(codesFor(observedValues)).not.toContain('eslint(no-useless-assignment)');
});

it('production has one consistent object-property order and still rejects unsorted properties', () => {
  expect(codesFor(orderedProperties)).not.toContain('sonarjs(shorthand-property-grouping)');
  expect(codesFor(orderedProperties)).not.toContain('perfectionist(sort-objects)');
  expect(codesFor(unorderedProperties)).toContain('perfectionist(sort-objects)');
});

it('production rejects a nested conditional once, through the core rule', () => {
  expect(codesFor(nestedConditional)).toContain('eslint(no-nested-ternary)');
  expect(codesFor(nestedConditional)).not.toContain('sonarjs(no-nested-conditional)');
});

const consumer = (method: string) =>
  `import { read } from '@fixture/service';\nexport const load = () => read.${method}();\n`;

it('tsrs resolves a referenced package and applies the production async-return override only to tests', () => {
  const invalid = 'apps/demo/src/async-value.ts';
  const valid = 'apps/demo/src/ordinary-value.ts';
  const override = 'apps/demo/tests/async-value.test.ts';
  const result = runProductionOxlint(
    {
      [invalid]: consumer('later'),
      [override]: consumer('later'),
      [valid]: consumer('now'),
    },
    {
      'apps/demo/tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          paths: { '@fixture/service': ['../../packages/service/src/index.d.ts'] },
          strict: true,
          target: 'ES2022',
        },
        include: ['src', 'tests'],
        references: [{ path: '../../packages/service' }],
      }),
      'packages/service/src/index.d.ts': 'export declare const read: { later(): Promise<number>; now(): number };',
      'packages/service/tsconfig.json': JSON.stringify({
        compilerOptions: { composite: true, target: 'ES2022' },
        include: ['src'],
      }),
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './packages/service' }, { path: './apps/demo' }],
      }),
    },
  );
  expect(result.numberOfFiles).toBe(3);
  const asyncRule = result.diagnostics.filter(({ code }) => code === 'typescript(promise-function-async)');
  expect(asyncRule.map(({ filename, severity }) => [filename, severity])).toEqual([[invalid, 'error']]);
  expect(result.diagnostics.filter(({ code }) => /TS(?:2307|6305)/u.test(code))).toEqual([]);
});
