#!/usr/bin/env node
/**
 * Serves one calling module locally (`modern serve` in this very process) holding its module credential the way the
 * app host's owners process holds it: the module's built API bundle carries its own credential store copy, which this
 * program claims (the bundle's exposed claim, `scripts/zerops/hosted-credential-claim.mts expose`) before
 * `modern serve` loads that same bundle file, and the key arrives later on the private handover channel (file
 * descriptor 3), never in the environment or arguments.
 *
 *   ONTOS_MODULE_CREDENTIAL_HANDOVER=fd3 node scripts/demo/serve-module.mts <app-id> <module directory> 3<>"$fifo"
 *
 * The local demo opens the channel on a private FIFO and writes that module's handover to it once the platform
 * issued the keys for the published local composition (mise run demo:up).
 */
import { createRequire, findPackageJSON } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Effect, FileSystem, Layer, Option, Schema } from 'effect';
import { Argument, Command } from 'effect/cli';

import { API_BUNDLE, BUNDLE_CLAIM_EXPORT, storeCopiesIn } from '../zerops/hosted-credential-claim.mts';
import {
  holdUnitStoreCopy,
  receiveModuleCredentialHandover,
  UnitCredentialClaimSchema,
} from '../zerops/module-credentials.mts';
import type { UnitCredentialClaim } from '../zerops/module-credentials.mts';

class ServeModuleError extends Schema.TaggedError<ServeModuleError>()('ServeModuleError', { reason: Schema.String }) {}

const workspaceRoot = path.resolve(import.meta.dirname, '../..');

/**
 * Loads the module's API bundle by the real path `modern serve` loads it from, so both hold the one module instance,
 * and returns the claim of its own credential store copy. A bundle without a copy (an edge that reads its key from
 * its deployment settings, like `commerce-storefront-api`) has nothing to claim, as in `serve-units.mts`.
 */
const BundleClaimSchema = Schema.Struct({ [BUNDLE_CLAIM_EXPORT]: UnitCredentialClaimSchema });

const bundleClaimOf = Effect.fn('ServeModule.bundleClaim')(function* bundleClaimOf(directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const unavailable = () =>
    new ServeModuleError({ reason: `${directory}/${API_BUNDLE} exposes no credential claim; build the module` });
  const bundle = yield* fs
    .realPath(path.join(path.resolve(workspaceRoot, directory), API_BUNDLE))
    .pipe(Effect.mapError(unavailable));
  const source = yield* fs.readFileString(bundle).pipe(Effect.mapError(unavailable));
  if (storeCopiesIn(source) === 0) {
    return Option.none<UnitCredentialClaim>();
  }
  const loaded = yield* Effect.tryPromise({
    catch: unavailable,
    // SAFETY: a dynamically imported module namespace is opaque until Schema decodes its claim export below.
    try: async () => (await import(pathToFileURL(bundle).href)) as unknown,
  });
  const decoded = yield* Schema.decodeUnknownEffect(BundleClaimSchema)(loaded).pipe(Effect.mapError(unavailable));
  return Option.some(decoded[BUNDLE_CLAIM_EXPORT]);
});

const ModernPackage = Schema.fromJsonString(Schema.Struct({ bin: Schema.Struct({ modern: Schema.NonEmptyString }) }));

/** Runs the installed CLI in the same process as the claimed API bundle. */
const serveInProcess = Effect.fn('ServeModule.serveInProcess')(function* serveInProcess(directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const moduleRoot = path.resolve(workspaceRoot, directory);
  const modulePackage = pathToFileURL(path.join(moduleRoot, 'package.json'));
  const unavailable = () => new ServeModuleError({ reason: `modern serve could not start in ${directory}` });
  // Package bin entries are independent of exports. Resolving the bin as a package subpath can reject it.
  const manifest = yield* Effect.try({
    catch: unavailable,
    try: () => findPackageJSON('@modern-js/app-tools', modulePackage),
  });
  if (manifest === undefined) {
    return yield* unavailable();
  }
  const metadata = yield* fs.readFileString(manifest).pipe(Effect.flatMap(Schema.decodeEffect(ModernPackage)));
  const modern = path.resolve(path.dirname(manifest), metadata.bin.modern);
  return yield* Effect.try({
    catch: unavailable,
    try: () => {
      process.chdir(moduleRoot);
      process.argv = [process.execPath, modern, 'serve'];
      createRequire(modern)(modern);
    },
  });
});

const command = Command.make(
  'serve-module',
  { appId: Argument.String('app-id'), directory: Argument.String('module-directory') },
  ({ appId, directory }) =>
    Effect.gen(function* serveModule() {
      // Before the module serves: its bundle's own copy is claimed for it and filled later on the private channel.
      const holders = yield* receiveModuleCredentialHandover([appId]);
      const claim = yield* bundleClaimOf(directory);
      if (Option.isSome(claim)) {
        yield* holdUnitStoreCopy(holders, appId, claim.value);
      }
      yield* serveInProcess(directory).pipe(
        Effect.tapError(() => Console.error(`modern serve could not start in ${directory}`)),
      );
      return yield* Effect.never;
    }),
);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.launch(
      Layer.effectDiscard(Command.run({ version: '1.0.0' })(command)).pipe(Layer.provide(NodeServices.layer)),
    ),
  );
}
