import { Effect, FileSystem, Path, Schema } from 'effect';

import { runCommand } from '../deployments.ts';
import { appDirectory } from '../repository.ts';
import { FactsJson, INPUT_VARIABLE, OUTPUT_VARIABLE, PORT_VARIABLE } from './browser-facts.ts';
import type { BrowserWorld } from './browser-world.ts';
import { JourneyFailure } from './journey-failure.ts';

/*
 * One spec of the Cart browser project run against the world's deployment, for the journeys of the runtime lane (E29 w76):
 * the project is told the port of the deployment as the browser reaches it (the TLS terminator) and the origin and key
 * fingerprint it has to trust (`BrowserWorld.browser`), and the facts the spec wrote are read back.
 */
const CONFIG = 'playwright-cart-browser.config.mts';
const SHELL_DIRECTORY = 'apps/shell-super-app';

/** The input every spec reads: the world's two Variants, and no signed-in session. */
export const writeBrowserInput = Effect.fn('CartBrowser.writeInput')(function* writeBrowserInput(
  bw: BrowserWorld,
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { denied, purchasable } = bw.products;
  const product = (found: typeof purchasable) => ({
    name: found.name,
    path: found.path,
    product: found.productId,
    unit: found.unitId,
    variant: found.variantId,
  });
  yield* fileSystem.writeFileString(
    path.join(directory, 'input.json'),
    JSON.stringify({ buyerSession: '', denied: product(denied), purchasable: product(purchasable), session: '' }),
  );
});

/** Runs the spec `id` and reads the facts it wrote; a run that wrote none fails with what the project printed. */
export const runBrowserSpec = Effect.fn('CartBrowser.runSpec')(function* runBrowserSpec(
  bw: BrowserWorld,
  directory: string,
  id: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pattern = [String.raw`(^|\s)`, id.replaceAll(/[.-]/gu, String.raw`\$&`), '$'].join('');
  const { code, output } = yield* runCommand({
    args: ['test', '--config', CONFIG, '--grep', pattern],
    directory: path.join(appDirectory, SHELL_DIRECTORY),
    environment: {
      [INPUT_VARIABLE]: path.join(directory, 'input.json'),
      [OUTPUT_VARIABLE]: path.join(directory, 'facts'),
      [PORT_VARIABLE]: String(bw.browser.port),
      ...bw.browser.environment,
    },
    executable: './node_modules/.bin/playwright',
    what: `The Cart browser spec ${id}`,
  });
  const text = yield* fileSystem.readFileString(path.join(directory, 'facts', `${id}.json`)).pipe(
    Effect.mapError(
      () =>
        new JourneyFailure({
          step: `the browser run wrote no facts (exit ${String(code)}): ${output.tail().slice(-600)}`,
        }),
    ),
  );
  return yield* Schema.decodeUnknownEffect(FactsJson)(text).pipe(
    Effect.mapError(() => new JourneyFailure({ step: `the facts of ${id} are not readable` })),
  );
});
