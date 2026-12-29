import path from 'node:path';

import { encodeModuleCredentialHandover } from '../../zerops/module-credentials.mts';
import { build } from 'esbuild';
import { Deferred, Effect, Fiber, FileSystem, Option, Redacted, Schema, Stream } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

/**
 * TEST-ONLY: an owner's API or worker host as its own Node process, started from its source and bundled here with a plain
 * esbuild run, NOT the deployment's bundle. The process sees only the environment it is given. Its `fetch` sends
 * the origins the test names, the provider's among them, to a loopback peer.
 */

const workspaceRoot = path.resolve(import.meta.dirname, '../../..');
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const LISTENING = /^OWNER_API_LISTENING (?<port>\d+)$/mu;

const bannerFor = (redirected: ReadonlyMap<string, string>) => `
import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);
const __ownerFetch = globalThis.fetch;
const __ownerRedirects = new Map(${json([...redirected])});
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const target = __ownerRedirects.get(url.origin);
  const moved = new URL(target ?? url.origin);
  if (moved.hostname !== '127.0.0.1' || ![...__ownerRedirects.values()].includes(moved.origin)) {
    return Promise.reject(new Error('Unexpected owner destination'));
  }
  moved.pathname = url.pathname;
  moved.search = url.search;
  return __ownerFetch(input instanceof Request ? new Request(moved, input) : moved, { ...init, redirect: 'error' });
};
`;

/** The owner's own default runtime behind a loopback listener; requests carry the public origin the process is given. */
const apiEntry = (publicOrigin: string) => `
import { createServer } from 'node:http';
const { default: apiRuntime } = await import('./api/index.ts');

const { handler } = apiRuntime.createHandler();
const answer = async (incoming, outgoing) => {
  const chunks = [];
  for await (const chunk of incoming) chunks.push(chunk);
  const headers = Object.entries(incoming.headers).map(([name, value]) => [name, String(value)]);
  const response = await handler(
    new Request(new URL(incoming.url, ${json(publicOrigin)}), {
      body: chunks.length === 0 ? undefined : Buffer.concat(chunks),
      headers: headers.filter(([name]) => !['connection', 'content-length', 'host', 'transfer-encoding'].includes(name)),
      method: incoming.method,
    }),
  );
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  outgoing.end(Buffer.from(await response.arrayBuffer()));
};
const server = createServer((incoming, outgoing) => {
  answer(incoming, outgoing).catch(() => {
    console.error('OWNER_API_FAILED');
    outgoing.destroy();
  });
});
server.listen(0, '127.0.0.1', () => console.log('OWNER_API_LISTENING ' + server.address().port));
process.on('SIGTERM', () => process.exit(0));
`;

/** Bundles of one test, whose processes reach each origin of `redirected` at its value, in a directory that lives as long as its scope. */
export const makeOwnerBundles = Effect.fn('OwnerProcesses.bundles')(function* bundles(
  redirected: ReadonlyMap<string, string>,
) {
  const files = yield* FileSystem.FileSystem;
  const cache = path.join(workspaceRoot, 'node_modules/.cache');
  yield* files.makeDirectory(cache, { recursive: true });
  const directory = yield* files.makeTempDirectoryScoped({ directory: cache, prefix: 'owner-processes-' });
  const bundle = Effect.fn('OwnerProcesses.bundle')(function* bundled(
    vertical: string,
    kind: 'api' | 'worker-host',
    entry: string,
    moduleKey: string,
  ) {
    const contents = `
      import { Socket } from 'node:net';
      import { Effect } from 'effect';
      import { fromReadable } from '@effect/platform-node/NodeStream';
      import { claimHostedModuleCredentials } from '../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
      import { applyModuleCredentialHandovers } from '../../scripts/zerops/module-credentials.mts';
      const receiver = await Effect.runPromise(claimHostedModuleCredentials([${json(vertical)}]));
      await Effect.runPromise(applyModuleCredentialHandovers(receiver, fromReadable({
        evaluate: () => new Socket({ fd: 3, readable: true, writable: false }),
        onError: () => new Error('Owner credential channel failed'),
      })));
      ${entry}
    `;
    const outfile = path.join(directory, `${vertical}-${kind}.mjs`);
    yield* Effect.promise(
      async () =>
        await build({
          absWorkingDir: path.join(workspaceRoot, 'verticals', vertical),
          banner: { js: bannerFor(redirected) },
          bundle: true,
          format: 'esm',
          logLevel: 'error',
          outfile,
          platform: 'node',
          stdin: { contents, loader: 'ts', resolveDir: path.join(workspaceRoot, 'verticals', vertical) },
          target: 'node26',
        }),
    );
    return { moduleKey: Redacted.make(moduleKey), outfile, vertical };
  });
  return {
    api: (vertical: string, publicOrigin: string, moduleKey: string) =>
      bundle(vertical, 'api', apiEntry(publicOrigin), moduleKey),
    workerHost: (vertical: string, moduleKey: string) =>
      bundle(vertical, 'worker-host', "await import('./src/worker-host/main.ts');", moduleKey),
  };
});

/** Scan even split lines in memory. Never copy owner output to the runner, including on startup failure. */
export const startOwnerProcess = Effect.fn('OwnerProcesses.start')(function* start(
  bundle: { readonly moduleKey: Redacted.Redacted; readonly outfile: string; readonly vertical: string },
  env: Readonly<Record<string, string>>,
  inspect: (text: string) => void,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const running = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [bundle.outfile], {
      additionalFds: {
        fd3: {
          stream: Stream.make(
            yield* encodeModuleCredentialHandover({ [bundle.vertical]: bundle.moduleKey }, [bundle.vertical]),
          ),
          type: 'input',
        },
      },
      // Restarts may reuse compiled code, never the parent's environment or a different test's cache.
      env: {
        APP_ENV_PATH: '/dev/null',
        ...env,
        NODE_COMPILE_CACHE: path.join(path.dirname(bundle.outfile), 'compile-cache'),
      },
      extendEnv: false,
    }),
  );
  let tail = '';
  const listening = yield* Deferred.make<string>();
  const drained = yield* running.all.pipe(
    Stream.decodeText,
    Stream.runForEach((chunk) =>
      Effect.suspend(() => {
        const text = tail + chunk;
        inspect(text);
        tail = text.slice(-4096);
        return Option.match(Option.fromUndefinedOr(LISTENING.exec(text)?.groups?.['port']), {
          onNone: () => Effect.void,
          onSome: (port) => Deferred.succeed(listening, `http://127.0.0.1:${port}`),
        });
      }),
    ),
    Effect.ensuring(Effect.suspend(() => Deferred.die(listening, 'the owner process ended before listening'))),
    Effect.forkScoped,
  );
  return {
    /** The loopback origin of an API process, once it listens. */
    origin: Deferred.await(listening).pipe(Effect.timeout('60 seconds')),
    stop: running.kill({ killSignal: 'SIGTERM' }).pipe(Effect.andThen(Fiber.join(drained))),
  };
});
