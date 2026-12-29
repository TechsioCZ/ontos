import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, Exit, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  committedInputs,
  firstOutputMismatch,
  gatesBuildDriver,
  gatesInputDigest,
  gatesInputIdentity,
  inventory,
  keepProof,
  planOutputCache,
  requiredOutputs,
  sameBackendBuild,
  requiredOutputMismatch,
  typeBundleMismatch,
} from '../ci/unit-output-cache.mts';
import type { CacheProfile } from '../ci/unit-output-cache.mts';
import { CacheReceiptSchema, KEEP_PROOF, RECEIPT, RECEIPT_SCHEMA_VERSION } from '../ci/unit-output-receipt.mts';
import type { CacheIdentity, CacheReceipt, OutputFile } from '../ci/unit-output-receipt.mts';
import { unitInputGraph } from '../ci/unit-inputs.mts';
import type { GitEntry, WorkspacePackage } from '../ci/unit-inputs.mts';

const OTHER_ORIGIN = 'https://deployed.example.test';

const UNIT = 'catalog';
const DIRECTORY = `app/verticals/${UNIT}`;
const DEPENDENCY = 'app/packages/catalog-contracts';
const UNRELATED = 'app/verticals/another';
const SOURCE = `${DIRECTORY}/src/service.ts`;
const COMMON = 'app/pnpm-lock.yaml';
const SHARED = `${UNRELATED}/shared/api.ts`;
const OLD_REVISION = 'a'.repeat(40);
const CURRENT_REVISION = 'b'.repeat(40);
const HASH = 'c'.repeat(64);
const OTHER_HASH = 'd'.repeat(64);
const BUILD = 'e'.repeat(64);
const FILE = 'dist/api/index.js';
const OUTPUT_ENTRY = '.output/index.js';
const ORIGIN = 'http://localhost:8080';
const CATALOG_PATH = 'verticals/catalog';
const profile: CacheProfile = {
  architecture: 'x64',
  command: 'pnpm run build',
  environment: [['MODERN_PUBLIC_SITE_URL', ORIGIN]],
  mode: 'production',
  node: 'v26.13.0',
  platform: 'linux',
  pnpm: '12.16.1',
  policy: 'full maps and type bundles',
  target: 'node',
  versions: { v8: 'example-v8' },
};
const DRIVER = 'app/scripts/ci/build-units.sh';
const BUILD_TOOL = 'app/scripts/build.mts';
/** The post-build script the driver runs through a variable, so only the driver's extra inputs name it. */
const POST_BUILD = 'scripts/serve-entry.mts';
const driver = gatesBuildDriver(POST_BUILD);
const POST_BUILD_PATH = `app/${POST_BUILD}`;
const baseEntries: readonly GitEntry[] = [
  { identity: '100644 blob first', path: SOURCE },
  { identity: '100644 blob manifest', path: `${DIRECTORY}/package.json` },
  { identity: '100644 blob dependency', path: `${DEPENDENCY}/index.ts` },
  { identity: '100644 blob lock', path: COMMON },
  { identity: '100644 blob tooling', path: BUILD_TOOL },
  { identity: '100644 blob driver', path: DRIVER },
  { identity: '100644 blob post-build', path: POST_BUILD_PATH },
  { identity: '100644 blob shared', path: SHARED },
  { identity: '100644 blob isolated', path: `${UNRELATED}/src/service.ts` },
];
const basePackages: readonly WorkspacePackage[] = [
  { directory: DIRECTORY, name: '@app/catalog', workspaceDependencies: ['@app/catalog-contracts'] },
  { directory: DEPENDENCY, name: '@app/catalog-contracts', workspaceDependencies: [] },
  { directory: UNRELATED, name: '@app/another', workspaceDependencies: [] },
];
/** The build driver names the build tool, so the tool is an input of every unit. */
const sources = new Map([
  [DRIVER, 'node "$root/scripts/build.mts"\n[ -z "$UNIT_POST_BUILD" ] || node "$UNIT_POST_BUILD" "$unit"'],
  [`${DIRECTORY}/package.json`, '{"name":"@app/catalog","scripts":{"build":"modern build"}}'],
]);
const graphOf = (entries: readonly GitEntry[] = baseEntries, packages: readonly WorkspacePackage[] = basePackages) =>
  unitInputGraph({ entries, packages, sources });
const inputs = {
  directory: DIRECTORY,
  driver,
  environment: [
    ['ONTOS_PUBLIC_ORIGIN', ORIGIN],
    ['ONTOS_SECOND_ORIGIN', 'http://localhost:3001'],
    ['ONTOS_THIRD_ORIGIN', 'http://localhost:3002'],
  ] as const,
  graph: graphOf(),
  profile,
};
const changeEntry = (filepath: string) =>
  graphOf(
    baseEntries.map((entry) => (entry.path === filepath ? { ...entry, identity: `${entry.identity}-changed` } : entry)),
  );
const identity: CacheIdentity = { appId: UNIT, build: BUILD, buildMarker: BUILD, sourceRevision: OLD_REVISION };
const files: readonly OutputFile[] = [
  { mode: 0o644, path: FILE, sha256: HASH, size: 42 },
  { mode: 0o644, path: 'dist/source.js.map', sha256: OTHER_HASH, size: 120 },
];
const receipt: CacheReceipt = {
  digest: HASH,
  files,
  identity,
  inputs: OTHER_HASH,
  schemaVersion: RECEIPT_SCHEMA_VERSION,
  unit: UNIT,
};
const plannedBuild = (mismatch: string | undefined) => planOutputCache([{ mismatch, unit: UNIT }]).build;
const check = (overrides: Partial<Parameters<typeof firstOutputMismatch>[0]> = {}) =>
  firstOutputMismatch({ digest: HASH, files, identity, receipt, unit: UNIT, ...overrides });

it.effect('is stable for identical inputs, documentation, and unrelated private unit changes', () =>
  Effect.gen(function* stableInputs() {
    const expected = yield* gatesInputDigest(inputs);
    expect(yield* gatesInputDigest(inputs)).toBe(expected);
    // Catalog can keep its pre-mount receipt when the Node build enables the Shell ingress.
    expect(
      yield* gatesInputDigest({
        ...inputs,
        environment: [...inputs.environment, ['ONTOS_INTERNAL_SYMMY_INGRESS', '1']],
      }),
    ).toBe(expected);
    expect(yield* gatesInputDigest({ ...inputs, graph: changeEntry(`${UNRELATED}/src/service.ts`) })).toBe(expected);
    // Another unit's shared folder is that unit's own input, not a common one.
    expect(yield* gatesInputDigest({ ...inputs, graph: changeEntry(SHARED) })).toBe(expected);
    expect(
      yield* gatesInputDigest({
        ...inputs,
        graph: graphOf([...baseEntries, { identity: '100644 blob docs', path: 'docs/guide.md' }]),
      }),
    ).toBe(expected);
    return yield* Effect.void;
  }),
);

it.effect('keeps build variables in the gates digest and out of the committed-input proof', () =>
  Effect.gen(function* proofInputs() {
    const original = yield* gatesInputIdentity(inputs);
    const changed = yield* gatesInputIdentity({ ...inputs, environment: [['ONTOS_PUBLIC_ORIGIN', OTHER_ORIGIN]] });
    expect(changed.digest).not.toBe(original.digest);
    expect(changed.inputs).toBe(original.inputs);
    expect(original.inputs).toBe(yield* committedInputs(inputs.graph, driver, CATALOG_PATH));
    const sourceChange = yield* gatesInputIdentity({ ...inputs, graph: changeEntry(SOURCE) });
    expect(sourceChange.digest).not.toBe(original.digest);
    expect(sourceChange.inputs).not.toBe(original.inputs);
    return yield* Effect.void;
  }),
);

it('follows a literal path after a quoted URL and ignores paths in line and block comments', () => {
  const source = `// "verticals/another/src/service.ts"
    /* "verticals/another/src/service.ts" */
    const url = "https://example.test/"; readFile("verticals/another/shared/api.ts");`;
  const graph = unitInputGraph({
    entries: baseEntries,
    packages: basePackages,
    sources: new Map(sources).set(SOURCE, source),
  });
  expect(graph.reach(SOURCE).files).toContain(SHARED);
  expect(graph.reach(SOURCE).files).not.toContain(`${UNRELATED}/src/service.ts`);
});

it.effect('changes for each committed input class, including Git modes and closure membership', () =>
  Effect.gen(function* committedInputClasses() {
    const expected = yield* gatesInputDigest(inputs);
    const paths = [SOURCE, `${DEPENDENCY}/index.ts`, COMMON, BUILD_TOOL, DRIVER, POST_BUILD_PATH];
    for (const filepath of paths) {
      expect(yield* gatesInputDigest({ ...inputs, graph: changeEntry(filepath) })).not.toBe(expected);
    }
    const modeChanged = baseEntries.map((entry) =>
      entry.path === SOURCE ? { ...entry, identity: '100755 blob first' } : entry,
    );
    expect(yield* gatesInputDigest({ ...inputs, graph: graphOf(modeChanged) })).not.toBe(expected);
    expect(
      yield* gatesInputDigest({ ...inputs, graph: graphOf(baseEntries.filter((entry) => entry.path !== SOURCE)) }),
    ).not.toBe(expected);
    const packages = basePackages.map((entry) =>
      entry.directory === DIRECTORY ? { ...entry, workspaceDependencies: [] } : entry,
    );
    expect(yield* gatesInputDigest({ ...inputs, graph: graphOf(baseEntries, packages) })).not.toBe(expected);
    return yield* Effect.void;
  }),
);

it.effect('counts the post-build script as an input only through the driver that runs it', () =>
  Effect.gen(function* postBuildInput() {
    // The driver names the script through a variable, so the text scan alone never reaches it.
    const unnamed = { ...inputs, driver: gatesBuildDriver('') };
    const expected = yield* gatesInputDigest(unnamed);
    expect(yield* gatesInputDigest({ ...unnamed, graph: changeEntry(POST_BUILD_PATH) })).toBe(expected);
    // Named as the driver's extra input, a change to it no longer matches a kept unit's receipt.
    const kept = yield* gatesInputDigest(inputs);
    const changed = yield* gatesInputDigest({ ...inputs, graph: changeEntry(POST_BUILD_PATH) });
    expect(changed).not.toBe(kept);
    expect(plannedBuild(check({ digest: changed, receipt: { ...receipt, digest: kept } }))).toEqual([UNIT]);
    expect(yield* committedInputs(changeEntry(POST_BUILD_PATH), driver, CATALOG_PATH)).not.toBe(
      yield* committedInputs(inputs.graph, driver, CATALOG_PATH),
    );
    // A post-build script that is not committed cannot be hashed, so no identity is computed without it.
    const missing = graphOf(baseEntries.filter((entry) => entry.path !== POST_BUILD_PATH));
    expect(Exit.isFailure(yield* Effect.exit(gatesInputDigest({ ...inputs, graph: missing })))).toBe(true);
    return yield* Effect.void;
  }),
);

it.effect('separates targets, modes, flags, origins, commands, policies and actual toolchain versions', () =>
  Effect.gen(function* buildInputs() {
    const expected = yield* gatesInputDigest(inputs);
    const changes: readonly Partial<CacheProfile>[] = [
      { target: 'cloudflare' },
      { mode: 'development' },
      { command: 'modern build --no-types' },
      { environment: [['ULTRAMODERN_DISABLE_BUILD_TS_CHECKER', '1']] },
      { environment: [['MODERN_PUBLIC_SITE_URL', OTHER_ORIGIN]] },
      { policy: 'no maps' },
      { node: 'v27.0.0' },
      { pnpm: '13.0.0' },
      { platform: 'darwin' },
      { architecture: 'arm64' },
      { versions: { v8: 'new-v8' } },
    ];
    for (const change of changes) {
      expect(yield* gatesInputDigest({ ...inputs, profile: { ...profile, ...change } })).not.toBe(expected);
    }
    for (const index of [0, 1, 2]) {
      const environment = inputs.environment.map(
        ([name, value], position) => [name, position === index ? OTHER_ORIGIN : value] as const,
      );
      expect(yield* gatesInputDigest({ ...inputs, environment })).not.toBe(expected);
    }
    return yield* Effect.void;
  }),
);

it('keeps only exact matches; missing, truncated, changed-mode and foreign outputs rebuild', () => {
  const missing = check({ files: [] });
  const truncated = check({ files: files.map((file) => ({ ...file, size: 1 })) });
  const mutated = check({ files: files.map((file) => ({ ...file, sha256: BUILD })) });
  const chmod = check({ files: files.map((file) => ({ ...file, mode: 0o755 })) });
  const foreign = check({ receipt: { ...receipt, unit: 'inventory' } });
  const renamed = check({ files: files.map((file) => ({ ...file, path: `${file.path}.old` })) });
  const plan = planOutputCache([
    { mismatch: check(), unit: UNIT },
    { mismatch: missing, unit: 'missing' },
    { mismatch: truncated, unit: 'truncated' },
    { mismatch: mutated, unit: 'mutated' },
    { mismatch: chmod, unit: 'chmod' },
    { mismatch: foreign, unit: 'foreign' },
    { mismatch: renamed, unit: 'renamed' },
  ]);
  expect(plan.keep).toEqual([UNIT]);
  expect(plan.build).toEqual(['missing', 'truncated', 'mutated', 'chmod', 'foreign', 'renamed']);
});

it('requires nonempty entrypoints independently of a matching receipt', () => {
  expect(requiredOutputMismatch(files, FILE)).toBeUndefined();
  expect(plannedBuild(requiredOutputMismatch([], FILE))).toEqual([UNIT]);
  expect(
    plannedBuild(
      requiredOutputMismatch(
        files.map((file) => ({ ...file, size: 0 })),
        FILE,
      ),
    ),
  ).toEqual([UNIT]);
  expect(plannedBuild(requiredOutputMismatch(files, OUTPUT_ENTRY))).toEqual([UNIT]);
});

it('rejects empty and truncated type bundles', () => {
  expect(plannedBuild(typeBundleMismatch(new Uint8Array()))).toEqual([UNIT]);
  const truncated = Buffer.alloc(40);
  truncated.writeUInt32LE(0x04_03_4b_50, 0);
  expect(plannedBuild(typeBundleMismatch(truncated))).toEqual([UNIT]);
  const complete = Buffer.alloc(98);
  complete.writeUInt32LE(0x04_03_4b_50, 0);
  complete.writeUInt32LE(0x02_01_4b_50, 30);
  complete.writeUInt32LE(0x06_05_4b_50, 76);
  complete.writeUInt32LE(46, 88);
  complete.writeUInt32LE(30, 92);
  expect(typeBundleMismatch(complete)).toBeUndefined();
});

it.effect('rejects a receipt from another target or origin even when the output bytes match', () =>
  Effect.gen(function* foreignBuild() {
    const original = yield* gatesInputDigest(inputs);
    const cached = { ...receipt, digest: original };
    const target = yield* gatesInputDigest({ ...inputs, profile: { ...profile, target: 'cloudflare' } });
    const origin = yield* gatesInputDigest({ ...inputs, environment: [['ONTOS_PUBLIC_ORIGIN', OTHER_ORIGIN]] });
    expect(plannedBuild(check({ digest: target, receipt: cached }))).toEqual([UNIT]);
    expect(plannedBuild(check({ digest: origin, receipt: cached }))).toEqual([UNIT]);
    return yield* Effect.void;
  }),
);

it('preserves an old build identity across a newer checkout and rejects identity rewriting', () => {
  expect(check()).toBeUndefined();
  expect(receipt.identity.sourceRevision).toBe(OLD_REVISION);
  expect(plannedBuild(check({ identity: { ...identity, sourceRevision: CURRENT_REVISION } }))).toEqual([UNIT]);
  expect(plannedBuild(check({ identity: { ...identity, buildMarker: OTHER_HASH } }))).toEqual([UNIT]);
});

it('decodes receipts with Schema and rejects missing, truncated or invalid JSON receipts', () => {
  const codec = Schema.fromJsonString(CacheReceiptSchema);
  const encoded = Schema.encodeSync(codec)(receipt);
  expect(Schema.decodeUnknownSync(codec)(encoded)).toEqual(receipt);
  for (const corrupt of ['', encoded.slice(0, -2), '{}', '{"schemaVersion":2}']) {
    expect(() => Schema.decodeUnknownSync(codec)(corrupt)).toThrow(Schema.SchemaError);
  }
});

/** A unit output whose .output/node_modules links an npm alias to the package it names, as Modern.js deploy does. */
const ALIAS = '@modern-js/contracts';
const ALIAS_LINK = `.output/node_modules/${ALIAS}`;
const linkedOutput = Effect.gen(function* linkedOutputFixture() {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const modules = path.join(root, '.output/node_modules');
  yield* fs.makeDirectory(path.join(root, 'dist'), { recursive: true });
  yield* fs.makeDirectory(path.join(modules, '@bleedingdev/contracts'), { recursive: true });
  yield* fs.makeDirectory(path.join(modules, '@modern-js'), { recursive: true });
  yield* fs.writeFileString(path.join(modules, '@bleedingdev/contracts/package.json'), '{"name":"contracts"}');
  yield* fs.symlink('../@bleedingdev/contracts', path.join(modules, ALIAS));
  return { fs, modules, root };
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('keeps an in-output symlink as a link, and its target change rebuilds the unit', () =>
    Effect.gen(function* inOutputLink() {
      const { fs, modules, root } = yield* linkedOutput;
      const linked = yield* inventory(root);
      const link = linked.find((file) => file.path === ALIAS_LINK);
      expect(link?.link).toBe('../@bleedingdev/contracts');
      // The linked package is inventoried once, at its own path, not again through the link.
      expect(linked.filter((file) => file.path.endsWith('contracts/package.json')).map((file) => file.path)).toEqual([
        '.output/node_modules/@bleedingdev/contracts/package.json',
      ]);
      const cached = { ...receipt, files: linked };
      yield* fs.makeDirectory(path.join(modules, '@bleedingdev/other'));
      yield* fs.remove(path.join(modules, ALIAS));
      yield* fs.symlink('../@bleedingdev/other', path.join(modules, ALIAS));
      const changed = yield* inventory(root);
      expect(
        plannedBuild(
          firstOutputMismatch({ digest: receipt.digest, files: changed, identity, receipt: cached, unit: UNIT }),
        ),
      ).toEqual([UNIT]);
    }),
  );

  for (const [name, target] of [
    ['absolute', '/etc'],
    ['escaping', '../../../../outside'],
    ['dangling', '../@bleedingdev/missing'],
  ] as const) {
    suite.effect(`rejects an ${name} symlink in a unit output`, () =>
      Effect.gen(function* rejectedLink() {
        const { fs, modules, root } = yield* linkedOutput;
        yield* fs.symlink(target, path.join(modules, '@modern-js/rejected'));
        expect(Exit.isFailure(yield* Effect.exit(inventory(root)))).toBe(true);
      }),
    );
  }
});

it('requires the backend federation remote of every module, and none of the Shell that hosts them', () => {
  expect(requiredOutputs(UNIT)).toContain('dist/backend-mf-manifest.json');
  expect(requiredOutputs(UNIT)).toContain('dist/backendRemoteEntry.cjs');
  expect(requiredOutputs('shell-super-app')).toEqual([OUTPUT_ENTRY, '.output/package.json', FILE]);
});

it("matches a module's backend federation remote to its build by marker and source revision", () => {
  // UltraModern's contract block names the unit without the build metadata's app id and build alias.
  const remote = { buildMarker: identity.buildMarker, sourceRevision: identity.sourceRevision };
  expect(sameBackendBuild(identity, remote)).toBe(true);
  expect(sameBackendBuild(identity, { ...remote, buildMarker: OTHER_HASH })).toBe(false);
  expect(sameBackendBuild(identity, { ...remote, sourceRevision: CURRENT_REVISION })).toBe(false);
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'records committed inputs in receipts and keep proofs, and leaves both out of the output inventory',
    () =>
      Effect.gen(function* proofAndInputs() {
        // stamp and plan both record committedInputs: the unit's committed inputs without build variables.
        const recorded = yield* committedInputs(inputs.graph, driver, CATALOG_PATH);
        expect(recorded).toMatch(/^[a-f0-9]{64}$/u);
        expect(yield* committedInputs(changeEntry(SOURCE), driver, CATALOG_PATH)).not.toBe(recorded);
        expect(yield* committedInputs(changeEntry(`${UNRELATED}/src/service.ts`), driver, CATALOG_PATH)).toBe(recorded);
        expect(yield* keepProof({ head: CURRENT_REVISION, inputs: recorded, unit: UNIT })).toEqual({
          inputs: recorded,
          revision: CURRENT_REVISION,
          schemaVersion: 1,
          unit: UNIT,
        });
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        for (const file of [FILE, RECEIPT, KEEP_PROOF, OUTPUT_ENTRY]) {
          yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
          yield* fs.writeFileString(path.join(root, file), file);
        }
        expect((yield* inventory(root)).map((file) => file.path).toSorted()).toEqual([OUTPUT_ENTRY, FILE]);
        return yield* Effect.void;
      }),
  );
});
