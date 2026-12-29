import workspacePackage from '../../package.json' with { type: 'json' };
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Predicate, Array as EffectArray, Effect, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { buildKnipModel } from '../../quality-audit/knip-model.mts';
import { buildKnipRuntimeEvidence, workspaceDirectories } from '../../quality-audit/knip-runtime-model.mts';
import { runQualityAudit } from '../quality-audit.mts';
import { runPinnedKnip } from './quality-audit-test-support.mts';

const knipNames = (stdout: string, kind: 'exports' | 'files') => {
  const names = Schema.Array(Schema.Struct({ name: Schema.String }));
  return Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ issues: Schema.Array(Schema.Struct({ exports: names, files: names })) })),
  )(stdout).issues.flatMap((issue) => issue[kind].map(({ name }) => name));
};

const nativeScriptPattern = 'scripts/**/*.mjs';
const reactSourcePattern = 'src/**/*.tsx';
const storefrontWorkspace = 'akros-storefront';
const inertNodeCommand = 'node scripts/unused-neighbor.mjs';
const appWorkingDirectoryLine = 'cd "$APP"\n';

const packageJson = 'package.json';
const nativeResolver = 'native-resolver';
const badVersion = '  "version": "wrong-';

const shellPackage = '@fixture/shell';
const shellRoot = 'apps/shell';
const sourcePattern = 'src/**/*.ts';
const sourceIndex = 'src/index.ts';
const consumerFile = 'consumers.mts';
const layoutFile = `${shellRoot}/src/routes/layout.tsx`;
const vendorRoot = 'node_modules/@modern-js/ultramodern-create/templates/workspace-scripts';
const resetFile = 'scripts/reset.mjs';
const readinessConfig = 'scripts/readiness.config.mjs';
const launchedFile = 'scripts/launched.mts';
const cssUsed = '@fixture/css-used';
const emptyLayout = 'export default function Layout() { return null; }';
const compilerConfig = 'tsconfig.base.json';
const pluginName = '@effect/language-service';
const compilerOptionKind = 'compiler-option';
const tsgoName = '@effect/tsgo';
const tsgoReadme = 'node_modules/@effect/tsgo/README.md';
const tsgoPackage = 'node_modules/@effect/tsgo/package.json';
const tsgoVersion = workspacePackage.devDependencies[tsgoName];
const compilerDocumentation = readFileSync(path.resolve(import.meta.dirname, '../..', tsgoReadme), 'utf-8');
const write = (root: string, file: string, source: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), source);
};
const stringify = (value: Schema.Json) =>
  Effect.gen(function* testEffect1() {
    return yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value);
  });
const facts = (root: string) =>
  Effect.gen(function* testEffect2() {
    return yield* buildKnipRuntimeEvidence(root);
  });
const fixture = () =>
  Effect.gen(function* testEffect3() {
    // The app workspace sits in app/ below the repository root, as in the real repository.
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(path.join(tmpdir(), 'ontos-knip-runtime-'))),
      (directory) => Effect.sync(() => rmSync(directory, { force: true, recursive: true })),
    ).pipe(Effect.map((directory) => path.join(realpathSync(directory), 'app')));
    write(
      root,
      packageJson,
      `{"name":"runtime-controls","private":true,"type":"module","devDependencies":{"@effect/tsgo":"${tsgoVersion}"},"scripts":{"typecheck":"ultramodern-create ultramodern typecheck --build tsconfig.json","performance:readiness":"ultramodern-create ultramodern performance-readiness"}}`,
    );
    write(root, tsgoPackage, yield* stringify({ name: tsgoName, version: tsgoVersion }));
    write(
      root,
      `${shellRoot}/package.json`,
      yield* stringify({
        dependencies: {
          '@fixture/css-comment': '1',
          '@fixture/css-dead': '1',
          [cssUsed]: '1',
        },
        name: shellPackage,
        scripts: { bootstrap: 'sh scripts/launch.sh' },
        type: 'module',
      }),
    );
    write(root, layoutFile, "import './index.css'; export default function Layout() { return null; }");
    write(
      root,
      `${shellRoot}/src/routes/index.css`,
      '@import "@fixture/css-used/tokens.css";\n/* @import "@fixture/css-comment"; */',
    );
    write(root, `${shellRoot}/src/routes/dead.css`, '@import "@fixture/css-dead";');
    write(
      root,
      `${shellRoot}/scripts/launch.sh`,
      `#!/bin/sh\nscript_directory="$(dirname -- "$0")"\ncd "\${script_directory}/.."\nnode scripts/launched.mts\n# node scripts/dead.mts\n`,
    );
    write(root, `${shellRoot}/scripts/launched.mts`, 'export const unusedLauncherExport = 1;');
    write(root, `${shellRoot}/scripts/dead.mts`, 'export const unusedFile = 1;');
    write(root, resetFile, 'export const unusedResetExport = 1;');
    write(
      root,
      'zerops.yaml',
      'zerops:\n  buildCommands:\n    - cd app && PATH="local/bin:$PATH" node scripts/reset.mjs\n',
    );
    write(
      root,
      `${vendorRoot}/ultramodern-typecheck.mjs`,
      "resolveEffectTsgoCompiler({ from: pathToFileURL(join(workspaceRoot, 'package.json')) });",
    );
    write(root, tsgoReadme, compilerDocumentation);
    write(root, compilerConfig, yield* stringify({ compilerOptions: { plugins: [{ name: pluginName }] } }));
    write(
      root,
      `${vendorRoot}/ultramodern-performance-readiness.mjs`,
      `const configPath = '${readinessConfig}'; const moduleUrl = pathToFileURL(path.join(root, configPath)).href; const module = await import(moduleUrl); normalizeConfig(module.default ?? {});`,
    );
    write(root, readinessConfig, 'export default {}; export const unusedConfigExport = 1;');
    return root;
  });

const hostProducer = '@modern-js/app-tools-extensions';
const nativeHostProducer = '@modern-js/plugin-tanstack';
const generatorPackage = '@modern-js/ultramodern-create';
const supportHost = 'rsbuild-plugin-dts';
const nativeHost = '@tanstack/router-core';
const unusedHost = 'ioredis-mock';
const compareBindings = (left: readonly string[], right: readonly string[]): number =>
  left.join('\0').localeCompare(right.join('\0'));
const producerFixture = Effect.fn(function* pinnedHostFixture() {
  const root = yield* fixture();
  write(root, layoutFile, emptyLayout);
  const appRoot = path.resolve(import.meta.dirname, '../..');
  const producer = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        name: Schema.String,
        ultramodern: Schema.Struct({
          nativeArtifacts: Schema.Json,
          sourceName: Schema.String,
          supportArtifacts: Schema.Json,
        }),
        version: Schema.String,
      }),
    ),
  )(readFileSync(path.join(appRoot, 'node_modules', generatorPackage, packageJson), 'utf-8'));
  const entries = (yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        packages: Schema.Array(
          Schema.Struct({ sourceName: Schema.String, targetName: Schema.String, version: Schema.String }),
        ),
      }),
    ),
  )(
    readFileSync(path.join(appRoot, 'node_modules', generatorPackage, 'release-cohort.json'), 'utf-8'),
  )).packages.filter(({ sourceName }) => [generatorPackage, hostProducer, nativeHostProducer].includes(sourceName));
  const pins = Schema.Struct({
    packages: Schema.Record(Schema.String, Schema.Struct({ request: Schema.String, version: Schema.String })),
  });
  const support = (yield* Schema.decodeUnknownEffect(pins)(producer.ultramodern.supportArtifacts)).packages;
  const native = (yield* Schema.decodeUnknownEffect(pins)(producer.ultramodern.nativeArtifacts)).packages;
  const requiredSupport = support[supportHost];
  const requiredNative = native[nativeHost];
  const unusedSupport = support[unusedHost];
  expect(requiredSupport).toBeDefined();
  expect(requiredNative).toBeDefined();
  expect(unusedSupport).toBeDefined();
  if (requiredSupport === undefined || requiredNative === undefined || unusedSupport === undefined) {
    throw new Error('The pinned producer fixture must contain its real host authorities');
  }
  const aliases = Object.fromEntries(
    entries.map(({ sourceName, targetName, version }) => [sourceName, `npm:${targetName}@${version}`]),
  );
  const metadata = {
    nativeArtifacts: producer.ultramodern.nativeArtifacts,
    supportArtifacts: producer.ultramodern.supportArtifacts,
  };
  for (const directory of ['', shellRoot]) {
    write(
      root,
      path.join(directory, packageJson),
      JSON.stringify(
        {
          devDependencies: {
            [generatorPackage]: aliases[generatorPackage],
            [nativeHost]: requiredNative.request,
            [supportHost]: requiredSupport.request,
            [unusedHost]: unusedSupport.request,
          },
          name: directory === '' ? 'host-controls' : shellPackage,
          private: true,
          type: 'module',
          ultramodern: metadata,
          workspaces: directory === '' ? ['apps/*'] : undefined,
        },
        null,
        2,
      ),
    );
    write(root, path.join(directory, sourceIndex), 'export {};');
  }
  for (const entry of entries) {
    const supportPeers = entry.sourceName === hostProducer ? { [supportHost]: requiredSupport.version } : {};
    const nativePeers = entry.sourceName === nativeHostProducer ? { [nativeHost]: requiredNative.version } : {};
    write(
      root,
      `node_modules/${entry.sourceName}/package.json`,
      JSON.stringify(
        {
          dependencies:
            entry.sourceName === generatorPackage
              ? {
                  [hostProducer]: aliases[hostProducer],
                  [nativeHostProducer]: aliases[nativeHostProducer],
                }
              : {},
          name: entry.targetName,
          peerDependencies: { ...nativePeers, ...supportPeers },
          ultramodern: { ...metadata, sourceName: entry.sourceName },
          version: entry.version,
        },
        null,
        2,
      ),
    );
  }
  write(
    root,
    `node_modules/${generatorPackage}/release-cohort.json`,
    JSON.stringify({
      packages: entries,
      release: { version: producer.version },
    }),
  );
  for (const [name, pin] of [
    [supportHost, requiredSupport],
    [nativeHost, requiredNative],
    [unusedHost, unusedSupport],
  ] as const) {
    write(root, `node_modules/${name}/package.json`, JSON.stringify({ name, version: pin.version }, null, 2));
  }
  return { requiredNative, requiredSupport, root };
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'pinned producer peer edges prove only exact owner-local support and native hosts',
    Effect.fn(function* exactProducerHosts() {
      const { root } = yield* producerFixture();
      const evidence = (yield* facts(root)).filter(({ kind }) => kind === nativeResolver);
      expect(evidence.map(({ target, workspace }) => [workspace, target]).toSorted(compareBindings)).toEqual(
        [
          ['.', nativeHost],
          ['.', supportHost],
          [shellRoot, nativeHost],
          [shellRoot, supportHost],
        ].toSorted(compareBindings),
      );
      for (const fact of evidence) {
        expect(fact).toMatchObject({
          anchor: path.join(root, fact.workspace, packageJson),
          declarationSource: fact.workspace === '.' ? packageJson : `${shellRoot}/package.json`,
          dependencyCategory: 'devDependencies',
          owningManifest: path.join(root, fact.workspace, packageJson),
          resolved: path.join(root, 'node_modules', fact.target, packageJson),
          specifier: `${fact.target}/package.json`,
        });
        expect(fact.producerResolved).toBe(fact.resolved);
        expect(fact.declarationLine).toBeGreaterThan(0);
        expect(fact.declarationColumn).toBe(6);
      }
    }),
  );

  suite.effect(
    'producer host proof resolves catalog aliases without accepting a neighboring release identity',
    Effect.fn(function* exactHostCatalog() {
      const { root } = yield* producerFixture();
      const file = packageJson;
      const original = readFileSync(path.join(root, file), 'utf-8');
      const alias = /npm:@bleedingdev\/[^"]+/u.exec(original)?.[0];
      expect(alias).toBeDefined();
      if (alias === undefined) {
        throw new Error('The fixture generator must pin its authenticated release alias');
      }
      write(root, file, original.replace(alias, 'catalog:ultramodern'));
      write(root, 'pnpm-workspace.yaml', `catalogs:\n  ultramodern:\n    '${generatorPackage}': '${alias}'\n`);
      expect(
        (yield* facts(root)).filter((fact) => fact.kind === nativeResolver && fact.workspace === '.'),
      ).toHaveLength(2);
      write(
        root,
        'pnpm-workspace.yaml',
        `catalogs:\n  ultramodern:\n    '${generatorPackage}': '${alias}-wrong-release'\n`,
      );
      expect((yield* facts(root)).filter(({ kind }) => kind === nativeResolver)).toEqual([]);
    }),
  );

  suite.effect(
    'producer hosts bind dependency categories independently when a package is declared in both groups',
    Effect.fn(function* exactHostCategories() {
      const { requiredSupport, root } = yield* producerFixture();
      const file = packageJson;
      const original = readFileSync(path.join(root, file), 'utf-8');
      write(
        root,
        file,
        original.replace(
          '"devDependencies": {',
          `"dependencies": { "${supportHost}": "${requiredSupport.request}" }, "devDependencies": {`,
        ),
      );
      const declared = (yield* facts(root)).filter(
        (fact) => fact.kind === nativeResolver && fact.workspace === '.' && fact.target === supportHost,
      );
      expect(declared.map(({ dependencyCategory }) => dependencyCategory)).toEqual(['dependencies', 'devDependencies']);
      expect(new Set(declared.map(({ declarationLine }) => declarationLine)).size).toBe(2);
      write(
        root,
        file,
        original.replace(
          '"devDependencies": {',
          `"dependencies": { "${supportHost}": "wrong-request" }, "devDependencies": {`,
        ),
      );
      expect(
        (yield* facts(root))
          .filter((fact) => fact.kind === nativeResolver && fact.workspace === '.' && fact.target === supportHost)
          .map(({ dependencyCategory }) => dependencyCategory),
      ).toEqual(['devDependencies']);
    }),
  );

  suite.effect(
    'producer host proof rejects nearby pin, identity, descriptor, edge and installed-host mismatches',
    Effect.fn(function* invalidProducerHosts() {
      const { requiredSupport, root } = yield* producerFixture();
      const rootFile = packageJson;
      const producerFile = `node_modules/${hostProducer}/package.json`;
      const hostFile = `node_modules/${supportHost}/package.json`;
      const generatorFile = `node_modules/${generatorPackage}/package.json`;
      const controls = [
        [rootFile, (text: string) => text.replace(requiredSupport.request, `${requiredSupport.request}?untrusted`)],
        [rootFile, (text: string) => text.replace('"supportArtifacts":', '"unrelatedArtifacts":')],
        [rootFile, (text: string) => text.replace('"supportArtifacts": {', '"supportArtifacts": {"unexpected": true,')],
        [rootFile, (text: string) => text.replace(/npm:@bleedingdev\/[^"]+/u, 'npm:@bleedingdev/wrong@0.0.0')],
        [generatorFile, (text: string) => text.replace(/^ {2}"version": "/mu, badVersion)],
        [producerFile, (text: string) => text.replace(`"sourceName": "${hostProducer}"`, '"sourceName": "wrong"')],
        [producerFile, (text: string) => text.replace('"name": "', '"name": "wrong-')],
        [producerFile, (text: string) => text.replace(/^ {2}"version": "/mu, badVersion)],
        [
          producerFile,
          (text: string) => text.replace(`"${supportHost}": "${requiredSupport.version}"`, `"${supportHost}": "0.0.0"`),
        ],
        [producerFile, (text: string) => text.replace('"peerDependencies":', '"unusedPeerDependencies":')],
        [generatorFile, (text: string) => text.replace(`"${hostProducer}":`, '"@fixture/unrelated-owner":')],
        [hostFile, (text: string) => text.replace(/^ {2}"version": "/mu, badVersion)],
        [hostFile, (text: string) => text.replace(`"name": "${supportHost}"`, '"name": "wrong"')],
      ] as const;
      for (const [file, mutate] of controls) {
        const original = readFileSync(path.join(root, file), 'utf-8');
        const modified = mutate(original);
        expect(modified, file).not.toBe(original);
        write(root, file, modified);
        const evidence = yield* facts(root);
        expect(
          evidence.filter(
            (fact) => fact.kind === nativeResolver && fact.workspace === '.' && fact.target === supportHost,
          ),
          file,
        ).toEqual([]);
        write(root, file, original);
      }
      // A peer resolving a different installation cannot prove the declared owner's host.
      write(
        root,
        `node_modules/${hostProducer}/node_modules/${supportHost}/package.json`,
        readFileSync(path.join(root, hostFile), 'utf-8'),
      );
      expect(
        (yield* facts(root)).filter((fact) => fact.kind === nativeResolver && fact.target === supportHost),
      ).toEqual([]);
    }),
  );

  suite.effect(
    'tiny native Knip run calibrates exact producer hosts and retains unused neighboring declarations',
    Effect.fn(function* producerHostCalibration() {
      const { root } = yield* producerFixture();
      const appRoot = path.resolve(import.meta.dirname, '../..');
      for (const name of ['knip', 'effect']) {
        symlinkSync(path.join(appRoot, 'node_modules', name), path.join(root, 'node_modules', name), 'dir');
      }
      const config = {
        workspaces: Object.fromEntries(
          ['.', 'apps/*'].map((owner) => [
            owner,
            {
              entry: [sourceIndex],
              lefthook: false,
              node: false,
              project: [sourcePattern],
            },
          ]),
        ),
      };
      write(root, 'quality-audit/knip.json', JSON.stringify(config));
      write(
        root,
        'quality-audit/scope.json',
        JSON.stringify({
          exclude: ['**/node_modules/**'],
          patterns: [sourcePattern, 'apps/**/*.ts'],
        }),
      );
      write(
        root,
        'quality-audit/knip-reporter.mts',
        readFileSync(path.join(appRoot, 'quality-audit/knip-reporter.mts'), 'utf-8'),
      );
      const output = path.join(root, '.reports');
      yield* runQualityAudit(root, output, 'knip');
      const summary = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            results: Schema.Array(
              Schema.Struct({
                coverage: Schema.Struct({
                  findingCounts: Schema.Record(Schema.String, Schema.Number),
                  modeledFindingCounts: Schema.Record(Schema.String, Schema.Number),
                  nativeFindingCounts: Schema.Record(Schema.String, Schema.Number),
                }),
                directory: Schema.String,
                name: Schema.String,
              }),
            ),
          }),
        ),
      )(readFileSync(path.join(output, 'summary.json'), 'utf-8'));
      const knip = summary.results.find(({ name }) => name === 'knip');
      expect(knip?.coverage.modeledFindingCounts).toEqual({ devDependencies: 4 });
      expect(knip?.coverage.nativeFindingCounts['devDependencies']).toBe(8);
      expect(knip?.coverage.findingCounts['devDependencies']).toBe(4);
      expect(knip).toBeDefined();
      if (knip === undefined) {
        throw new Error('The native fixture audit must report Knip coverage');
      }
      const usages = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Array(
            Schema.Struct({
              file: Schema.String,
              issue: Schema.Struct({ name: Schema.String }),
            }),
          ),
        ),
      )(readFileSync(path.join(knip.directory, 'modeled-usages.json'), 'utf-8'));
      expect(usages.map(({ file, issue }) => [file, issue.name]).toSorted(compareBindings)).toEqual(
        [
          [packageJson, supportHost],
          [packageJson, nativeHost],
          [`${shellRoot}/package.json`, supportHost],
          [`${shellRoot}/package.json`, nativeHost],
        ].toSorted(compareBindings),
      );
      const model = yield* buildKnipModel(root, config);
      for (const workspace of ['.', shellRoot]) {
        expect(model.config.workspaces[workspace]?.ignoreDependencies ?? []).toEqual([]);
        expect(
          model.evidence.some(
            (fact) => fact.kind === nativeResolver && fact.workspace === workspace && fact.target === unusedHost,
          ),
        ).toBe(false);
      }
    }),
  );

  suite.effect(
    'literal Rstest config commands consume only their contained file and default export',
    Effect.fn(function* literalRstestConfigPositive() {
      const root = yield* fixture();
      const configFile = 'tests/support/reconciliation.rstest.config.ts';
      write(root, `${shellRoot}/${configFile}`, 'export default {}; export const unusedNeighbor = 1;');
      for (const command of [
        `rstest run --config ${configFile} --project integration`,
        `rstest --config="${configFile}"`,
        `rstest --config '${configFile}'`,
      ]) {
        write(
          root,
          `${shellRoot}/package.json`,
          yield* stringify({
            name: shellPackage,
            scripts: { 'test:integration:reconciliation': command },
          }),
        );
        const evidence = (yield* facts(root)).filter((fact) => fact.target.includes(configFile));
        expect(evidence.map((fact) => [fact.kind, fact.target])).toEqual([
          ['file', configFile],
          ['export', `${shellRoot}/${configFile}#default`],
        ]);
        expect(
          evidence.every((fact) => fact.source === `${shellRoot}/package.json` && fact.workspace === shellRoot),
        ).toBe(true);
      }
    }),
  );

  suite.effect(
    'literal Rstest config commands reject dynamic missing escaping and unrelated controls',
    Effect.fn(function* literalRstestConfigInvalid() {
      const root = yield* fixture();
      const configFile = 'tests/support/reconciliation.rstest.config.ts';
      write(root, `${shellRoot}/${configFile}`, 'export default {};');
      write(root, 'outside.config.ts', 'export default {};');
      const commands = [
        `echo rstest --config ${configFile}`,
        `rstest --config ${configFile} && other-command`,
        `rstest --config ${configFile}; other-command`,
        'rstest --config "$CONFIG"',
        'rstest --config $(choose-config)',
        'rstest --config tests/*.config.ts',
        'rstest --config tests/missing.config.ts',
        'rstest --config ../../outside.config.ts',
        'rstest --config /tmp/outside.config.ts',
        'rstest --config tests/../outside.config.ts',
        `rstest --config ${configFile} --config other.config.ts`,
        `other-runner --config ${configFile}`,
      ];
      for (const command of commands) {
        write(
          root,
          `${shellRoot}/package.json`,
          yield* stringify({
            name: shellPackage,
            scripts: { test: command },
          }),
        );
        const evidence = yield* facts(root);
        expect(
          evidence.filter((fact) => fact.source === `${shellRoot}/package.json` && fact.target.includes('.config.ts')),
          command,
        ).toEqual([]);
      }
      const linkedConfig = 'tests/support/linked.config.ts';
      symlinkSync(path.join(root, 'outside.config.ts'), path.join(root, shellRoot, linkedConfig));
      write(
        root,
        `${shellRoot}/package.json`,
        yield* stringify({
          name: shellPackage,
          scripts: { test: `rstest --config ${linkedConfig}` },
        }),
      );
      expect(
        (yield* facts(root)).filter(
          (fact) => fact.source === `${shellRoot}/package.json` && fact.target.includes('.config.ts'),
        ),
      ).toEqual([]);
    }),
  );

  suite.effect(
    'runtime consumers require the exact CSS, shell, deployment and compiler contracts',
    Effect.fn(function* testEffect4() {
      const root = yield* fixture();
      const initial = yield* facts(root);
      for (const target of [cssUsed, launchedFile, resetFile, tsgoName, pluginName, readinessConfig]) {
        expect(
          initial.some((fact) => fact.target === target),
          target,
        ).toBe(true);
      }
      for (const target of ['@fixture/css-dead', '@fixture/css-comment', 'scripts/dead.mts']) {
        expect(!initial.some((fact) => fact.target === target), target).toBe(true);
      }
      expect(initial.find((fact) => fact.target === pluginName)?.kind).toBe(compilerOptionKind);
      expect(initial.some((fact) => fact.target === `${readinessConfig}#default` && fact.kind === 'export')).toBe(true);
      write(root, layoutFile, emptyLayout);
      write(root, `${shellRoot}/package.json`, '{"name":"@fixture/shell"}');
      write(root, 'zerops.yaml', '# - cd app && node scripts/reset.mjs');
      write(
        root,
        compilerConfig,
        yield* stringify({
          compilerOptions: {
            plugins: [{ name: pluginName }],
            types: [pluginName],
          },
        }),
      );
      write(
        root,
        `${vendorRoot}/ultramodern-performance-readiness.mjs`,
        `const configPath = '${readinessConfig}'; void configPath;`,
      );
      const changed = yield* facts(root);
      for (const target of [cssUsed, launchedFile, resetFile, pluginName, readinessConfig]) {
        expect(!changed.some((fact) => fact.target === target), target).toBe(true);
      }
    }),
  );

  suite.effect(
    'compiler-option proof requires the installed pinned compiler and built-in plugin documentation',
    Effect.fn(function* testEffect5() {
      const root = yield* fixture();
      write(root, tsgoReadme, '"name": "@effect/language-service"');
      const nameOnly = yield* facts(root);
      expect(!nameOnly.some((fact) => fact.kind === compilerOptionKind)).toBe(true);
      write(root, tsgoReadme, compilerDocumentation);
      write(root, tsgoPackage, '{"name":"@effect/tsgo","version":"0.20.0"}');
      const wrongVersion = yield* facts(root);
      expect(!wrongVersion.some((fact) => fact.kind === compilerOptionKind)).toBe(true);
      write(root, tsgoPackage, yield* stringify({ name: tsgoName, version: tsgoVersion }));
      write(
        root,
        compilerConfig,
        yield* stringify({
          compilerOptions: {
            plugins: [{ name: pluginName }],
            types: [`${pluginName}/types`],
          },
        }),
      );
      const typeImport = yield* facts(root);
      expect(!typeImport.some((fact) => fact.kind === compilerOptionKind)).toBe(true);
    }),
  );

  suite.effect(
    'compiler configuration accepts JSONC but rejects malformed and schema-invalid input',
    Effect.fn(function* testEffect6() {
      const root = yield* fixture();
      write(
        root,
        compilerConfig,
        `{
    // TypeScript permits comments and trailing commas.
    "compilerOptions": { "plugins": [{ "name": "${pluginName}", }], },
    }`,
      );
      const modeled = yield* facts(root);
      expect(modeled.some((fact) => fact.kind === compilerOptionKind)).toBe(true);
      write(root, compilerConfig, '{ "compilerOptions": {');
      yield* facts(root).pipe(
        Effect.flip,
        Effect.map((error) => expect(Predicate.isTagged(error, 'InvalidTsconfig')).toBe(true)),
      );
      write(root, compilerConfig, '{ "compilerOptions": { "plugins": false } }');
      yield* facts(root).pipe(
        Effect.flip,
        Effect.map((error) => expect(error).toBeInstanceOf(Schema.SchemaError)),
      );
    }),
  );

  suite.effect(
    'DTS compiler resolution belongs to the invoking workspace and excludes commented lookalikes',
    Effect.fn(function* testEffect7() {
      const root = yield* fixture();
      const configFile = `${shellRoot}/module-federation.config.ts`;
      const source =
        "import { resolveEffectTsrsCompiler } from '@modern-js/app-tools-extensions/config';\nconst compiler = resolveEffectTsrsCompiler({\n from: import.meta.url,\n });\nvoid compiler;";
      write(root, configFile, source);
      write(root, `${shellRoot}/${tsgoReadme}`, 'tries `typescript`, then `@typescript/native`');
      const initial = yield* facts(root);
      expect(initial.some((fact) => fact.target === tsgoName && fact.workspace === shellRoot)).toBe(true);
      expect(initial.some((fact) => fact.target === '@typescript/native' && fact.workspace === shellRoot)).toBe(false);
      write(root, configFile, source.replace('import.meta.url,', 'import.meta.url'));
      expect((yield* facts(root)).some((fact) => fact.target === tsgoName && fact.source === configFile)).toBe(true);
      write(root, configFile, `/* ${source} */\nexport default {};`);
      const commented = yield* facts(root);
      expect(!commented.some((fact) => fact.source === configFile)).toBe(true);
    }),
  );

  suite.effect(
    'Zephyr host evidence requires a native preset call with real owner options, not textual lookalikes',
    Effect.fn(function* workspacePresetOwnerControls() {
      const root = yield* fixture();
      const zephyr = 'zephyr-rspack-plugin';
      const configFile = `${shellRoot}/modern.config.ts`;
      const nativeImport = "import { presetUltramodernWorkspace } from '@modern-js/ultramodern-app-tools';";
      const call = 'presetUltramodernWorkspace({}, { appId, from: import.meta.url })';
      write(root, `${shellRoot}/package.json`, yield* stringify({ devDependencies: { [zephyr]: '1' } }));
      write(
        root,
        `${shellRoot}/node_modules/@modern-js/ultramodern-app-tools/dist/esm-node/native-composition/workspace-preset.mjs`,
        `const require = createRequire(from); require('${zephyr}');`,
      );
      write(root, configFile, `${nativeImport}\nconst appId = 'shell'; export default ${call};`);
      expect((yield* facts(root)).some((fact) => fact.target === zephyr)).toBe(true);
      for (const lookalike of [
        `const dead = '${call}';`,
        `/* ${call} */`,
        'presetUltramodernWorkspace({}, { appId, from: other })',
        'presetUltramodernWorkspace({}, { from: import.meta.url })',
        'presetUltramodernWorkspace(configuration, { appId, from: import.meta.url })',
      ]) {
        write(root, configFile, `${nativeImport}\n${lookalike};`);
        expect(
          (yield* facts(root)).some((fact) => fact.target === zephyr),
          lookalike,
        ).toBe(false);
      }
    }),
  );

  suite.effect(
    'Lefthook configuration proves only intended tool usage and ignores commented hook text',
    Effect.fn(function* testEffect8() {
      const root = yield* fixture();
      const source =
        'pre-commit:\n  jobs:\n    - name: format\n      root: "app/"\n      run: pnpm exec oxfmt {staged_files}\n';
      write(root, 'lefthook.yml', source);
      const insideApp = yield* facts(root);
      expect(!insideApp.some((fact) => fact.target === 'lefthook')).toBe(true);
      write(root, '../lefthook.yml', source);
      const configured = yield* facts(root);
      const tool = configured.find((fact) => fact.target === 'lefthook');
      expect(tool?.kind).toBe('dependency');

      write(
        root,
        '../lefthook.yml',
        source
          .split('\n')
          .map((line) => `# ${line}`)
          .join('\n'),
      );
      const commented = yield* facts(root);
      expect(!commented.some((fact) => fact.target === 'lefthook')).toBe(true);
    }),
  );

  suite.effect(
    'real Knip keeps unused neighboring files, dependency names and exports after runtime modeling',
    Effect.fn(function* testEffect9() {
      const root = yield* fixture();
      const consumerPath = path.join(root, '.audit/consumers.mts');
      const model = yield* buildKnipModel(
        root,
        {
          workspaces: {
            '.': { entry: [], node: false, project: [nativeScriptPattern] },
            'apps/*': {
              entry: ['src/routes/layout.tsx'],
              node: false,
              project: ['scripts/**/*.mts', reactSourcePattern],
            },
          },
        },
        consumerPath,
      );
      const run = yield* runPinnedKnip(root, consumerPath, model);
      expect(run.error).toBe(undefined);
      expect(run.status === 0 || run.status === 1, run.stderr).toBe(true);
      const report = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            issues: Schema.Array(
              Schema.Struct({
                dependencies: Schema.Array(Schema.Struct({ name: Schema.String })),
                exports: Schema.Array(Schema.Struct({ name: Schema.String })),
                file: Schema.String,
                files: Schema.Array(Schema.Struct({ name: Schema.String })),
              }),
            ),
          }),
        ),
      )(run.stdout);
      const unusedFiles = report.issues.flatMap((issue) => issue.files.map((item) => item.name));
      expect(unusedFiles.some((file) => file.endsWith('/scripts/dead.mts'))).toBe(true);
      expect(
        !unusedFiles.some(
          (file) => file.endsWith('/scripts/launched.mts') || file === resetFile || file === readinessConfig,
        ),
      ).toBe(true);
      const dependencies = new Set(report.issues.flatMap((issue) => issue.dependencies.map((item) => item.name)));
      expect(dependencies.has('@fixture/css-dead')).toBe(true);
      expect(dependencies.has('@fixture/css-comment')).toBe(true);
      expect(!dependencies.has(cssUsed)).toBe(true);
      const exports = new Set(report.issues.flatMap((issue) => issue.exports.map((item) => item.name)));
      expect(
        !report.issues.some(
          (issue) => issue.file === readinessConfig && issue.exports.some((item) => item.name === 'default'),
        ),
      ).toBe(true);
      for (const name of ['unusedLauncherExport', 'unusedResetExport', 'unusedConfigExport']) {
        expect(exports.has(name), name).toBe(true);
      }
    }),
  );

  suite.effect(
    'direct framework commands retain compiler and readiness evidence only while invoked',
    Effect.fn(function* directFrameworkCommands() {
      const root = yield* fixture();
      const packageFile = packageJson;
      const original = readFileSync(path.join(root, packageFile), 'utf-8');
      try {
        const modeled = yield* facts(root);
        for (const target of [tsgoName, pluginName, readinessConfig, `${readinessConfig}#default`]) {
          expect(
            modeled.some((fact) => fact.target === target),
            target,
          ).toBeTruthy();
        }
        write(root, packageFile, original.replace('ultramodern-create ultramodern typecheck', 'unrelated typecheck'));
        const disconnectedTypecheck = yield* facts(root);
        expect(disconnectedTypecheck.some((fact) => fact.target === tsgoName)).toBe(false);
        write(
          root,
          packageFile,
          original.replace('ultramodern-create ultramodern performance-readiness', 'unrelated performance-readiness'),
        );
        const disconnectedReadiness = yield* facts(root);
        expect(disconnectedReadiness.some((fact) => fact.target === readinessConfig)).toBe(false);
        write(
          root,
          packageFile,
          original
            .replace('ultramodern-create ultramodern typecheck', 'unrelated typecheck')
            .replace(
              '"ultramodern-create ultramodern performance-readiness"',
              '"echo ultramodern-create ultramodern performance-readiness"',
            )
            .replace('"scripts":{', '"description":"ultramodern-create ultramodern typecheck","scripts":{'),
        );
        const describedOnly = yield* facts(root);
        expect(describedOnly.some((fact) => fact.target === tsgoName)).toBe(false);
        expect(describedOnly.some((fact) => fact.target === readinessConfig)).toBe(false);
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    }),
  );

  suite.effect(
    'Modern server discovery consumes only the invoked documented default and retains neighboring exports',
    Effect.fn(function* modernServerConsumers() {
      const root = yield* fixture();
      const server = `${shellRoot}/server/modern.server.ts`;
      const documentation = `${shellRoot}/node_modules/@modern-js/app-tools/docs/configure/app/usage.md`;
      const manifest = {
        devDependencies: { '@modern-js/app-tools': '1' },
        name: '@fixture/shell',
        scripts: { build: 'modern build' },
        type: 'module',
      };
      write(root, `${shellRoot}/${packageJson}`, yield* stringify(manifest));
      write(root, documentation, 'Server Runtime configuration uses `server/modern.server.(ts|js|mjs)`.');
      write(root, server, 'export default {}; export const unusedServerExport = 1;');
      const dead = `${shellRoot}/server/dead.ts`;
      write(root, dead, 'export const unusedServerFile = 1;');
      const consumer = path.join(root, consumerFile);
      const config = {
        workspaces: {
          '.': { entry: [], node: false, project: [nativeScriptPattern] },
          'apps/*': { entry: [], node: false, project: ['server/**/*.ts'] },
        },
      };
      const model = yield* buildKnipModel(root, config, consumer);
      const native = yield* runPinnedKnip(root, consumer, model);
      expect(knipNames(native.stdout, 'exports')).toContain('unusedServerExport');
      expect(knipNames(native.stdout, 'files')).toContain(dead);
      expect(knipNames(native.stdout, 'exports')).not.toContain('default');
      expect(model.evidence.some((fact) => fact.target === `${server}#default`)).toBe(true);

      write(
        root,
        `${shellRoot}/${packageJson}`,
        yield* stringify({ ...manifest, scripts: { build: 'echo modern build' } }),
      );
      const disconnected = yield* buildKnipModel(root, config, consumer);
      expect(disconnected.evidence.some((fact) => fact.target === `${server}#default`)).toBe(false);
      const control = yield* runPinnedKnip(root, consumer, disconnected);
      expect(knipNames(control.stdout, 'files')).toContain(server);
      write(root, `${shellRoot}/${packageJson}`, yield* stringify(manifest));
      write(root, documentation, 'Unrelated configuration contract.');
      expect((yield* facts(root)).some((fact) => fact.target === `${server}#default`)).toBe(false);
    }),
  );

  suite.effect(
    'native workflow commands consume only source at the configured cwd and retain inert neighboring paths',
    Effect.fn(function* workflowSourceConsumers() {
      const root = yield* fixture();
      const workflow = '../.github/workflows/proof.yml';
      const invoked = 'scripts/workflow-invoked.mts';
      const adjacent = 'scripts/workflow-adjacent.mts';
      const heredoc = 'scripts/workflow-heredoc.mts';
      const wrongCwd = 'scripts/workflow-wrong-cwd.mts';
      write(
        root,
        invoked,
        "import { used } from './workflow-values.mts'; void used; export const unusedEntryExport = 1;",
      );
      write(root, 'scripts/workflow-values.mts', 'export const used = 1; export const unusedWorkflowExport = 2;');
      for (const file of [adjacent, heredoc, wrongCwd]) {
        write(root, file, 'export const unusedNeighbor = 1;');
      }
      write(
        root,
        workflow,
        `defaults:
  run:
    working-directory: app
jobs:
  proof:
    steps:
      - run: |
          LOOKUP="$(cd temporary && node -p '1')"
          export LOOKUP
          mise exec -- node ${invoked}
      - run: echo "node ${adjacent}"
      - run: |
          cat <<'DOCUMENT'
          node ${heredoc}
          DOCUMENT
      - working-directory: elsewhere
        run: node ${wrongCwd}
`,
      );
      const config = {
        workspaces: {
          '.': { entry: [], node: false, project: ['scripts/**/*.mts'] },
          'apps/*': { entry: [], node: false, project: [] },
        },
      };
      const consumer = path.join(root, consumerFile);
      const model = yield* buildKnipModel(root, config, consumer);
      expect(model.evidence.some((fact) => fact.source === workflow && fact.target === invoked)).toBe(true);
      for (const file of [adjacent, heredoc, wrongCwd]) {
        expect(
          model.evidence.some((fact) => fact.source === workflow && fact.target === file),
          file,
        ).toBe(false);
      }
      const native = yield* runPinnedKnip(root, consumer, model);
      expect(knipNames(native.stdout, 'exports')).toContain('unusedEntryExport');
      expect(knipNames(native.stdout, 'exports')).toContain('unusedWorkflowExport');
      for (const file of [adjacent, heredoc, wrongCwd]) {
        expect(knipNames(native.stdout, 'files'), file).toContain(file);
      }
      expect(knipNames(native.stdout, 'files')).not.toContain(invoked);
      write(root, workflow, `jobs:\n  proof:\n    steps:\n      - run: echo "node app/${invoked}"\n`);
      expect((yield* facts(root)).some((fact) => fact.source === workflow)).toBe(false);
      write(root, workflow, 'jobs: [');
      expect(Predicate.isTagged(yield* Effect.flip(facts(root)), 'InvalidWorkflow')).toBe(true);
      write(root, workflow, 'jobs:\n  proof:\n    steps: not-an-array\n');
      expect(yield* Effect.flip(facts(root))).toBeInstanceOf(Schema.SchemaError);
    }),
  );

  suite.effect(
    'manifest workspace declarations include standalone and nested packages without adjacent directories',
    Effect.fn(function* declaredWorkspaceDirectories() {
      const root = yield* fixture();
      const packageFile = path.join(root, packageJson);
      const original = readFileSync(packageFile, 'utf-8');
      writeFileSync(
        packageFile,
        original.replace('"private":true', '"private":true,"workspaces":["akros-storefront","extensions/**"]'),
      );
      write(root, 'akros-storefront/package.json', '{"name":"storefront","private":true}');
      write(root, 'extensions/declared/package.json', '{"name":"declared","private":true}');
      write(root, 'extensions/declared/node_modules/installed/package.json', '{"name":"installed"}');
      write(root, 'unowned/package.json', '{"name":"unowned","private":true}');
      write(root, 'extensions/no-package/source.ts', 'export const source = 1;');
      const directories = yield* workspaceDirectories(root);
      expect(directories).toContain(storefrontWorkspace);
      expect(directories).toContain('extensions/declared');
      expect(directories).not.toContain('extensions/declared/node_modules/installed');
      expect(directories).not.toContain('unowned');
      expect(directories).not.toContain('extensions/no-package');
      expect(directories.filter((directory) => directory === shellRoot)).toHaveLength(1);
    }),
  );

  suite.effect(
    'tool package workspaces are audited without promoting adjacent unowned directories or unused exports',
    Effect.fn(function* toolWorkspaceConsumers() {
      const root = yield* fixture();
      const tool = 'tools/agent';
      write(
        root,
        `${tool}/package.json`,
        '{"name":"@fixture/agent","type":"module","scripts":{"start":"node src/server.ts"}}',
      );
      write(root, `${tool}/src/server.ts`, "import { live } from './live.ts'; void live;");
      write(root, `${tool}/src/live.ts`, 'export const live = 1; export const unusedToolExport = 2;');
      write(root, `${tool}/src/dead.ts`, 'export const unusedToolFile = 1;');
      write(root, 'tools/no-package/src/server.ts', 'export const noPackageFile = 1;');
      const directories = yield* workspaceDirectories(root);
      expect(directories).toContain(tool);
      expect(directories).not.toContain('tools/no-package');
      const consumerPath = path.join(root, 'consumers.mts');
      const model = yield* buildKnipModel(
        root,
        {
          workspaces: {
            '.': { entry: [], node: false, project: [] },
            'tools/*': { entry: ['src/server.ts'], node: false, project: [sourcePattern] },
          },
        },
        consumerPath,
      );
      expect(Object.hasOwn(model.config.workspaces ?? {}, tool)).toBe(true);
      expect(Object.hasOwn(model.config.workspaces ?? {}, 'tools/no-package')).toBe(false);
      const run = yield* runPinnedKnip(root, consumerPath, model);
      expect(knipNames(run.stdout, 'exports')).toContain('unusedToolExport');
      expect(knipNames(run.stdout, 'files')).toContain(`${tool}/src/dead.ts`);
    }),
  );
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'root-level storefront workspace discovery retains its explicit Knip configuration',
    Effect.fn(function* storefrontWorkspaceDiscovery() {
      const root = yield* fixture();
      write(root, 'akros-storefront/package.json', '{"name":"akros-storefront","private":true,"type":"module"}');
      write(root, 'akros-storefront/src/index.ts', 'export const storefront = 1;');
      write(root, 'akros-storefront-backup/package.json', '{"name":"not-a-workspace","private":true}');
      const directories = yield* workspaceDirectories(root);
      expect(directories).toContain(storefrontWorkspace);
      expect(directories).not.toContain('akros-storefront-backup');
      const model = yield* buildKnipModel(root, {
        workspaces: {
          '.': { entry: [], node: false, project: [] },
          [storefrontWorkspace]: { entry: [sourceIndex], node: false, project: [sourcePattern] },
        },
      });
      expect(model.config.workspaces?.[storefrontWorkspace]?.project).toEqual([sourcePattern]);
      expect(model.config.workspaces?.[storefrontWorkspace]?.entry).toContain(sourceIndex);
    }),
  );
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'storefront demo launcher consumes exact Node files only after its native workspace cd',
    Effect.fn(function* storefrontLauncherControls() {
      const root = yield* fixture();
      const owner = storefrontWorkspace;
      const launcher = `${owner}/scripts/demo-restart.sh`;
      const target = 'scripts/with-demo-env.mjs';
      write(root, `${owner}/package.json`, '{"name":"@fixture/storefront","type":"module"}');
      write(root, `${owner}/${target}`, 'export const unusedLauncherNeighbor = 1;');
      write(root, `${owner}/scripts/unused-neighbor.mjs`, 'export const unused = 1;');
      const source = [
        '#!/bin/bash',
        `APP="$(cd "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)"`,
        'cd "$APP"',
        'mise exec -- node scripts/with-demo-env.mjs build --webpack > build.log 2>&1 || { exit 1; }',
        'nohup mise exec -- node scripts/with-demo-env.mjs start > start.log 2>&1 &',
        '# node scripts/unused-neighbor.mjs',
        "cat <<'INERT'",
        inertNodeCommand,
        'INERT',
        "note='",
        inertNodeCommand,
        "'",
        'unused() {',
        inertNodeCommand,
        '}',
      ].join('\n');
      write(root, launcher, source);
      const initial = yield* facts(root);
      expect(initial.filter((fact) => fact.source === launcher).map((fact) => [fact.kind, fact.target])).toEqual([
        ['file', target],
        ['file', target],
      ]);
      const consumerPath = path.join(root, consumerFile);
      const model = yield* buildKnipModel(
        root,
        { workspaces: { '.': { entry: [], project: [] }, [owner]: { entry: [], project: [nativeScriptPattern] } } },
        consumerPath,
      );
      const run = yield* runPinnedKnip(root, consumerPath, model);
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(1);
      const report = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            issues: Schema.Array(
              Schema.Struct({
                exports: Schema.Array(Schema.Struct({ name: Schema.String })),
                file: Schema.String,
                files: Schema.Array(Schema.Unknown),
              }),
            ),
          }),
        ),
      )(run.stdout);
      expect(
        report.issues.find((issue) => issue.file === `${owner}/${target}`)?.exports.map((item) => item.name),
      ).toContain('unusedLauncherNeighbor');
      expect(report.issues.find((issue) => issue.file === `${owner}/scripts/unused-neighbor.mjs`)?.files.length).toBe(
        1,
      );
      for (const invalid of [
        source.replace(appWorkingDirectoryLine, 'cd "$ROOT"\n'),
        source.replace('/.." && pwd)', '/../.." && pwd)'),
        source.replace(appWorkingDirectoryLine, 'cd "$APP"\ncd /wrong\n'),
        source.replace(appWorkingDirectoryLine, 'APP=/wrong\ncd "$APP"\n'),
        `node() {\n printf fake;\n}\n${source}`,
        source
          .replaceAll(
            'mise exec -- node scripts/with-demo-env.mjs build --webpack > build.log 2>&1 || { exit 1; }',
            '# inert build',
          )
          .replaceAll('nohup mise exec -- node scripts/with-demo-env.mjs start > start.log 2>&1 &', '# inert start'),
      ]) {
        write(root, launcher, invalid);
        expect((yield* facts(root)).some((fact) => fact.source === launcher)).toBe(false);
      }
    }),
  );

  suite.effect(
    'native Next CSS follows only imported local and package CSS and Tailwind plugin directives',
    Effect.fn(function* nextCssControls() {
      const root = yield* fixture();
      const owner = storefrontWorkspace;
      const manifest = `${owner}/package.json`;
      const configuration = `${owner}/postcss.config.mjs`;
      const layout = `${owner}/src/app/layout.tsx`;
      const css = `${owner}/src/app/globals.css`;
      const tokenPackage = '@fixture/css-tokens';
      const iconPlugin = '@fixture/icons';
      const tailwind = 'tailwindcss';
      const writeManifest = (scripts: Schema.Json) =>
        stringify({
          dependencies: {
            '@fixture/comment-css': '1',
            '@fixture/dead-css': '1',
            '@fixture/string-css': '1',
            [iconPlugin]: '1',
            next: '16.0.0',
            [tailwind]: '4',
            [tokenPackage]: '1',
          },
          name: '@fixture/next-css',
          scripts,
          type: 'module',
        });
      write(root, manifest, yield* writeManifest({ build: 'next build' }));
      write(root, configuration, 'export default { plugins: { "@tailwindcss/postcss": {} } };');
      write(root, layout, "import './globals.css'; export default function Layout() { return null; }");
      write(
        root,
        css,
        `@import "${tokenPackage}/tokens";\n@import "../tokens/icons.css";\n/* @import "@fixture/comment-css"; */\np::before { content: '@import "@fixture/string-css"'; }`,
      );
      write(
        root,
        `${owner}/src/tokens/icons.css`,
        `@plugin "${iconPlugin}" { prefix: 'icon'; }\n@import "../app/globals.css";`,
      );
      write(root, `${owner}/src/tokens/dead.css`, '@import "@fixture/dead-css";');
      write(
        root,
        `${owner}/node_modules/${tokenPackage}/package.json`,
        '{"name":"@fixture/css-tokens","exports":{"./tokens":{"default":"./tokens.css"}}}',
      );
      write(root, `${owner}/node_modules/${tokenPackage}/tokens.css`, '@import "tailwindcss";');
      const initial = yield* facts(root);
      const modeled = initial.filter((fact) => fact.workspace === owner && fact.source.endsWith('.css'));
      expect(
        EffectArray.sort(
          modeled.map((fact) => fact.target),
          Order.String,
        ),
      ).toEqual(EffectArray.sort([tokenPackage, iconPlugin, tailwind], Order.String));
      expect(modeled.find((fact) => fact.target === tailwind)?.source).toBe(
        `${owner}/node_modules/${tokenPackage}/tokens.css`,
      );
      write(root, configuration, 'export default { plugins: { "@fixture/fake-postcss": {} } };');
      expect((yield* facts(root)).some((fact) => fact.target === iconPlugin)).toBe(false);
      write(root, layout, "const inert = './globals.css'; export default function Layout() { return null; }");
      expect((yield* facts(root)).some((fact) => fact.workspace === owner && fact.source.endsWith('.css'))).toBe(false);
      write(root, layout, "import './globals.css'; export default function Layout() { return null; }");
      write(root, manifest, yield* writeManifest({ build: 'printf "next build"' }));
      expect((yield* facts(root)).some((fact) => fact.workspace === owner && fact.source.endsWith('.css'))).toBe(false);
    }),
  );

  suite.effect(
    'native performance-readiness reads only selected topology route-head files without consuming their exports',
    Effect.fn(function* readinessSourceControls() {
      const root = yield* fixture();
      const vendor = `${vendorRoot}/ultramodern-performance-readiness.mjs`;
      const catalog =
        'node_modules/@modern-js/ultramodern-create/dist/esm/ultramodern-workspace/tooling-command-catalog.js';
      const topology = 'topology/reference-topology.json';
      const owner = 'verticals/crm';
      const target = 'src/routes/ultramodern-route-head.tsx';
      const realRoot = path.resolve(import.meta.dirname, '../..');
      const source = readFileSync(path.join(realRoot, vendor), 'utf-8');
      const commands = readFileSync(path.join(realRoot, catalog), 'utf-8');
      write(root, vendor, source);
      write(root, catalog, commands);
      write(
        root,
        topology,
        yield* stringify({
          schemaVersion: 1,
          shell: { id: 'shell', path: shellRoot },
          verticals: [{ id: 'crm', path: owner }],
        }),
      );
      write(root, `${owner}/package.json`, '{"name":"@fixture/crm","type":"module"}');
      write(root, `${owner}/${target}`, 'export const unusedRouteHeadNeighbor = 1;');
      write(root, `${shellRoot}/${target}`, 'export const unusedShellHeadNeighbor = 1;');
      write(root, `${owner}/src/routes/unselected-head.tsx`, 'export const unused = 1;');
      const initial = yield* facts(root);
      expect(
        initial
          .filter((fact) => fact.workspace === owner && fact.kind === 'file' && fact.target === target)
          .map((fact) => [fact.kind, fact.target]),
      ).toEqual([['file', target]]);
      const consumerPath = path.join(root, consumerFile);
      const model = yield* buildKnipModel(
        root,
        {
          workspaces: {
            '.': { entry: [], project: [] },
            'apps/*': { entry: [], project: [reactSourcePattern] },
            'verticals/*': { entry: [], project: [reactSourcePattern] },
          },
        },
        consumerPath,
      );
      const run = yield* runPinnedKnip(root, consumerPath, model);
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(1);
      expect(knipNames(run.stdout, 'exports')).toContain('unusedRouteHeadNeighbor');
      expect(knipNames(run.stdout, 'files')).toContain(`${owner}/src/routes/unselected-head.tsx`);
      for (const invalid of [
        source.replace('files.map(readText)', 'files.map(fakeRead)'),
        source.replace('await main();', 'void main;'),
        source.replace('/src/routes/ultramodern-route-head.tsx', '/src/routes/other.tsx'),
        source.replace("from 'node:fs'", "from './counterfeit.mjs'"),
        `const inert = ${JSON.stringify(source)};`,
      ]) {
        write(root, vendor, invalid);
        expect((yield* facts(root)).some((fact) => fact.kind === 'file' && fact.target === target)).toBe(false);
      }
      write(root, vendor, source);
      write(
        root,
        catalog,
        commands.replace(
          'templates/workspace-scripts/ultramodern-performance-readiness.mjs',
          'templates/workspace-scripts/other.mjs',
        ),
      );
      expect((yield* facts(root)).some((fact) => fact.kind === 'file' && fact.target === target)).toBe(false);
    }),
  );
});
