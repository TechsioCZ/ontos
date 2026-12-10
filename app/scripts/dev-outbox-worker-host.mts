/**
 * `pnpm dev:outbox-worker-host`: compiles the generated Outbox Worker host with esbuild, as the deployed worker bundle
 * does, and runs it. Node's strip-only TypeScript cannot load the host's graph: owner manifests import `.tsx` pages and
 * each owner's framework-generated `shared/ultramodern-build.ts` uses `import x = require(...)`. Workspace sources are
 * bundled; every third-party package stays external.
 */
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Console, Effect, Exit, Layer, ManagedRuntime, Schema } from 'effect';
import { build } from 'esbuild';
import type { OnResolveArgs, OnResolveResult, Plugin, PluginBuild } from 'esbuild';

const WORKSPACE_ROOT = path.resolve(import.meta.dirname, '..');
const HOST_ENTRY = 'scripts/outbox-worker-host.generated.mts';
const OUTFILE = path.join(WORKSPACE_ROOT, 'node_modules', '.cache', 'outbox-worker-host', 'worker.mjs');
/** Bundled CommonJS-style `require` calls, such as the build identity's JSON import, resolve from the bundle. */
const REQUIRE_BANNER = "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);";
const WORKSPACE_SCOPE = '@app/';
const EXTERNAL_RESOLUTION = Symbol('external-resolution');
/** Package specifiers only; esbuild compiles filters as Go regular expressions, where Unicode is implicit. */
const PACKAGE_SPECIFIER = /^[^./#]/u;

class DevOutboxWorkerHostError extends Schema.TaggedError<DevOutboxWorkerHostError>()('DevOutboxWorkerHostError', {
  cause: Schema.Defect(),
  reason: Schema.String,
}) {}

/**
 * A third-party package stays external at the exact file esbuild resolves for its importer, so it loads from the pnpm
 * store as in an unbundled run.
 */
const resolveThirdPartyPackage = Effect.fn('DevOutboxWorkerHost.resolveThirdPartyPackage')(
  function* resolveThirdPartyPackage(builder: PluginBuild, args: OnResolveArgs) {
    const resolved = yield* Effect.promise(
      async () =>
        await builder.resolve(args.path, {
          importer: args.importer,
          kind: args.kind,
          pluginData: EXTERNAL_RESOLUTION,
          resolveDir: args.resolveDir,
        }),
    );
    return resolved.errors.length > 0
      ? ({ errors: resolved.errors } satisfies OnResolveResult)
      : ({ external: true, path: pathToFileURL(resolved.path).href } satisfies OnResolveResult);
  },
);

/** esbuild calls its plugins outside any fiber; they run on this one runtime. */
const pluginRuntime = ManagedRuntime.make(Layer.empty);

const externalThirdPartyPackages: Plugin = {
  name: 'dev-outbox-worker-host-externals',
  setup: (builder) => {
    builder.onResolve(
      { filter: new RegExp(PACKAGE_SPECIFIER.source, PACKAGE_SPECIFIER.flags.replaceAll('u', '')) },
      (args): OnResolveResult | null | Promise<OnResolveResult> => {
        if (isBuiltin(args.path)) {
          return { external: true, path: args.path };
        }
        // A workspace package is bundled from source.
        return args.path.startsWith(WORKSPACE_SCOPE) || args.pluginData === EXTERNAL_RESOLUTION
          ? null
          : pluginRuntime.runPromise(resolveThirdPartyPackage(builder, args));
      },
    );
  },
};

const program = Effect.gen(function* devOutboxWorkerHost() {
  yield* Effect.tryPromise({
    catch: (cause) => new DevOutboxWorkerHostError({ cause, reason: 'The Outbox Worker host could not be compiled' }),
    try: async () =>
      await build({
        absWorkingDir: WORKSPACE_ROOT,
        banner: { js: REQUIRE_BANNER },
        bundle: true,
        entryPoints: [HOST_ENTRY],
        format: 'esm',
        logLevel: 'warning',
        outfile: OUTFILE,
        platform: 'node',
        plugins: [externalThirdPartyPackages],
        sourcemap: 'inline',
        target: 'node26',
      }),
  });
  yield* Effect.tryPromise({
    catch: (cause) => new DevOutboxWorkerHostError({ cause, reason: 'The Outbox Worker host could not be started' }),
    try: async (): Promise<void> => {
      await import(pathToFileURL(OUTFILE).href);
    },
  });
}).pipe(Effect.tapError((failure) => Console.error(failure.reason, failure.cause)));

const exit = await Effect.runPromiseExit(program);
if (Exit.isFailure(exit)) {
  process.exitCode = 1;
}
