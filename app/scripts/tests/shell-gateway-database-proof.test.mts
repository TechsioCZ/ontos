import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import { Effect, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import { provedShellGatewayDatabaseSources } from '../shell-gateway-database-proof.mts';
import { freezePrograms } from './support/frozen-syntax.mts';

const nativeRuntimeEntry = 'apps/shell-super-app/api/index.ts';
const nativeTransportEntry = 'apps/shell-super-app/api/symmy/transport.ts';
const paymentTransportEntry = 'apps/shell-super-app/api/payment-gateway/transport.ts';
const fixtureRoot = '/issuer-proof';
const rootFile = `${fixtureRoot}/apps/shell-super-app/api/index.ts`;
const helperFile = `${fixtureRoot}/apps/shell-super-app/api/auth/evidence.ts`;
const sharedFile = `${fixtureRoot}/packages/shared-contracts/src/index.ts`;
const coreFile = `${fixtureRoot}/packages/core-runtime/src/db/client.ts`;
const helperSource = `import { CoreDatabase } from '@app/core-runtime/db/client';
import { Effect } from 'effect';
import { sql } from 'drizzle-orm';
export const evidence = Effect.fn('evidence')(function* () {
 const database = yield* CoreDatabase;
 return yield* database.executor.transaction(Effect.fn('facts')(function* (transaction) {
  return yield* transaction.execute(sql\`select tenant_id from core.api_key_principals\`);
 }));
});`;
const publishedGroupMount = 'Layer.mergeAll(group)';
const registeredRoot = `import { Layer } from 'effect';
import { HttpApi, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { GatewayContextApiGroup } from '@app/shared-contracts';
import { evidence } from './auth/evidence.ts';
const api = HttpApi.make('shell').add(GatewayContextApiGroup);
export const makeRuntime = () => {
 const group = HttpApiBuilder.group(api, 'gatewayContext', handlers => handlers
  .handle('issueGatewayContext', () => evidence())
  .handle('issueApiKeyGatewayContext', () => evidence())
  .handle('issueDelegatedGatewayContext', () => evidence()));
 const handlers = Layer.mergeAll(group);
 return assembleEffectBffRuntime({ api, handlers });
};
export const argumentsTuple = Object.freeze([] as const);
const runtime = makeRuntime(...argumentsTuple);
export default runtime;`;
const fixtureSources = (): Map<string, string> =>
  new Map([
    [rootFile, registeredRoot],
    [helperFile, helperSource],
    [
      sharedFile,
      `import { HttpApiGroup } from '@modern-js/bff-effect/effect-client';
export const GatewayContextApiGroup = HttpApiGroup.make('gatewayContext');
export const shellGatewayContextContract = { ownerId: 'shell-super-app' } as const;`,
    ],
    [coreFile, 'export class CoreDatabase {}'],
  ]);
const fixtureExports = new Map([
  ['@app/shared-contracts', sharedFile],
  ['@app/core-runtime/db/client', coreFile],
]);
const proveFixture = (sources: ReadonlyMap<string, string>) =>
  Effect.gen(function* fixtureProof() {
    const path = yield* Path.Path;
    return [...provedShellGatewayDatabaseSources(sources, fixtureRoot, path, fixtureExports)];
  });

interface ShellIssuerProofQuery {
  readonly id: number;
  readonly overrides: readonly (readonly [string, string])[];
  readonly removed: readonly string[];
}

it.layer(Path.layer)((suite) => {
  suite.effect('proves the actual registered issuer role rather than an auth directory', () => {
    const sources = fixtureSources();
    freezePrograms(sources);
    return proveFixture(sources).pipe(Effect.map((result) => expect(result).toEqual([helperFile])));
  });

  suite.effect.each([
    'Layer.empty.pipe(Layer.provideMerge(group))',
    'Layer.provideMerge(Layer.empty, group)',
    'Layer.mergeAll(group).pipe(Layer.provide(Layer.empty))',
  ])('preserves actual published Layer outputs: %s', (mount) => {
    const sources = fixtureSources();
    sources.set(rootFile, registeredRoot.replace(publishedGroupMount, mount));
    return proveFixture(sources).pipe(Effect.map((result) => expect(result).toEqual([helperFile])));
  });

  suite.effect.each([
    ['unmounted group', registeredRoot.replace(publishedGroupMount, 'Layer.mergeAll(unrelated)')],
    ['dependency-only group', registeredRoot.replace(publishedGroupMount, 'Layer.empty.pipe(Layer.provide(group))')],
    [
      'uncurried dependency-only group',
      registeredRoot.replace(publishedGroupMount, 'Layer.provide(Layer.empty, group)'),
    ],
    ['unregistered runtime', registeredRoot.replace('export default runtime', 'export default unrelated')],
    [
      'conditional assembly return',
      registeredRoot.replace('return assembleEffectBffRuntime', 'if (false) return assembleEffectBffRuntime'),
    ],
    ['forged builder', registeredRoot.replace("from '@modern-js/bff-effect/effect-edge'", "from 'fake-framework'")],
    ['mutated namespace', `${registeredRoot}\nLayer.mergeAll = replacement;`],
    ['deleted native method', `${registeredRoot}\ndelete Layer.mergeAll;`],
    [
      'duplicate assembly handlers',
      registeredRoot.replace('{ api, handlers }', '{ api, handlers, "handlers": unrelated }'),
    ],
    ['mutable root factory', registeredRoot.replace('export const makeRuntime', 'export let makeRuntime')],
  ] as const)('rejects %s', ([_name, source]) => {
    const sources = fixtureSources();
    sources.set(rootFile, source);
    return proveFixture(sources).pipe(Effect.map((result) => expect(result).toEqual([])));
  });

  suite.effect.each([
    [
      'returned database',
      helperSource.replace(
        'return yield* database.executor.transaction',
        'return database;\n yield* database.executor.transaction',
      ),
    ],
    [
      'returned executor',
      `${helperSource}\nexport const executor = Effect.gen(function* () { const database = yield* CoreDatabase; return database.executor; });`,
    ],
    [
      'returned transaction',
      helperSource.replace('return yield* transaction.execute', 'return transaction;\n yield* transaction.execute'),
    ],
    [
      'transaction closure',
      helperSource.replace('return yield* transaction.execute', 'return () => transaction.execute'),
    ],
    ['second driver', `${helperSource}\nimport { Pool } from 'pg';`],
    ['raw tag export', `${helperSource}\nexport { CoreDatabase };`],
    ['local function alias escape', `${helperSource}\nexport const leaked = evidence;`],
    ['local business function consumer', `${helperSource}\nexport const directBusiness = () => evidence();`],
  ] as const)('rejects capability escape through %s', ([_name, source]) => {
    const sources = fixtureSources();
    sources.set(helperFile, source);
    return proveFixture(sources).pipe(Effect.map((result) => expect(result).toEqual([])));
  });

  suite.effect.each([
    ['business Action', "import { evidence } from '../api/auth/evidence.ts'; export const action = () => evidence();"],
    ['function alias escape', "import { evidence } from '../api/auth/evidence.ts'; export const leaked = evidence;"],
    ['reexport', "export { evidence } from '../api/auth/evidence.ts';"],
    ['star reexport', "export * from '../api/auth/evidence.ts';"],
    ['dynamic import', "export const imported = import('../api/auth/evidence.ts');"],
    ['template import', 'export const imported = import(`../api/auth/evidence.ts`);'],
    ['concat import', "export const imported = import('../api/auth/' + 'evidence.ts');"],
    ['const alias import', "const target = '../api/auth/evidence.ts'; export const imported = import(target);"],
    [
      'template substitution import',
      `const directory = '../api/auth/'; export const imported = import(\`\${directory}evidence.ts\`);`,
    ],
  ] as const)('rejects an additional %s consumer', ([_name, source]) => {
    const sources = fixtureSources();
    sources.set(`${fixtureRoot}/apps/shell-super-app/business/action.ts`, source);
    return proveFixture(sources).pipe(Effect.map((result) => expect(result).toEqual([])));
  });
});
const shellIssuerProofWorker = `
(async () => {
  const { parentPort, workerData } = await import('node:worker_threads');
  try {
    const { Effect, Path } = await import('effect');
    const { shellGatewayDatabaseProofSession } = await import(workerData.moduleUrl);
    const purePath = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* Path.Path;
      }).pipe(Effect.provide(Path.layer)),
    );
    const proof = shellGatewayDatabaseProofSession();
    const base = new Map(workerData.baseEntries);
    const packageExports = new Map(workerData.exportEntries);
    for (const query of workerData.queries) {
      const sources = new Map(base);
      for (const file of query.removed) {
        sources.delete(file);
      }
      for (const [file, source] of query.overrides) {
        sources.set(file, source);
      }
      const result = [...proof.prove(sources, workerData.root, purePath, packageExports)];
      parentPort.postMessage({ id: query.id, result });
    }
  } catch (cause) {
    const detail =
      cause !== null && typeof cause === 'object'
        ? ('stack' in cause && cause.stack) || ('message' in cause && cause.message) || 'unknown worker error'
        : String(cause);
    parentPort.postMessage({
      error: String(detail),
    });
  } finally {
    parentPort.close();
  }
})();
`;

const proveShellIssuerQueries = (
  sources: ReadonlyMap<string, string>,
  root: string,
  packageExports: ReadonlyMap<string, string>,
  queries: readonly ReadonlyMap<string, string>[],
  signal: AbortSignal,
): Promise<readonly (readonly string[])[]> => {
  if (queries.length === 0) {
    return Promise.resolve([]);
  }
  const specs: ShellIssuerProofQuery[] = queries.map((query, id) => {
    const overrides: [string, string][] = [];
    const removed: string[] = [];
    for (const file of sources.keys()) {
      if (!query.has(file)) {
        removed.push(file);
      }
    }
    for (const [file, source] of query) {
      if (sources.get(file) !== source) {
        overrides.push([file, source]);
      }
    }
    return { id, overrides, removed };
  });
  // The tooling runner has four vCPUs; cap the pool so concurrent shard files do not spawn unbounded threads.
  const workerCount = Math.min(specs.length, availableParallelism(), 4);
  const buckets: ShellIssuerProofQuery[][] = Array.from({ length: workerCount }, () => []);
  for (const spec of specs) {
    buckets[spec.id % workerCount]?.push(spec);
  }
  const moduleUrl = pathToFileURL(nodePath.join(root, 'scripts/shell-gateway-database-proof.mts')).href;
  const results: (readonly string[])[] = Array.from({ length: specs.length });
  const workers: Worker[] = [];
  const { promise, reject, resolve } = Promise.withResolvers<readonly (readonly string[])[]>();
  let settled = false;
  let pending = workerCount;
  let completed = 0;
  const fail = (cause: Error) => {
    if (settled) {
      return;
    }
    settled = true;
    for (const worker of workers) {
      void worker.terminate();
    }
    reject(cause);
  };
  const onAbort = () => {
    fail(new Error('Shell issuer proof aborted'));
  };
  if (signal.aborted) {
    onAbort();
    return promise;
  }
  signal.addEventListener('abort', onAbort, { once: true });
  const startWorker = (bucket: ShellIssuerProofQuery[]): void => {
    const worker = new Worker(shellIssuerProofWorker, {
      eval: true,
      workerData: {
        baseEntries: [...sources],
        exportEntries: [...packageExports],
        moduleUrl,
        queries: bucket,
        root,
      },
    });
    workers.push(worker);
    worker.on('message', (message: { error?: string; id?: number; result?: readonly string[] }) => {
      if (settled) {
        return;
      }
      if (message.error !== undefined) {
        fail(new Error(message.error));
        return;
      }
      if (message.id === undefined || message.result === undefined) {
        fail(new Error('Malformed Shell issuer proof worker message'));
        return;
      }
      if (message.id < 0 || message.id >= specs.length || results[message.id] !== undefined) {
        fail(new Error('Unexpected Shell issuer proof worker message'));
        return;
      }
      results[message.id] = message.result;
      completed += 1;
      if (completed === specs.length) {
        settled = true;
        signal.removeEventListener('abort', onAbort);
        for (const running of workers) {
          void running.terminate();
        }
        resolve(results);
      }
    });
    worker.on('error', fail);
    worker.on('exit', (code) => {
      if (settled) {
        return;
      }
      if (code !== 0) {
        fail(new Error(`Shell issuer proof worker exited with code ${code}`));
        return;
      }
      pending -= 1;
      if (pending === 0) {
        setImmediate(() => {
          if (settled) {
            return;
          }
          if (completed === specs.length) {
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve(results);
            return;
          }
          fail(new Error('Shell issuer proof worker exited before returning all results'));
        });
      }
    });
  };
  for (const bucket of buckets) {
    startWorker(bucket);
  }
  return promise;
};

it.layer(Path.layer, { excludeTestServices: true })((suite) => {
  suite.effect('needs no database exception for the current Shell issuer adapters', () =>
    Effect.gen(function* actualShellIssuerProof() {
      const root = nodePath.resolve(import.meta.dirname, '../..');
      const sources = new Map<string, string>();
      const directories = [
        'apps/shell-super-app/api',
        'apps/shell-super-app/shared',
        'packages/shared-contracts/src',
        'packages/core-runtime/src/db',
      ];
      for (const directory of directories) {
        const absolute = nodePath.join(root, directory);
        const entries = yield* Effect.tryPromise(() => readdir(absolute, { recursive: true }));
        for (const entry of entries) {
          if (/\.[cm]?tsx?$/u.test(entry)) {
            const file = nodePath.join(absolute, entry);
            sources.set(file, readFileSync(file, 'utf-8'));
          }
        }
      }
      const exports = new Map([
        ['@app/shared-contracts', nodePath.join(root, 'packages/shared-contracts/src/index.ts')],
        ['@app/shared-contracts/symmy', nodePath.join(root, 'packages/shared-contracts/src/symmy/index.ts')],
        ['@app/core-runtime/db/client', nodePath.join(root, 'packages/core-runtime/src/db/client.ts')],
      ]);
      // The route-scope adapter delegates to GatewayNativeEvidence. A database read placed in the workload check it
      // exports is proved only through the Symmy group's authentication, which admits before any request is decoded.
      const routeScope = nodePath.join(root, 'apps/shell-super-app/api/auth/gateway-symmy-route-scope.ts');
      const reexportedWorkload = "  requireSymmyRouteWorkload,\n} from './gateway-symmy-route-proof.ts';\n";
      const routeScopeQuery = new Map([
        ...sources,
        [
          routeScope,
          (sources.get(routeScope) ?? '').replace(
            reexportedWorkload,
            `} from './gateway-symmy-route-proof.ts';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { sql } from 'drizzle-orm';
export const requireSymmyRouteWorkload = Effect.fn('SymmyRouteScope.requireWorkload')(function* requireWorkload(
  principal: TrustedPrincipalContext,
  route: string,
) {
  const database = yield* CoreDatabase;
  return yield* database.executor.transaction(Effect.fn('facts')(function* (transaction) {
    return yield* transaction.execute(sql\`select \${principal.principalId}, \${route}\`);
  }));
});
`,
          ),
        ],
      ]);
      const runtime = nodePath.join(root, nativeRuntimeEntry);
      const transport = nodePath.join(root, nativeTransportEntry);
      const shellApi = nodePath.join(root, 'apps/shell-super-app/shared/api.ts');
      const unmountedAuthentication = { file: shellApi, from: '  .middleware(SymmyAuthentication)\n', to: '' };
      const symmyMutations = [
        // The SymmyIngress Layer configures no admit.
        [{ file: runtime, from: '      return {\n        admit:', to: '      if (false) return {\n        admit:' }],
        // The SymmyIngress Layer is merged beside the Symmy handlers instead of provided to them.
        [
          {
            file: runtime,
            from: '      Layer.provide(symmyIngressLive),\n    ),\n',
            to: '    ),\n    symmyIngressLive,\n',
          },
        ],
        // The Symmy handlers are not mounted.
        [{ file: runtime, from: 'SymmyIngressHandlersLive.pipe(', to: 'unregisteredHandlers.pipe(' }],
        // SymmyIngress is not a Context.Service.
        [{ file: transport, from: 'Context.Service<', to: 'forgedContext.Service<' }],
        // The Symmy group is not built on the public route inventory.
        [{ file: shellApi, from: "from '@app/shared-contracts/symmy'", to: "from '@app/foreign-contracts/symmy'" }],
        // The root Layer configures another service than SymmyIngress.
        [
          {
            file: runtime,
            from: 'const symmyIngressLive = Layer.effect(\n    SymmyIngress,',
            to: 'const symmyIngressLive = Layer.effect(\n    foreignService,',
          },
        ],
        // The authentication middleware is declared but not mounted on the Symmy group.
        [unmountedAuthentication],
        // An endpoint is added after the authentication middleware, so it runs without it.
        [
          {
            file: shellApi,
            from: '    sellerVatDeclarationsFixtureBatchEndpoint,\n  )\n  .middleware(SymmySchemaError)\n  .middleware(SymmyAuthentication)\n',
            to: '  )\n  .middleware(SymmySchemaError)\n  .middleware(SymmyAuthentication)\n  .add(sellerVatDeclarationsFixtureBatchEndpoint)\n',
          },
        ],
        // Only the job endpoint carries the authentication middleware.
        [
          unmountedAuthentication,
          { file: shellApi, from: 'symmyJobOptions);', to: 'symmyJobOptions).middleware(SymmyAuthentication);' },
        ],
        // The authentication middleware wraps the defect boundary instead of running inside it.
        [
          {
            file: shellApi,
            from: '  .middleware(SymmyAuthentication)\n  .middleware(SymmyDefectBoundary);',
            to: '  .middleware(SymmyDefectBoundary)\n  .middleware(SymmyAuthentication);',
          },
        ],
        // The mounted schema-error middleware also declares security, with two schemes instead of one.
        [
          {
            file: nodePath.join(root, 'apps/shell-super-app/api/symmy/contract.ts'),
            from: "import { HttpApiMiddleware } from 'effect/http-api';",
            to: "import { HttpApiMiddleware, HttpApiSecurity } from 'effect/http-api';",
          },
          {
            file: nodePath.join(root, 'apps/shell-super-app/api/symmy/contract.ts'),
            from: '{ error: SymmyInvalidProblemSchema },',
            to: '{ error: SymmyInvalidProblemSchema, security: { bearer: HttpApiSecurity.bearer, basic: HttpApiSecurity.basic } },',
          },
        ],
        // An unresolvable extra middleware cannot be assumed to be non-security.
        [{ file: shellApi, from: '.middleware(SymmySchemaError)', to: '.middleware(unknownMiddleware)' }],
        // The authentication Layer admits through a forged service.
        [
          {
            file: runtime,
            from: '    const ingress = yield* SymmyIngress;\n',
            to: '    const ingress = yield* forgedIngress;\n',
          },
        ],
        // The admission calls a renamed method.
        [
          {
            file: transport,
            from: '.admit(rawKey, yield* HttpServerRequest.HttpServerRequest, route)',
            to: '.foreignAdmit(rawKey, yield* HttpServerRequest.HttpServerRequest, route)',
          },
        ],
        // The admitting function is not the handler of the middleware's security scheme.
        [
          {
            file: runtime,
            from: '    return {\n      apiKey: (httpEffect',
            to: '    return {\n      bearer: (httpEffect',
          },
        ],
        // A second Layer implements the authentication middleware without admitting.
        [
          {
            file: runtime,
            from: '          SymmyIngressAuthenticationLive,\n',
            to: '          SymmyIngressAuthenticationLive,\n          Layer.succeed(SymmyAuthentication, { apiKey: (httpEffect) => httpEffect }),\n',
          },
        ],
        // The admitting Layer is provided to the payment handlers instead of the Symmy handlers.
        [
          { file: runtime, from: '          SymmyIngressAuthenticationLive,\n', to: '' },
          {
            file: runtime,
            from: '          paymentGatewayRelayLive,\n',
            to: '          paymentGatewayRelayLive,\n          SymmyIngressAuthenticationLive,\n',
          },
        ],
        // The authentication middleware is declared on another group.
        [
          unmountedAuthentication,
          {
            file: shellApi,
            from: '.add(PaymentNotificationsGroup.middleware(PaymentNotificationBoundary))',
            to: '.add(PaymentNotificationsGroup.middleware(SymmyAuthentication).middleware(PaymentNotificationBoundary))',
          },
        ],
        // A handler of another group admits through SymmyIngress.
        [
          unmountedAuthentication,
          {
            file: nodePath.join(root, paymentTransportEntry),
            from: "import { ShellAuthenticationApi } from '../../shared/api.ts';\n",
            to: "import { ShellAuthenticationApi } from '../../shared/api.ts';\nimport { SymmyIngress } from '../symmy/transport.ts';\n",
          },
          {
            file: nodePath.join(root, paymentTransportEntry),
            from: '  const relayService = yield* PaymentGatewayRelay;\n',
            to: '  const symmyIngress = yield* SymmyIngress;\n  yield* symmyIngress.admit(apiKey.value, yield* HttpServerRequest.HttpServerRequest, notification.routeKey);\n  const relayService = yield* PaymentGatewayRelay;\n',
          },
        ],
        // A Symmy handler admits after the request is decoded instead of the middleware.
        [
          unmountedAuthentication,
          {
            file: transport,
            from: '    const ingress = yield* SymmyIngress;\n',
            to: "    const ingress = yield* SymmyIngress;\n    yield* ingress.admit(Redacted.value(credential), yield* HttpServerRequest.HttpServerRequest, 'job');\n",
          },
        ],
        // A Symmy handler imports a route-scope database function directly.
        [
          {
            file: transport,
            from: "import { SymmyAdmittedCaller } from './admitted-caller.ts';\n",
            to: "import { SymmyAdmittedCaller } from './admitted-caller.ts';\nimport { requireSymmyRouteWorkload } from '../auth/gateway-symmy-route-scope.ts';\n",
          },
          {
            file: transport,
            // The job handler also passes its paging query, so the replaced text names it.
            from: ".handle('job', ({ params, query }) => handlePoll({ ...query, id: params.id, route: 'job' }))",
            to: ".handle('job', ({ params }) => requireSymmyRouteWorkload(params.id, 'job'))",
          },
        ],
        // The security handler calls a route-scope database function outside the admission.
        [
          {
            file: runtime,
            from: '        httpEffect.pipe(\n          Effect.provideServiceEffect(\n            SymmyAdmittedCaller',
            to: '        httpEffect.pipe(\n          Effect.tap(() => requireSymmyRouteWorkload(credential, endpoint.identifier)),\n          Effect.provideServiceEffect(\n            SymmyAdmittedCaller',
          },
        ],
      ];
      const proofQueries: ReadonlyMap<string, string>[] = [sources, routeScopeQuery];
      for (const mutation of symmyMutations) {
        const mutated = new Map(routeScopeQuery);
        for (const change of mutation) {
          const original = mutated.get(change.file) ?? '';
          expect(original.includes(change.from), change.from).toBe(true);
          mutated.set(change.file, original.replace(change.from, change.to));
        }
        proofQueries.push(mutated);
      }
      const proofResults = yield* Effect.tryPromise((signal) =>
        proveShellIssuerQueries(sources, root, exports, proofQueries, signal),
      );
      const [initialProof, routeScopeProof, ...mutationProofs] = proofResults;
      expect(initialProof).toEqual([]);
      expect(routeScopeProof).toEqual([routeScope]);
      for (const mutationProof of mutationProofs) {
        expect(mutationProof).toEqual([]);
      }
    }),
  );
});
