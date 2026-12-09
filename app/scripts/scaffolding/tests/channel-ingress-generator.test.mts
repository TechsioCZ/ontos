import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Cause, Effect } from 'effect';
import type { Scope } from 'effect';
import { expect, it } from 'effect-rstest';

import { channelIngressViolations } from '../../channel-ingress-boundary.mts';
import {
  CHANNEL_JSON_BODY_SEAM,
  channelGatewayHostComposition,
  channelGatewayHostImports,
  publishedChangesOf,
  renderChannelIngressServer,
} from '../channel-ingress/templates.mts';
import { runScaffoldEffect } from '../cli.mts';
import { snapshotTree, write } from './fixture-files.mts';

const appRoot = path.resolve(import.meta.dirname, '../../..');
const slug = 'commerce-storefront-api';
const verticalPath = `verticals/${slug}`;
const contractsPath = `packages/${slug}-contracts`;
const ingressPath = `${verticalPath}/api/ingress`;
const tscPath = path.join(appRoot, 'node_modules', '.bin', 'tsc');
const ignored = ['node_modules'];

const seamModules = [
  'channel-admission.ts',
  'channel-concurrency.ts',
  'channel-routes.ts',
  'channel-telemetry.ts',
  'customer-session.ts',
  'http-error-seam.ts',
  'owner-outcome-mapping.ts',
  'request-identity-seam.ts',
];
const handWrittenContracts = [
  'error-catalogue.ts',
  'index.ts',
  'notices.ts',
  'price.ts',
  'problems.ts',
  'request-headers.ts',
];
const generatedDependencies = [
  '@app/commerce-customer-context-contracts',
  '@app/gateway-principal-verifier',
  '@app/storefront-registry-contracts',
  '@effect/platform-node',
];

const read = (relative: string) => Effect.promise(async () => await readFile(path.join(appRoot, relative), 'utf-8'));
const copy = (root: string, relative: string) =>
  Effect.promise(async () => {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await cp(path.join(appRoot, relative), path.join(root, relative));
  });

/** The unit as it was before its first route: every generated slot empty and the generated attachments removed. */
const emptiedSlots = (source: string) =>
  source.replaceAll(
    /(?<open>^[ \t]*\/\/ <(?<slot>generated-[a-z-]+)>\n)[\s\S]*?(?<close>^[ \t]*\/\/ <\/\k<slot>>)/gmu,
    '$<open>$<close>',
  );
const pristineRuntime = (source: string) =>
  emptiedSlots(source)
    // The unit's own request hook; the generator does not write it.
    .replace(/^const leaveJsonBodyToHttpApi = [\s\S]*?^\};\n/mu, '')
    .replace(channelGatewayHostImports, '')
    .replace(channelGatewayHostComposition, '')
    .replace(
      /defineEffectBff\(\{\n {4}api: (?<api>\w+),[\s\S]*?Layer\.provide\(\n {8}(?<handlers>[\s\S]*?),\n {6}\),\n {4}\),\n {2}\}\);/u,
      (_match, api: string, handlers: string) =>
        `assembleEffectBffRuntime({\n    api: ${api},\n    handlers: ${handlers.replaceAll('\n    ', '\n')},\n  });`,
    )
    .replace(
      /import \{ (?<names>[^}]*), defineEffectBff \}/u,
      "import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';\nimport { $<names> }",
    )
    .replace(/ = \(\s*channelGatewayDependencies[\s\S]*?\) =>/u, ' = () =>')
    .replace(
      /Layer\.mergeAll\(\s*runtimeObservabilityLive,\s*RequestSchemaProblemLive,\s*channelGatewayDependencies[^)]*\)/u,
      'Layer.mergeAll(runtimeObservabilityLive, RequestSchemaProblemLive)',
    );

const writePristineVertical = Effect.fn(function* writePristineVertical(root: string) {
  yield* write(root, 'package.json', '{ "name": "fixture", "private": true }\n');
  yield* write(root, 'topology/reference-topology.json', yield* read('topology/reference-topology.json'));
  for (const file of ['vertical.manifest.ts', 'vertical.registration.ts', 'shared/api.ts']) {
    yield* write(root, `${verticalPath}/${file}`, emptiedSlots(yield* read(`${verticalPath}/${file}`)));
  }
  yield* write(root, `${verticalPath}/api/index.ts`, pristineRuntime(yield* read(`${verticalPath}/api/index.ts`)));
  yield* copy(root, `${verticalPath}/shared/ultramodern-build.ts`);
  yield* copy(root, `${verticalPath}/shared/ultramodern-build.json`);
  for (const module of seamModules) {
    yield* copy(root, `${ingressPath}/${module}`);
  }
  const packageJson = (yield* read(`${verticalPath}/package.json`))
    .split('\n')
    .filter((line) => !generatedDependencies.some((name) => line.includes(`"${name}"`)))
    .join('\n');
  yield* write(root, `${verticalPath}/package.json`, packageJson);
  yield* write(
    root,
    `${verticalPath}/tsconfig.json`,
    `${JSON.stringify({ extends: '../../tsconfig.base.json', include: ['api', 'shared'], references: [] }, null, 2)}\n`,
  );
  for (const file of handWrittenContracts) {
    yield* copy(root, `${contractsPath}/src/${file}`);
  }
  const contractsManifest = (yield* read(`${contractsPath}/package.json`))
    .split('\n')
    .filter(
      (line) =>
        !/"\.\/(?:channel-boundary|channel-request|context|products|retail-profile|retail-address-book)"/u.test(line),
    )
    .join('\n')
    // Removing the last export leaves the one before it with a trailing comma.
    .replace(/,(?=\s*\})/u, '');
  yield* write(root, `${contractsPath}/package.json`, contractsManifest);
});

const withFixture = <Value, Failure>(run: (root: string) => Effect.Effect<Value, Failure, Scope.Scope>) =>
  Effect.scoped(
    Effect.acquireRelease(
      Effect.promise(async () => await mkdtemp(path.join(tmpdir(), 'ontos-channel-ingress-'))),
      (root) => Effect.promise(async () => await rm(root, { force: true, recursive: true })),
    ).pipe(Effect.tap(writePristineVertical), Effect.flatMap(run)),
  );

const scaffold = (root: string, argumentsList: readonly string[]) =>
  runScaffoldEffect('channel-ingress', argumentsList, { workspaceRoot: root }).pipe(Effect.provide(NodeServices.layer));
const contextArguments = ['--vertical', slug, '--route-group', 'context', '--channels', 'B2C,B2B'];

const refusal = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.flip(Effect.sandbox(effect)).pipe(Effect.map((cause) => String(Cause.squash(cause))));

/** Resolves every dependency as the installed workspace does, with the fixture's own contract package. */
const linkDependencies = Effect.fn(function* linkDependencies(root: string) {
  const link = (target: string, name: string) =>
    Effect.promise(async () => {
      await mkdir(path.dirname(path.join(root, 'node_modules', name)), { recursive: true });
      await symlink(target, path.join(root, 'node_modules', name));
    });
  const installed = path.join(appRoot, verticalPath, 'node_modules');
  const names = yield* Effect.promise(async () => await readdir(installed));
  for (const name of names.filter((entry) => entry !== '@app' && entry !== '@effect' && entry !== '@types')) {
    yield* link(path.join(installed, name), name);
  }
  yield* link(path.join(appRoot, 'node_modules', '@types', 'node'), '@types/node');
  yield* link(path.join(appRoot, 'node_modules', '@effect', 'platform-node'), '@effect/platform-node');
  for (const name of [
    'assortment-storefront-contracts',
    'commerce-customer-context-contracts',
    'core-runtime',
    'gateway-principal-verifier',
    'pricing-contracts',
    'shared-contracts',
    'storefront-registry-contracts',
  ]) {
    yield* link(path.join(appRoot, 'packages', name), `@app/${name}`);
  }
  yield* link(path.join(root, contractsPath), `@app/${slug}-contracts`);
  yield* Effect.promise(
    async () => await cp(path.join(appRoot, 'tsconfig.base.json'), path.join(root, 'tsconfig.base.json')),
  );
});

/** The boundary's answer for the generated unit with one file changed. */
const violationsAfterChange =
  (sources: ReadonlyMap<string, string>) => (file: string, change: (source: string) => string) =>
    channelIngressViolations(new Map([...sources, [file, change(sources.get(file) ?? '')]]), verticalPath, slug).join(
      '\n',
    );
const append = (text: string) => (source: string) => `${source}\n${text}\n`;
const swap = (from: string, to: string) => (source: string) => {
  expect(source).toContain(from);
  return source.replace(from, to);
};

const typecheckGenerated = Effect.fn(function* typecheckGenerated(root: string) {
  yield* linkDependencies(root);
  yield* write(
    root,
    'tsconfig.generated.json',
    `${JSON.stringify({
      compilerOptions: { noEmit: true, skipLibCheck: true },
      extends: './tsconfig.base.json',
      include: [
        `${verticalPath}/api/**/*.ts`,
        `${verticalPath}/server/**/*.ts`,
        `${verticalPath}/shared/**/*.ts`,
        `${verticalPath}/vertical.manifest.ts`,
        `${verticalPath}/vertical.registration.ts`,
        `${contractsPath}/src/**/*.ts`,
      ],
    })}\n`,
  );
  const compilation = spawnSync(tscPath, ['-p', 'tsconfig.generated.json'], { cwd: root, encoding: 'utf-8' });
  expect(compilation.status, `${compilation.stdout}${compilation.stderr}`).toBe(0);
});

it.live(
  'channel ingress generates a compiling, mounted route that its own boundary admits',
  () =>
    withFixture(
      Effect.fn(function* generates(root) {
        yield* scaffold(root, contextArguments);
        const file = (relative: string) =>
          Effect.promise(async () => await readFile(path.join(root, relative), 'utf-8'));

        expect(yield* file(`${ingressPath}/channel-gateway.ts`)).toMatch(
          /^\/\/ @generated by OntOS Codesmith channel-ingress v1\n\/\/ @ontos-channel-ingress-adapter commerce-storefront-api\n/u,
        );
        const handlers = yield* file(`${ingressPath}/context-ingress.ts`);
        expect(handlers).toContain("entrypointKey: 'commerce.storefront-api.api.context'");
        expect(handlers).toContain("channels: ['B2C', 'B2B'], routeKey: 'context.read'");
        expect(yield* file(`${contractsPath}/src/context.ts`)).toContain("'/storefront/v1/context'");
        expect(yield* file(`${verticalPath}/shared/api.ts`)).toContain('.addHttpApi(ContextChannelApi)');
        expect(yield* file(`${verticalPath}/api/index.ts`)).toContain('contextChannelIngressLive,');
        expect(yield* file(`${verticalPath}/api/index.ts`)).toContain('dataPlatform: { batch: { enabled: false } },');
        expect(yield* file(`${verticalPath}/server/modern.server.ts`)).toMatch(
          /^\/\/ @generated by OntOS Codesmith channel-ingress v1\n\/\/ @ontos-channel-ingress-server commerce-storefront-api\n/u,
        );
        expect(yield* file(`${verticalPath}/server/modern.server.ts`)).toBe(
          renderChannelIngressServer('commerce-storefront-api', []),
        );
        expect(yield* file(`${verticalPath}/tsconfig.json`)).toContain('"server"');
        expect(yield* file(`${verticalPath}/vertical.manifest.ts`)).toContain('context: ContextChannelApi,');
        expect(yield* file(`${verticalPath}/vertical.registration.ts`)).toContain(
          "context: () => import('./api/ingress/context-ingress.ts'),",
        );
        expect(
          channelIngressViolations(new Map(Object.entries(yield* snapshotTree(root, ignored))), verticalPath, slug),
        ).toEqual([]);

        yield* typecheckGenerated(root);
      }),
    ),
  { timeout: 240_000 },
);

it.live('channel ingress refuses to overwrite a generated or hand-written route or adapter', () =>
  withFixture(
    Effect.fn(function* overwrites(root) {
      yield* write(root, `${ingressPath}/channel-gateway.ts`, '// hand written\n');
      const beforeAdapter = yield* snapshotTree(root, ignored);
      expect(yield* refusal(scaffold(root, contextArguments))).toMatch(/refusing to overwrite/u);
      expect(yield* snapshotTree(root, ignored)).toEqual(beforeAdapter);

      yield* Effect.promise(async () => await rm(path.join(root, ingressPath, 'channel-gateway.ts')));
      yield* scaffold(root, contextArguments);
      const generated = yield* snapshotTree(root, ignored);
      expect(yield* refusal(scaffold(root, contextArguments))).toMatch(/refusing to overwrite/u);
      expect(yield* snapshotTree(root, ignored)).toEqual(generated);
    }),
  ),
);

const request = (vertical: string, group: string, channels: string) => [
  '--vertical',
  vertical,
  '--route-group',
  group,
  '--channels',
  channels,
];

it.live('channel ingress rejects traversal, undeclared routes and unknown Channels without writing', () =>
  withFixture(
    Effect.fn(function* rejects(root) {
      const before = yield* snapshotTree(root, ignored);
      const cases = [
        [request(slug, '../unsafe', 'B2C'), /lower-kebab-case/u],
        [request('../unsafe', 'context', 'B2C'), /lower-kebab-case|vertical/u],
        [request(slug, 'products', 'B2C'), /must declare 'products\.read'/u],
        [request(slug, 'context', 'B2C,B2C'), /distinct/u],
        [request(slug, 'context', 'WEB'), /distinct/u],
      ] as const;
      for (const [argumentsList, expected] of cases) {
        expect(yield* refusal(scaffold(root, argumentsList))).toMatch(expected);
        expect(yield* snapshotTree(root, ignored)).toEqual(before);
      }
    }),
  ),
);

it.live('channel ingress writes nothing when one owner slot or composition shape is invalid', () =>
  withFixture(
    Effect.fn(function* noPartialWrites(root) {
      const corrupt = Effect.fn(function* corrupt(relative: string, marker: string) {
        const target = path.join(root, relative);
        const source = yield* Effect.promise(async () => await readFile(target, 'utf-8'));
        expect(source).toContain(marker);
        yield* Effect.promise(async () => await writeFile(target, source.replace(marker, '// invalid'), 'utf-8'));
        const before = yield* snapshotTree(root, ignored);
        expect(yield* refusal(scaffold(root, contextArguments))).toMatch(/slot|factory/u);
        expect(yield* snapshotTree(root, ignored)).toEqual(before);
        yield* Effect.promise(async () => await writeFile(target, source, 'utf-8'));
      });
      yield* corrupt(`${verticalPath}/vertical.registration.ts`, '// <generated-module-registration-apis>');
      yield* corrupt(`${verticalPath}/api/index.ts`, '() =>\n  assembleEffectBffRuntime');
    }),
  ),
);

it.live('the channel boundary rejects hand-written routes, other handler shapes and foreign imports', () =>
  withFixture(
    Effect.fn(function* boundary(root) {
      yield* scaffold(root, contextArguments);
      const sources = new Map(Object.entries(yield* snapshotTree(root, ignored)));
      const violations = violationsAfterChange(sources);
      const handlers = `${ingressPath}/context-ingress.ts`;
      const contract = `${contractsPath}/src/context.ts`;
      const cases = [
        [handlers, (source: string) => source.replace(/publicRead\(/u, 'rawRead('), /publicRead, customerRead/u],
        [handlers, (source: string) => source.replace(/channels: \[[^\]]*\], /u, ''), /declared channels/u],
        [handlers, (source: string) => source.replace('// @generated', '// hand'), /scaffold:channel-ingress/u],
        [handlers, (source: string) => source.replace('storefrontChannelBoundaryLive(', 'other('), /behind/u],
        [contract, (source: string) => source.replace('/storefront/v1/context', '/context'), /storefront\/v<n>/u],
        [
          contract,
          (source: string) => source.replace('.middleware(StorefrontChannelBoundary)', ''),
          /ChannelBoundary/u,
        ],
        [`${ingressPath}/channel-gateway.ts`, () => '// hand written\n', /gateway adapter/u],
        [
          `${verticalPath}/api/extra.ts`,
          () =>
            "import { HttpRouter } from 'effect/http';\nexport const route = HttpRouter.add('GET', '/x', handler);\n",
          /hand-written route/u,
        ],
        [`${verticalPath}/src/leak.ts`, () => "import { x } from 'drizzle-orm';\n", /imports drizzle-orm/u],
        [`${verticalPath}/src/leak.ts`, () => "import { x } from '@app/catalog/api';\n", /imports @app\/catalog\/api/u],
        [
          `${verticalPath}/src/leak.ts`,
          () => "import { x } from '@app/core-runtime/db/client';\n",
          /core-runtime\/db/u,
        ],
        [`${verticalPath}/src/leak.ts`, () => "import { defineRead } from '@app/core-runtime';\n", /Action, Read/u],
        [
          `${verticalPath}/shared/api.ts`,
          (source: string) =>
            source.replace(
              '.addHttpApi(ContextChannelApi)',
              '.addHttpApi(ContextChannelApi)\n  .addHttpApi(HandWrittenApi)',
            ),
          /generated channel groups/u,
        ],
      ] as const;
      for (const [file, change, expected] of cases) {
        expect(violations(file, change), `${file} ${expected.source}`).toMatch(expected);
      }
    }),
  ),
);

it.live('the channel boundary cannot be bypassed around the generated route, gateway or runtime', () =>
  withFixture(
    Effect.fn(function* bypasses(root) {
      yield* scaffold(root, contextArguments);
      const sources = new Map(Object.entries(yield* snapshotTree(root, ignored)));
      const violations = violationsAfterChange(sources);
      const handlers = `${ingressPath}/context-ingress.ts`;
      const runtime = `${verticalPath}/api/index.ts`;
      const sharedApi = `${verticalPath}/shared/api.ts`;
      const server = `${verticalPath}/server/modern.server.ts`;
      const extra = `${verticalPath}/src/extra.ts`;
      const added = /adds a group or endpoint/u;
      const builder = /HttpApiBuilder/u;
      const gateway = /as imported from \.\/channel-gateway\.ts/u;
      const namespace = /whole of @app\/core-runtime/u;
      const batch = /batch endpoint/u;
      const bodies = /request bodies/u;
      const gatewayImport = 'publicRead, storefrontChannelBoundaryLive }';
      const cases = [
        [sharedApi, swap('.annotate(', '.add(ForeignGroup)\n  .annotate('), added],
        [runtime, append('export const wider = commerceStorefrontApiApi.add(ForeignGroup);'), added],
        [extra, () => 'export const wider = root.add(ForeignGroup);\n', added],
        [extra, () => 'export const wider = root.addHttpApi(ForeignApi);\n', added],
        [extra, () => 'export const wider = Context.add(ForeignGroup);\n', added],
        [extra, () => "export const live = HttpApiBuilder.group(api, 'x', build);\n", builder],
        [runtime, append('const builder = HttpApiBuilder;'), builder],
        [handlers, swap('.handle(', '.handleAll({}).handle('), /handleAll/u],
        [handlers, swap(gatewayImport, 'storefrontChannelBoundaryLive }'), gateway],
        [
          handlers,
          swap(gatewayImport, "storefrontChannelBoundaryLive }\nimport { publicRead } from './other.ts';\nimport {}"),
          gateway,
        ],
        [handlers, swap(gatewayImport, 'other as publicRead, storefrontChannelBoundaryLive }'), gateway],
        [handlers, append('{ const publicRead = (_declaration: object, load: object) => load; }'), gateway],
        [
          handlers,
          append('const wrap = (storefrontChannelBoundaryLive: object) => storefrontChannelBoundaryLive;'),
          gateway,
        ],
        [extra, () => "import * as core from '@app/core-runtime';\n", namespace],
        [extra, () => "import type * as core from '@app/core-runtime/errors';\n", namespace],
        [extra, () => "export * from '@app/core-runtime';\n", namespace],
        [extra, () => "export * as core from '@app/core-runtime';\n", namespace],
        [extra, () => "export const core = import('@app/core-runtime');\n", namespace],
        [extra, () => "export { defineRead } from '@app/core-runtime';\n", /Action, Read/u],
        [runtime, swap('batch: { enabled: false }', 'batch: { enabled: true }'), batch],
        [runtime, append('export const open = assembleEffectBffRuntime({ api, handlers });'), batch],
        [runtime, append('export const open = defineEffectBff({ api, layer });'), batch],
        [`${verticalPath}/modern.config.ts`, () => 'export default { dataPlatform: {} };\n', batch],
        [server, () => '', bodies],
        [server, swap("path: '*'", "path: '/other'"), bodies],
        [`${verticalPath}/server/extra.ts`, () => 'export default {};\n', bodies],
      ] as const;
      for (const [index, [file, change, expected]] of cases.entries()) {
        expect(violations(file, change), `bypass ${index} in ${file}`).toMatch(expected);
      }

      const controls = [
        "import { Context } from 'effect';\nexport const references = Context.add(base, tag, value);\n",
        "import type { TenantModuleEntrypoint } from '@app/core-runtime';\nexport type Entry = TenantModuleEntrypoint;\n",
        "import * as Schema from 'effect/Schema';\nexport * from './data.ts';\nexport const text = Schema.String;\n",
      ];
      for (const control of controls) {
        expect(
          violations(extra, () => control),
          control,
        ).toBe('');
      }
    }),
  ),
);

it.live('the channel runtime may intercept requests only with the JSON body seam', () =>
  withFixture(
    Effect.fn(function* jsonBodySeam(root) {
      yield* scaffold(root, contextArguments);
      const sources = new Map(Object.entries(yield* snapshotTree(root, ignored)));
      const violations = violationsAfterChange(sources);
      const runtime = `${verticalPath}/api/index.ts`;
      const batching = 'dataPlatform: { batch: { enabled: false } },';
      const intercepting = (hook: string, definition: string) => (source: string) => {
        const property = `${batching}\n    interceptRequest: ${hook},`;
        return `${definition}\n${swap(batching, property)(source)}`;
      };
      const seam = 'leaveJsonBodyToHttpApi';

      expect(violations(runtime, intercepting(seam, CHANNEL_JSON_BODY_SEAM))).toBe('');
      const answeringEarly = CHANNEL_JSON_BODY_SEAM.replace('return next();', 'return new Response();');
      const controls = [
        intercepting(seam, ''),
        intercepting(seam, answeringEarly),
        intercepting('answerEarly', CHANNEL_JSON_BODY_SEAM),
        intercepting(seam, `${CHANNEL_JSON_BODY_SEAM}\nexport const other = { interceptRequest: undefined };`),
      ];
      for (const [index, control] of controls.entries()) {
        expect(violations(runtime, control), `control ${index}`).toMatch(/JSON body seam|batch endpoint/u);
      }
    }),
  ),
);

it.live('channel ingress refuses a hand-written server file without writing', () =>
  withFixture(
    Effect.fn(function* serverFile(root) {
      yield* write(root, `${verticalPath}/server/modern.server.ts`, 'export default {};\n');
      const before = yield* snapshotTree(root, ignored);
      expect(yield* refusal(scaffold(root, contextArguments))).toMatch(/refusing to overwrite/u);
      expect(yield* snapshotTree(root, ignored)).toEqual(before);
    }),
  ),
);

const readAccess = "access: 'read'";
const writeAccess = "access: 'write'";
const accessClass = /access class/u;
const profileGroup = 'retail-profile';
const addressBookGroup = 'retail-address-book';
const endpointsFlag = '--endpoints';
const retailReadArguments = [
  ...request(slug, profileGroup, 'B2C'),
  endpointsFlag,
  'read=GET:retail-profiles/:profileId,address.read=GET:retail-profiles/:profileId/addresses/:addressId',
];
const retailChangeArguments = [
  ...request(slug, addressBookGroup, 'B2C'),
  endpointsFlag,
  'add=POST:retail-profiles/:profileId/addresses,set-default-billing=PUT:retail-profiles/:profileId/address-defaults/billing',
];

it.live(
  'channel ingress generates typed customer reads and changes behind the session handoff',
  () =>
    withFixture(
      Effect.fn(function* customerRoutes(root) {
        yield* scaffold(root, contextArguments);
        yield* scaffold(root, retailReadArguments);
        yield* scaffold(root, retailChangeArguments);
        const file = (relative: string) =>
          Effect.promise(async () => await readFile(path.join(root, relative), 'utf-8'));

        const readHandlers = `${ingressPath}/${profileGroup}-ingress.ts`;
        const changeHandlers = `${ingressPath}/${addressBookGroup}-ingress.ts`;
        const reads = yield* file(readHandlers);
        expect(reads).toContain(readAccess);
        expect(reads).toContain("customerRead({ channels: ['B2C'], routeKey: 'retail-profile.address.read' }");
        const changes = yield* file(changeHandlers);
        expect(changes).toContain(writeAccess);
        expect(changes).toContain("customerAction({ channels: ['B2C'], routeKey: 'retail-address-book.add' }");
        const contract = yield* file(`${contractsPath}/src/${addressBookGroup}.ts`);
        expect(contract).toContain(
          "HttpApiEndpoint.put('set-default-billing', '/storefront/v1/retail-profiles/:profileId/address-defaults/billing'",
        );
        expect(yield* file(`${contractsPath}/src/${profileGroup}.ts`)).toContain('addressId: ');
        // The server guard lists exactly the published changes, so Node loads it without the composition.
        expect(publishedChangesOf(yield* file(`${verticalPath}/server/modern.server.ts`))).toEqual([
          { method: 'PUT', path: '/storefront/v1/retail-profiles/:profileId/address-defaults/billing' },
          { method: 'POST', path: '/storefront/v1/retail-profiles/:profileId/addresses' },
        ]);
        const sources = new Map(Object.entries(yield* snapshotTree(root, ignored)));
        expect(channelIngressViolations(sources, verticalPath, slug)).toEqual([]);

        const violations = violationsAfterChange(sources);
        expect(violations(changeHandlers, swap(writeAccess, readAccess))).toMatch(accessClass);
        expect(violations(readHandlers, swap(readAccess, writeAccess))).toMatch(accessClass);
        expect(violations(changeHandlers, (source) => source.replace('customerAction(', 'customerRead('))).toMatch(
          accessClass,
        );
        yield* typecheckGenerated(root);
      }),
    ),
  { timeout: 240_000 },
);

const publicFlag = '--public-endpoints';
const productArguments = [
  ...request(slug, 'products', 'B2C'),
  publicFlag,
  'list=GET:products,detail=GET:products/:productId',
];

it.live(
  'channel ingress generates public reads with path and query selectors and no customer session',
  () =>
    withFixture(
      Effect.fn(function* publicRoutes(root) {
        yield* scaffold(root, contextArguments);
        yield* scaffold(root, productArguments);
        const file = (relative: string) =>
          Effect.promise(async () => await readFile(path.join(root, relative), 'utf-8'));

        const handlers = yield* file(`${ingressPath}/products-ingress.ts`);
        expect(handlers).toContain(readAccess);
        expect(handlers).toContain("publicRead({ channels: ['B2C'], routeKey: 'products.list' }");
        expect(handlers).toContain("publicRead({ channels: ['B2C'], routeKey: 'products.detail' }");
        expect(handlers).not.toContain('customer');
        const contract = yield* file(`${contractsPath}/src/products.ts`);
        expect(contract).toContain("HttpApiEndpoint.get('detail', '/storefront/v1/products/:productId'");
        expect(contract).toContain('productId: selector,');
        expect(contract).toContain('query: StorefrontProductsListQuerySchema,');
        // The adapter delegates at Tenant scope for an owner that forbids a Legal Entity.
        expect(yield* file(`${ingressPath}/channel-gateway.ts`)).toContain(
          "legalEntityScope: StorefrontDelegationScope = 'subject'",
        );
        const sources = new Map(Object.entries(yield* snapshotTree(root, ignored)));
        expect(channelIngressViolations(sources, verticalPath, slug)).toEqual([]);
        yield* typecheckGenerated(root);
      }),
    ),
  { timeout: 240_000 },
);

it.live('channel ingress refuses a public change or a group with both endpoint lists without writing', () =>
  withFixture(
    Effect.fn(function* refusesPublicEndpoints(root) {
      yield* scaffold(root, contextArguments);
      const before = yield* snapshotTree(root, ignored);
      const cases = [
        [[publicFlag, 'list=POST:products'], /public endpoint is a GET read/u],
        [[publicFlag, 'list=GET:products', endpointsFlag, 'detail=GET:products/:productId'], /either/u],
        [[publicFlag, 'other=GET:products'], /must declare 'products\.other'/u],
      ] as const;
      for (const [flags, expected] of cases) {
        expect(yield* refusal(scaffold(root, [...request(slug, 'products', 'B2C'), ...flags]))).toMatch(expected);
        expect(yield* snapshotTree(root, ignored)).toEqual(before);
      }
    }),
  ),
);

it.live('channel ingress refuses undeclared, mixed or unsafe customer endpoints without writing', () =>
  withFixture(
    Effect.fn(function* refusesEndpoints(root) {
      yield* scaffold(root, contextArguments);
      const before = yield* snapshotTree(root, ignored);
      const cases = [
        [profileGroup, 'unknown=GET:retail-profiles/:profileId', /must declare 'retail-profile\.unknown'/u],
        [profileGroup, 'read=GET:retail-profiles/../me', /endpoint/u],
        [profileGroup, 'read=DELETE:retail-profiles/:profileId', /endpoint/u],
        [profileGroup, 'read=GET:/retail-profiles/:profileId', /endpoint/u],
        [addressBookGroup, 'add=POST:a,update=GET:b', /one access class/u],
        [addressBookGroup, 'add=POST:a,add=PUT:b', /distinct/u],
      ] as const;
      for (const [group, endpoints, expected] of cases) {
        expect(
          yield* refusal(scaffold(root, [...request(slug, group, 'B2C'), endpointsFlag, endpoints])),
          endpoints,
        ).toMatch(expected);
        expect(yield* snapshotTree(root, ignored)).toEqual(before);
      }
    }),
  ),
);
