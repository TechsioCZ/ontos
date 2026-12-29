import { access, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';

import { resolveCoreDomainProblems } from '../action-http/core.mts';
import type { DomainErrorIdentity } from '../action-http/scaffold.mts';
import { runScaffoldEffect } from '../cli.mts';

const appRoot = path.resolve(import.meta.dirname, '..', '..', '..');
const CORE_MODULE = 'core.media';
const ACTION = 'upload-asset';
const UPLOAD_CONTRACT = '@app/core-runtime/media/upload-contract';
const RENAME_CONTRACT = '@app/core-runtime/media/rename-contract';
const BROWSER_API = 'apps/shell-super-app/shared/browser-api.ts';
const SERVER_API = 'apps/shell-super-app/shared/api.ts';
const SERVER = 'apps/shell-super-app/api/index.ts';
const CLIENT = 'apps/shell-super-app/src/api/auth-client.ts';
const CONTRACT = 'apps/shell-super-app/shared/core-actions/upload-asset.ts';
const PROVIDER = 'apps/shell-super-app/api/fixture-evidence.ts';
const roots = [BROWSER_API, SERVER_API, SERVER, CLIENT] as const;
const CONFIRM_ACTION = 'confirm-asset';
const RENAME_ACTION = 'rename-display-filename';
const DOMAIN_ERROR_KIND = '--domain-error-kind';
const NOT_READY_KIND = 'MediaNotReady=conflict';
const UNCERTAIN_KIND = 'MediaIngestUncertain=unavailable';
const REQUEST_SERVICES = '--request-services';
const PRINCIPAL_RESOLVER = '--principal-resolver';
const HOST_LAYER = '--host-layer';
const SAVED_REPLY = "savedReply: 'answer',";
const HOST_LAYER_NAME = 'coreMediaObjectStorageLive';
const scopeFlags = (action: string, contractModule: string, module = CORE_MODULE): readonly string[] => [
  '--scope',
  'core',
  '--module',
  module,
  '--action',
  action,
  '--contract-module',
  contractModule,
];
const coreFlags = scopeFlags(ACTION, UPLOAD_CONTRACT);
const confirmFlags = [
  ...scopeFlags(CONFIRM_ACTION, UPLOAD_CONTRACT),
  DOMAIN_ERROR_KIND,
  NOT_READY_KIND,
  DOMAIN_ERROR_KIND,
  UNCERTAIN_KIND,
];

/**
 * The real roots already carry the generated entries of the Core Media Actions. A fixture starts from their empty
 * insertion slots, so every test judges a fresh generation against the real surrounding code.
 */
const withoutCoreActionEntries = (source: string): string => {
  const lines = source
    .replace('\n  renameDisplayFilenameAction,', '')
    .replace('\n  uploadAssetAction,', '')
    .split('\n');
  let inside = false;
  return lines
    .filter((line) => {
      if (/\/\/ @ontos-codesmith-core-action-[a-z-]+:end/u.test(line)) {
        inside = false;
      }
      const retain = !inside;
      if (/\/\/ @ontos-codesmith-core-action-[a-z-]+:start/u.test(line)) {
        inside = true;
      }
      return retain;
    })
    .join('\n');
};

const fixture = <A, E, R>(runFixture: (root: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-core-action-http-'))),
    (root) =>
      Effect.gen(function* prepareFixture() {
        for (const relative of roots) {
          const target = path.join(root, relative);
          yield* Effect.promise(() => mkdir(path.dirname(target), { recursive: true }));
          const source = yield* Effect.promise(() => readFile(path.join(appRoot, relative), 'utf-8'));
          yield* Effect.promise(() => writeFile(target, withoutCoreActionEntries(source)));
        }
        // The Action and its published contract are inspected where they live; the generator never writes there.
        yield* Effect.promise(async () => {
          await mkdir(path.join(root, 'packages'), { recursive: true });
          await symlink(path.join(appRoot, 'packages', 'core-runtime'), path.join(root, 'packages', 'core-runtime'));
          await copyFile(path.join(appRoot, 'package.json'), path.join(root, 'package.json'));
        });
        return yield* runFixture(root);
      }),
    (root) => Effect.promise(() => rm(root, { force: true, recursive: true })),
  );

const run = (root: string, flags: readonly string[] = coreFlags) =>
  runScaffoldEffect('action-http', [...flags], { workspaceRoot: root });
const read = (root: string, relative: string) => Effect.promise(() => readFile(path.join(root, relative), 'utf-8'));
const readAll = (root: string, files: readonly string[]) => Effect.all(files.map((relative) => read(root, relative)));

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'Core ACTION mode generates the contract, the Shell route and the client for a Core Action idempotently',
    () =>
      fixture((root) =>
        Effect.gen(function* coreActionRoundTrip() {
          yield* run(root);
          const contract = yield* read(root, CONTRACT);
          const browserApi = yield* read(root, BROWSER_API);
          const serverApi = yield* read(root, SERVER_API);
          const server = yield* read(root, SERVER);
          const client = yield* read(root, CLIENT);

          // The wire contract is the owner's own schemas, republished, never copied.
          expect(contract).toContain('@generated by OntOS Codesmith Core Action HTTP v1');
          expect(contract).toContain(`from '${UPLOAD_CONTRACT}'`);
          expect(contract).toContain('Schema.toEncoded(UploadAssetPayloadSchema)');
          expect(contract).toContain('Schema.encodeUnknownEffect(UploadAssetPayloadSchema)');

          // The route follows the Shell identity convention: its own group, the Idempotency-Key header, the Shell problems.
          expect(browserApi).toMatch(
            /import \{ UploadAssetRequestSchema, UploadAssetResultSchema \} from '\.\/core-actions\/upload-asset\.ts';/u,
          );
          expect(browserApi.match(/HttpApiGroup\.make\('coreActionUploadAsset'\)/gu)).toHaveLength(1);
          expect(browserApi).toContain("HttpApiEndpoint.post('executeUploadAsset', '/core/actions/upload-asset'");
          expect(browserApi).toMatch(/headers: IdentityRequestHeadersSchema,\s+payload: UploadAssetRequestSchema,/u);
          expect(serverApi).toContain('.add(ShellBrowserApi.groups.coreActionUploadAsset)');

          // The handler authenticates, requires the key, and asks the Action runtime for the saved reply of a retry.
          expect(server).toMatch(/HttpApiBuilder\.group\(\s+ShellAuthenticationApi,\s+'coreActionUploadAsset'/u);
          expect(server).toContain('const idempotencyKey = yield* requiredIdempotencyKey(headers);');
          expect(server).toContain('registration: uploadAssetAction,');
          expect(server).toContain(SAVED_REPLY);
          expect(server).toContain('transport: { correlationId, idempotencyKey },');
          expect(server).toContain('MediaUnavailable: shellCapabilityUnavailableProblem,');
          expect(server).toContain('coreActionUploadAssetGroupLive,');
          expect(server.match(/^import \{[^;]*\} from '@app\/core-runtime';/gmu)).toHaveLength(1);
          expect(server).toMatch(/uploadAssetAction,\n\} from '@app\/core-runtime';/u);
          expect(server).not.toContain('fixture-evidence');

          // The client encodes the owner's payload, sends the key as the Shell identity operations do, and decodes the result.
          expect(client).toContain('encodeUploadAssetPayload(payload)');
          expect(client).toContain('client.coreActionUploadAsset.executeUploadAsset({');
          expect(client).toContain('headers: identityHeaders(options)');
          expect(client).toContain('options: IdentityClientOptions,');

          const files = [...roots, CONTRACT];
          const before = yield* readAll(root, files);
          yield* run(root);
          expect(yield* readAll(root, files)).toEqual(before);
        }),
      ),
  );

  suite.effect('Core ACTION mode composes a second Action without disturbing the first', () =>
    fixture((root) =>
      Effect.gen(function* composeCoreActions() {
        yield* run(root);
        yield* run(root, scopeFlags(RENAME_ACTION, RENAME_CONTRACT));
        const browserApi = yield* read(root, BROWSER_API);
        const server = yield* read(root, SERVER);
        expect(browserApi.match(/HttpApiGroup\.make\('coreActionUploadAsset'\)/gu)).toHaveLength(1);
        expect(browserApi.match(/HttpApiGroup\.make\('coreActionRenameDisplayFilename'\)/gu)).toHaveLength(1);
        expect(server).toContain('registration: renameDisplayFilenameAction,');
        expect(server.match(/^import \{[^;]*\} from '@app\/core-runtime';/gmu)).toHaveLength(1);
        const client = yield* read(root, CLIENT);
        expect(client).toContain('executeRenameDisplayFilename');
        expect(client).toContain('executeUploadAsset');
      }),
    ),
  );

  suite.effect(
    'Core ACTION mode maps every domain error of the Action, with an owner statement where the name is silent',
    () =>
      fixture((root) =>
        Effect.gen(function* coreActionDomainErrors() {
          yield* run(root, confirmFlags);
          const server = yield* read(root, SERVER);
          for (const [tag, problem] of [
            ['MediaAssetNotFound', 'shellTargetNotFoundProblem'],
            ['MediaContentConflict', 'shellPolicyConflictProblem'],
            ['MediaIngestUncertain', 'shellCapabilityUnavailableProblem'],
            ['MediaIntegrityFailed', 'shellPolicyUnprocessableProblem'],
            ['MediaNotReady', 'shellPolicyConflictProblem'],
            ['MediaUnavailable', 'shellCapabilityUnavailableProblem'],
          ] as const) {
            expect(server).toContain(`${tag}: ${problem},`);
          }
          // A statement about a tag the Action does not declare is refused, never ignored.
          const refused = yield* Effect.exit(
            run(root, [...scopeFlags(CONFIRM_ACTION, UPLOAD_CONTRACT), DOMAIN_ERROR_KIND, 'Missing=conflict']),
          );
          expect(Exit.isFailure(refused)).toBe(true);
        }),
      ),
  );

  suite.effect(
    'Core ACTION mode provides the group with the host layer its Action needs, and refuses one the host lacks',
    () =>
      fixture((root) =>
        Effect.gen(function* coreActionHostLayer() {
          const before = yield* readAll(root, roots);
          for (const layer of ['absentLive', 'notALayerName']) {
            expect(Exit.isFailure(yield* Effect.exit(run(root, [...coreFlags, HOST_LAYER, layer])))).toBe(true);
          }
          expect(yield* readAll(root, roots)).toEqual(before);
          yield* run(root, [...coreFlags, HOST_LAYER, HOST_LAYER_NAME]);
          const server = yield* read(root, SERVER);
          // The provided group is a module-level layer, as the byte edge's own is, and the route list names that one.
          expect(server).toMatch(
            new RegExp(
              `const coreActionUploadAssetHandlersLive = coreActionUploadAssetGroupLive\\.pipe\\(\\s*Layer\\.provide\\(${HOST_LAYER_NAME}\\),?\\s*\\);`,
              'u',
            ),
          );
          expect(server).toMatch(/^[\t ]+coreActionUploadAssetHandlersLive,$/mu);
          expect(server).not.toMatch(/^[\t ]+coreActionUploadAssetGroupLive,$/mu);
        }),
      ),
  );

  suite.effect('Core ACTION mode calls an owner-written provider of the request-scoped service the Action needs', () =>
    fixture((root) =>
      Effect.gen(function* coreActionRequestServices() {
        yield* Effect.promise(() =>
          writeFile(
            path.join(root, PROVIDER),
            'export const provideFixtureEvidence = () => (effect: unknown) => effect;\n',
          ),
        );
        yield* run(root, [...confirmFlags, REQUEST_SERVICES, './fixture-evidence.ts#provideFixtureEvidence']);
        const server = yield* read(root, SERVER);
        expect(server).toContain("import { provideFixtureEvidence } from './fixture-evidence.ts';");
        expect(server).toMatch(
          /provideFixtureEvidence\(\{\s*payload,\s*principal: resolved\.principal,\s*transport: \{ correlationId, idempotencyKey \},?\s*\}\)\(/u,
        );
        // A provider the host does not have is refused before anything is written.
        const before = yield* readAll(root, roots);
        const missing = yield* Effect.exit(run(root, [...coreFlags, REQUEST_SERVICES, './absent.ts#provideNothing']));
        expect(Exit.isFailure(missing)).toBe(true);
        expect(yield* readAll(root, roots)).toEqual(before);
      }),
    ),
  );
});

/** The message a refused generation ends with, so a test names the very rule that refused it. */
const refusalOf = (root: string, flags: readonly string[]) =>
  run(root, flags).pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'Core ACTION mode refuses a contract that is not the registration, a foreign owner and a missing action',
    () =>
      fixture((root) =>
        Effect.gen(function* refuseCoreActionDrift() {
          const before = yield* readAll(root, roots);
          const attempts: readonly (readonly [flags: readonly string[], message: RegExp])[] = [
            // the rename contract does not carry the upload Action's schemas
            [
              scopeFlags(ACTION, RENAME_CONTRACT),
              /not the Action registration's own payload and result schemas|must export/u,
            ],
            // a specifier that is not a published Core runtime export
            [scopeFlags(ACTION, '@app/core-runtime/nope'), /not a published source export/u],
            [scopeFlags(ACTION, '../../escape'), /published @app\/core-runtime\/<export> specifier/u],
            // another module than the Action's owner
            [scopeFlags(ACTION, UPLOAD_CONTRACT, 'core.identity'), /missing \/\/ @ontos-action-owner core\.identity/u],
            // an Action that does not exist, and traversal in the action name
            [scopeFlags('no-such-action', UPLOAD_CONTRACT), /failed to read Core Action source/u],
            [scopeFlags('../escape', UPLOAD_CONTRACT), /canonical lower-kebab-case/u],
          ];
          for (const [flags, message] of attempts) {
            expect(yield* refusalOf(root, flags)).toMatch(message);
          }
          expect(yield* readAll(root, roots)).toEqual(before);
          const created = yield* Effect.exit(Effect.tryPromise(() => access(path.join(root, CONTRACT))));
          expect(Exit.isFailure(created)).toBe(true);
        }),
      ),
  );

  suite.effect('Core ACTION mode rejects incompatible flags before it reads or writes anything', () =>
    fixture((root) =>
      Effect.gen(function* rejectIncompatibleFlags() {
        const before = yield* readAll(root, roots);
        const rejected: readonly (readonly [flags: readonly string[], message: RegExp])[] = [
          [[...coreFlags, '--vertical', 'catalog'], /--vertical is mutually exclusive/u],
          [['--scope', 'core', '--action', ACTION], /--module is required/u],
          [['--scope', 'core', '--module', CORE_MODULE, '--action', ACTION], /--contract-module is required/u],
          [[...coreFlags, '--proposal-only'], /takes no --proposal-only/u],
          [['--scope', 'microvertical', '--module', CORE_MODULE, '--action', ACTION], /--scope must be core/u],
        ];
        for (const [flags, message] of rejected) {
          expect(yield* refusalOf(root, flags)).toMatch(message);
        }
        expect(yield* readAll(root, roots)).toEqual(before);
      }),
    ),
  );

  suite.effect(
    'Core ACTION mode refuses a developer-edited contract and a hand-edited entry without partial writes',
    () =>
      fixture((root) =>
        Effect.gen(function* rejectDrift() {
          yield* run(root);
          const contractPath = path.join(root, CONTRACT);
          yield* Effect.promise(() => writeFile(contractPath, '// developer contract\n'));
          const before = yield* readAll(root, roots);
          expect(yield* refusalOf(root, coreFlags)).toMatch(/overwrite|existing|developer|drift/iu);
          expect(yield* readAll(root, roots)).toEqual(before);
          expect(yield* Effect.promise(() => readFile(contractPath, 'utf-8'))).toBe('// developer contract\n');

          // An entry a developer edited inside its slot is drift, not something the generator silently rewrites.
          yield* Effect.promise(() => rm(contractPath));
          const serverPath = path.join(root, SERVER);
          const server = yield* read(root, SERVER);
          expect(server).toContain(SAVED_REPLY);
          // Only the generated entry: the host's own handlers may state a saved reply above the slot.
          const groups = server.indexOf('// @ontos-codesmith-core-action-server-groups:start');
          const slot = server.indexOf('// @ontos-core-action upload-asset', groups);
          yield* Effect.promise(() =>
            writeFile(
              serverPath,
              server.slice(0, slot) + server.slice(slot).replace(SAVED_REPLY, 'savedReply: undefined,'),
            ),
          );
          const edited = yield* readAll(root, roots);
          expect(yield* refusalOf(root, coreFlags)).toMatch(/slot drift/u);
          expect(yield* readAll(root, roots)).toEqual(edited);
        }),
      ),
  );

  suite.effect('Core ACTION mode refuses a root that lacks its insertion slot without writing anything', () =>
    fixture((root) =>
      Effect.gen(function* refuseMissingSlot() {
        const target = path.join(root, SERVER_API);
        const source = yield* Effect.promise(() => readFile(target, 'utf-8'));
        yield* Effect.promise(() =>
          writeFile(
            target,
            source.replaceAll('@ontos-codesmith-core-action-server-api-groups:start', 'removed-slot-start'),
          ),
        );
        const before = yield* readAll(root, roots);
        expect(yield* refusalOf(root, coreFlags)).toMatch(/missing or duplicate Core insertion slot/u);
        expect(yield* readAll(root, roots)).toEqual(before);
      }),
    ),
  );
});

const identity = (tag: string, code: string, kind: DomainErrorIdentity['kind']): DomainErrorIdentity => ({
  code,
  discriminator: '_tag',
  kind,
  tag,
  value: tag,
});

it('resolves one Shell problem kind per domain error tag and refuses what it cannot decide', () => {
  const errors = [
    identity('NotThere', 'not_there', 'notFound'),
    identity('Late', 'late', 'timeout'),
    identity('Busy', 'busy', 'rateLimited'),
    { ...identity('Mixed', 'a', 'conflict'), discriminator: 'reasonCode' as const, value: 'a' },
    { ...identity('Mixed', 'a', 'ineligible'), discriminator: 'reasonCode' as const, value: 'b' },
  ];
  expect(resolveCoreDomainProblems(errors.slice(0, 1), [])).toEqual([{ kind: 'notFound', tag: 'NotThere' }]);
  expect(resolveCoreDomainProblems(errors.slice(0, 1), ['NotThere=forbidden'])).toEqual([
    { kind: 'forbidden', tag: 'NotThere' },
  ]);
  // The Shell has no problem for a timeout or a rate limit without a retry hint; the owner must choose.
  expect(() => resolveCoreDomainProblems(errors.slice(1, 2), [])).toThrow(/no problem/u);
  expect(() => resolveCoreDomainProblems(errors.slice(2, 3), [])).toThrow(/no problem/u);
  expect(resolveCoreDomainProblems(errors.slice(1, 2), ['Late=unavailable'])).toEqual([
    { kind: 'unavailable', tag: 'Late' },
  ]);
  expect(() => resolveCoreDomainProblems(errors.slice(3), [])).toThrow(/more than one problem kind/u);
  expect(resolveCoreDomainProblems(errors.slice(3), ['Mixed=conflict'])).toEqual([{ kind: 'conflict', tag: 'Mixed' }]);
  expect(() => resolveCoreDomainProblems(errors.slice(0, 1), ['NotThere=bogus'])).toThrow(/must be <Tag>=<kind>/u);
  expect(() => resolveCoreDomainProblems(errors.slice(0, 1), ['Absent=conflict'])).toThrow(/not a domain error/u);
  expect(() => resolveCoreDomainProblems(errors.slice(0, 1), ['NotThere=conflict', 'NotThere=forbidden'])).toThrow(
    /twice/u,
  );
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('Core ACTION authentication resolver is opt-in and keeps the governed runtime and idempotency', () =>
    fixture((root) =>
      Effect.gen(function* customAuthentication() {
        yield* run(root, [...coreFlags, PRINCIPAL_RESOLVER, 'resolveCoreMediaIngressPrincipal']);
        const server = yield* read(root, SERVER);
        // Read inside the generated Action: the host's metadata Read already calls the same resolver.
        const groups = server.indexOf('// @ontos-codesmith-core-action-server-groups:start');
        const entry = server.slice(server.indexOf('// @ontos-core-action upload-asset', groups));
        expect(entry).toContain('const resolved = yield* resolveCoreMediaIngressPrincipal(request);');
        expect(server).toContain('principal: resolved.principal,');
        expect(server).toContain('registration: uploadAssetAction,');
        expect(server).toContain(SAVED_REPLY);
        const before = yield* readAll(root, roots);
        yield* run(root, [...coreFlags, PRINCIPAL_RESOLVER, 'resolveCoreMediaIngressPrincipal']);
        expect(yield* readAll(root, roots)).toEqual(before);
      }),
    ),
  );
  suite.effect('Core ACTION authentication resolver refuses missing and injected host names before writing', () =>
    fixture((root) =>
      Effect.gen(function* invalidAuthentication() {
        const before = yield* readAll(root, roots);
        expect(yield* refusalOf(root, [...coreFlags, PRINCIPAL_RESOLVER, 'missingResolver'])).toMatch(
          /does not define/u,
        );
        expect(yield* refusalOf(root, [...coreFlags, PRINCIPAL_RESOLVER, '../escape'])).toMatch(/host-owned function/u);
        expect(yield* readAll(root, roots)).toEqual(before);
      }),
    ),
  );

  suite.effect(
    'Core ACTION resolvers reject generated local names, nested declarations and comments without writes',
    () =>
      fixture((root) =>
        Effect.gen(function* resolverDeclarations() {
          const serverPath = path.join(root, SERVER);
          const original = yield* read(root, SERVER);
          yield* Effect.promise(() =>
            writeFile(
              serverPath,
              `${
                original
              }\n// const commentResolver = () => undefined;\nfunction resolverContainer() { const nestedResolver = () => undefined; }\n`,
            ),
          );
          const before = yield* readAll(root, roots);
          for (const name of [
            'resolved',
            'request',
            'payload',
            'headers',
            'runtime',
            'idempotencyKey',
            'correlationId',
            'handlers',
            'executeUploadAssetCoreAction',
            'coreActionUploadAssetGroupLive',
            'coreActionUploadAssetProblem',
            'coreActionUploadAssetHandlersLive',
          ]) {
            expect(yield* refusalOf(root, [...coreFlags, PRINCIPAL_RESOLVER, name])).toMatch(
              /generated handler binding/u,
            );
          }
          for (const name of ['nestedResolver', 'commentResolver']) {
            expect(yield* refusalOf(root, [...coreFlags, PRINCIPAL_RESOLVER, name])).toMatch(/does not define/u);
          }
          expect(yield* readAll(root, roots)).toEqual(before);
        }),
      ),
  );
});
