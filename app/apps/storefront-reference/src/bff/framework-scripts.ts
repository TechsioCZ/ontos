import { inlineScriptHashSources } from '@app/storefront-foundation/bff';
import { Context, Effect, FileSystem, Layer, Path, Ref } from 'effect';

import { FrameworkScriptsUnknownError } from './framework-scripts-unknown-error.ts';

/**
 * The hash sources of the inline scripts the framework wrote into the HTML templates of this build (its route manifest and
 * the bundler's runtime): the same text in every response of the build, so the policy can name them exactly. Everything
 * else the framework renders per request carries the response's nonce, written by the framework itself.
 */
export const frameworkScriptHashes = Effect.fn('StorefrontBff.frameworkScriptHashes')(function* hashes(
  distDirectory: string | undefined,
) {
  if (distDirectory === undefined) {
    return yield* new FrameworkScriptsUnknownError({ message: 'The server does not say where its build is' });
  }
  const files = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(distDirectory, 'html');
  const unreadable = (cause: unknown) =>
    new FrameworkScriptsUnknownError({
      message: `The HTML templates of the build in ${directory} cannot be read: ${String(cause)}`,
    });
  const names = yield* files.readDirectory(directory, { recursive: true }).pipe(Effect.mapError(unreadable));
  const sources = yield* Effect.forEach(
    names.filter((name) => name.endsWith('.html')),
    (name) =>
      files.readFileString(path.join(directory, name)).pipe(
        Effect.mapError(unreadable),
        Effect.flatMap((template) => inlineScriptHashSources(template)),
      ),
    { concurrency: 1 },
  );
  const unique = [...new Set(sources.flat())];
  if (unique.length === 0) {
    return yield* new FrameworkScriptsUnknownError({
      message: `The build in ${directory} has no HTML template with an inline script; its pages would not start under the content security policy`,
    });
  }
  return unique;
});

/**
 * The hash sources of the build's own inline scripts, as the guard reads them for every response. Nothing is known of the
 * build when the runtime is made: the server states them once, when it starts (`remember`), before it takes a request.
 */
export class FrameworkScripts extends Context.Service<FrameworkScripts, Ref.Ref<readonly string[]>>()(
  '@app/storefront-reference/bff/framework-scripts/FrameworkScripts',
) {
  static readonly layer = Layer.effect(FrameworkScripts, Ref.make<readonly string[]>([]));

  /** A holder that already knows the build's hashes, for the tests of the guard. */
  static readonly layerOf = (hashes: readonly string[]) => Layer.effect(FrameworkScripts, Ref.make(hashes));

  /** Names the inline scripts of the build in `distDirectory` for the policy of every response. */
  static readonly remember = Effect.fn('FrameworkScripts.remember')(function* remember(
    distDirectory: string | undefined,
  ) {
    const hashes = yield* frameworkScriptHashes(distDirectory);
    return yield* Ref.set(yield* FrameworkScripts, hashes);
  });
}
