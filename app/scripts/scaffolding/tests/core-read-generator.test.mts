import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';

import { runScaffoldEffect } from '../cli.mts';

const appRoot = path.resolve(import.meta.dirname, '..', '..', '..');
const CORE_MODULE = 'core.identity';
const CORE_NAME = 'fixture-read';
const CORE_INDEX_PATH = 'packages/core-runtime/src/index.ts';
const CORE_READ_PATH = 'packages/core-runtime/src/generated-reads/fixture-read.ts';
const SHELL_CONTRACT_PATH = 'apps/shell-super-app/shared/core-reads/fixture-read.ts';
const SHELL_BROWSER_API_PATH = 'apps/shell-super-app/shared/browser-api.ts';
const SHELL_SERVER_API_PATH = 'apps/shell-super-app/shared/api.ts';
const SHELL_SERVER_PATH = 'apps/shell-super-app/api/index.ts';
const SHELL_CLIENT_PATH = 'apps/shell-super-app/src/api/auth-client.ts';
const AUTHORIZATION_FLAG = '--authorization';
const roots = [
  CORE_INDEX_PATH,
  SHELL_BROWSER_API_PATH,
  SHELL_SERVER_API_PATH,
  SHELL_SERVER_PATH,
  SHELL_CLIENT_PATH,
] as const;
const coreFlags = [
  '--core',
  '--module',
  CORE_MODULE,
  '--name',
  CORE_NAME,
  AUTHORIZATION_FLAG,
  'authenticated_principal',
];

const fixture = <A, E, R>(runFixture: (root: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-core-read-'))),
    (root) =>
      Effect.gen(function* prepareFixture() {
        for (const relative of roots) {
          const target = path.join(root, relative);
          yield* Effect.promise(() => mkdir(path.dirname(target), { recursive: true }));
          yield* Effect.promise(() => copyFile(path.join(appRoot, relative), target));
        }
        return yield* runFixture(root);
      }),
    (root) => Effect.promise(() => rm(root, { force: true, recursive: true })),
  );

const run = (root: string, flags = coreFlags) => runScaffoldEffect('module-api', flags, { workspaceRoot: root });
const read = (root: string, relative: string) => Effect.promise(() => readFile(path.join(root, relative), 'utf-8'));

it.layer(NodeServices.layer)((suite) => {
  suite.effect('Core READ mode creates a fail-closed Core read and typed Shell route/client idempotently', () =>
    fixture((root) =>
      Effect.gen(function* coreReadRoundTrip() {
        yield* run(root);
        const readSource = yield* read(root, CORE_READ_PATH);
        const contract = yield* read(root, SHELL_CONTRACT_PATH);
        const browserApi = yield* read(root, SHELL_BROWSER_API_PATH);
        const serverApi = yield* read(root, SHELL_SERVER_API_PATH);
        const server = yield* read(root, SHELL_SERVER_PATH);
        const client = yield* read(root, SHELL_CLIENT_PATH);
        expect(readSource).toContain('defineRead(');
        expect(readSource).toContain('Core read requires owner implementation and target authorization');
        expect(contract).toContain('FixtureReadRequestSchema');
        expect(browserApi.match(/HttpApiGroup\.make\('coreReadFixtureRead'\)/gu)).toHaveLength(1);
        expect(serverApi).toContain("import { ShellAuthenticationApi as ShellBrowserApi } from './browser-api.ts';");
        const serverComposition = /export const ShellAuthenticationApi\b[^=]*= HttpApi\.make\([^\n]+\)[^;]*/u.exec(
          serverApi,
        );
        expect(serverComposition?.[0]).toContain('.add(ShellBrowserApi.groups.coreReadFixtureRead)');
        expect(serverApi).not.toContain("HttpApiGroup.make('coreReadFixtureRead')");
        expect(server).toContain("HttpApiBuilder.group(ShellAuthenticationApi, 'coreReadFixtureRead'");
        expect(server).toContain('registration: fixtureReadRead');
        expect(server.match(/^import \{[^;]*\} from '@app\/core-runtime';/gmu)).toHaveLength(1);
        expect(server).toContain('fixtureReadRead,');
        expect(client).toMatch(/import \{ ShellAuthenticationApi[^}]*\} from '\.\.\/\.\.\/shared\/browser-api\.ts';/u);
        expect(client).toContain('client.coreReadFixtureRead.executeFixtureRead({ payload })');
        const files = [...roots, CORE_READ_PATH, SHELL_CONTRACT_PATH];
        const before = yield* Effect.all(files.map((relative) => read(root, relative)));
        yield* run(root);
        expect(yield* Effect.all(files.map((relative) => read(root, relative)))).toEqual(before);
      }),
    ),
  );

  suite.effect('Core READ mode rejects overwrite and traversal without partially changing roots', () =>
    fixture((root) =>
      Effect.gen(function* rejectInvalidCoreRead() {
        const target = path.join(root, CORE_READ_PATH);
        yield* Effect.promise(() => mkdir(path.dirname(target), { recursive: true }));
        yield* Effect.promise(() => writeFile(target, '// developer file\n'));
        const before = yield* Effect.all(roots.map((relative) => read(root, relative)));
        const rejected = yield* Effect.exit(run(root));
        expect(Exit.isFailure(rejected)).toBe(true);
        expect(yield* Effect.all(roots.map((relative) => read(root, relative)))).toEqual(before);
        const traversal = yield* Effect.exit(
          run(root, [
            '--core',
            '--module',
            CORE_MODULE,
            '--name',
            '../escape',
            AUTHORIZATION_FLAG,
            'authenticated_principal',
          ]),
        );
        expect(Exit.isFailure(traversal)).toBe(true);
        expect(yield* Effect.all(roots.map((relative) => read(root, relative)))).toEqual(before);
      }),
    ),
  );

  suite.effect('Core READ mode rejects contract drift and incompatible CLI ownership without partial writes', () =>
    fixture((root) =>
      Effect.gen(function* rejectCoreReadDrift() {
        yield* run(root);
        const contractPath = path.join(root, SHELL_CONTRACT_PATH);
        yield* Effect.promise(() => writeFile(contractPath, '// developer contract\n'));
        const before = yield* Effect.all(roots.map((relative) => read(root, relative)));
        expect(Exit.isFailure(yield* Effect.exit(run(root)))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(run(root, [...coreFlags, '--vertical', 'catalog'])))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(run(root, [...coreFlags, '--core'])))).toBe(true);
        expect(yield* Effect.all(roots.map((relative) => read(root, relative)))).toEqual(before);
        expect(yield* Effect.promise(() => readFile(contractPath, 'utf-8'))).toBe('// developer contract\n');
      }),
    ),
  );

  suite.effect('Core READ mode composes another read without disturbing the first', () =>
    fixture((root) =>
      Effect.gen(function* composeCoreReads() {
        yield* run(root);
        yield* run(root, [
          '--core',
          '--module',
          CORE_MODULE,
          '--name',
          'another-read',
          AUTHORIZATION_FLAG,
          'protected',
        ]);
        const browserApi = yield* read(root, SHELL_BROWSER_API_PATH);
        const serverApi = yield* read(root, SHELL_SERVER_API_PATH);
        const server = yield* read(root, SHELL_SERVER_PATH);
        expect(browserApi).toContain("HttpApiGroup.make('coreReadFixtureRead')");
        expect(browserApi).toContain("HttpApiGroup.make('coreReadAnotherRead')");
        expect(serverApi).toContain('.add(ShellBrowserApi.groups.coreReadFixtureRead)');
        expect(serverApi).toContain('.add(ShellBrowserApi.groups.coreReadAnotherRead)');
        expect(server).toContain('coreReadFixtureReadGroupLive,');
        expect(server).toContain('coreReadAnotherReadGroupLive,');
        yield* run(root);
      }),
    ),
  );
});

const PRINCIPAL_RESOLVER = '--principal-resolver';
const RESOLVER = 'resolveCoreMediaIngressPrincipal';

it.layer(NodeServices.layer)((suite) => {
  suite.effect('Core READ authentication resolver is opt-in, idempotent and keeps the governed runtime', () =>
    fixture((root) =>
      Effect.gen(function* customAuthentication() {
        yield* run(root, [...coreFlags, PRINCIPAL_RESOLVER, RESOLVER]);
        const server = yield* read(root, SHELL_SERVER_PATH);
        const entry = server.slice(server.indexOf('// @ontos-core-read fixture-read\nconst '));
        const group = entry.slice(0, entry.indexOf('// @ontos-codesmith-core-read-server-groups:end'));
        expect(group).toContain(`const resolved = yield* ${RESOLVER}(request);`);
        expect(group).not.toContain('AuthenticationService');
        expect(group).toContain('principal: resolved.principal,');
        expect(group).toContain('registration: fixtureReadRead');
        const files = [...roots, CORE_READ_PATH, SHELL_CONTRACT_PATH];
        const before = yield* Effect.all(files.map((relative) => read(root, relative)));
        yield* run(root, [...coreFlags, PRINCIPAL_RESOLVER, RESOLVER]);
        expect(yield* Effect.all(files.map((relative) => read(root, relative)))).toEqual(before);
      }),
    ),
  );

  // The one hand composition over the generated entry: the restore hold wraps the group in the layers slot (#1792).
  suite.effect('Core READ mode accepts the committed asset-metadata route as what it generates', () =>
    fixture((root) =>
      Effect.gen(function* regenerateAssetMetadata() {
        const serverPath = path.join(root, SHELL_SERVER_PATH);
        const committed = yield* read(root, SHELL_SERVER_PATH);
        const generated = committed.replace(
          '    coreReadAssetMetadataHeldGroupLive,',
          '    coreReadAssetMetadataGroupLive,',
        );
        yield* Effect.promise(() => writeFile(serverPath, generated));
        const flags = ['--core', '--module', 'core.media', '--name', 'asset-metadata', AUTHORIZATION_FLAG, 'protected'];
        // With the default session resolver the committed handler is a hand edit.
        expect(Exit.isFailure(yield* Effect.exit(run(root, flags)))).toBe(true);
        const before = yield* Effect.all(roots.map((relative) => read(root, relative)));
        yield* run(root, [...flags, PRINCIPAL_RESOLVER, RESOLVER]);
        expect(yield* Effect.all(roots.map((relative) => read(root, relative)))).toEqual(before);
      }),
    ),
  );

  suite.effect('Core READ authentication resolver refuses missing, injected and shadowing names before writing', () =>
    fixture((root) =>
      Effect.gen(function* invalidAuthentication() {
        const before = yield* Effect.all(roots.map((relative) => read(root, relative)));
        for (const flags of [
          [...coreFlags, PRINCIPAL_RESOLVER, 'missingResolver'],
          [...coreFlags, PRINCIPAL_RESOLVER, '../escape'],
          [...coreFlags, PRINCIPAL_RESOLVER, 'runtime'],
          [...coreFlags, PRINCIPAL_RESOLVER, 'coreReadFixtureReadGroupLive'],
          ['--vertical', 'catalog', '--name', CORE_NAME, AUTHORIZATION_FLAG, 'protected', PRINCIPAL_RESOLVER, RESOLVER],
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(run(root, flags)))).toBe(true);
        }
        expect(yield* Effect.all(roots.map((relative) => read(root, relative)))).toEqual(before);
      }),
    ),
  );

  suite.effect('Core READ mode rejects a missing Shell registration slot before any write', () =>
    fixture((root) =>
      Effect.gen(function* rejectMissingSlot() {
        const slots = [
          [SHELL_SERVER_PATH, '// @ontos-codesmith-core-read-server-layers:start'],
          [SHELL_SERVER_API_PATH, '// @ontos-codesmith-core-read-server-api-groups:start'],
        ] as const;
        for (const [relative, marker] of slots) {
          const source = yield* read(root, relative);
          expect(source).toContain(marker);
          yield* Effect.promise(() => writeFile(path.join(root, relative), source.replace(marker, '// slot removed')));
          const before = yield* Effect.all(roots.map((file) => read(root, file)));
          expect(Exit.isFailure(yield* Effect.exit(run(root)))).toBe(true);
          expect(yield* Effect.all(roots.map((file) => read(root, file)))).toEqual(before);
          yield* Effect.promise(() => writeFile(path.join(root, relative), source));
        }
        const coreFiles = yield* Effect.promise(() => readdir(path.dirname(path.join(root, CORE_INDEX_PATH))));
        const shellFiles = yield* Effect.promise(() => readdir(path.dirname(path.join(root, SHELL_SERVER_API_PATH))));
        expect(coreFiles).not.toContain('generated-reads');
        expect(shellFiles).not.toContain('core-reads');
      }),
    ),
  );
});
