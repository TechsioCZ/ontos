import { Effect, FileSystem, Path, Schema } from 'effect';

import { runCommand } from '../deployments.ts';
import type { ChildOutput } from '../deployments.ts';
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

/** Which limit ended a browser run, out of what Playwright printed: its text quotes the page, so only the limit is named. */
const endedBy = (printed: string): string => {
  const limit = /(?<kind>Test timeout of|Timeout:?) (?<ms>\d+)ms/u.exec(printed)?.groups;
  if (limit === undefined) {
    return 'Playwright named no timeout';
  }
  return limit['kind'] === 'Test timeout of' ? `the test limit of ${limit['ms']} ms` : `a wait of ${limit['ms']} ms`;
};

/** Where in the specs the run failed, as `file:line` of the stack Playwright printed, innermost first; nothing else of it. */
const failedAt = (printed: string): string => {
  const frames = printed
    .split('\n')
    .filter((line) => line.trimStart().startsWith('at '))
    .flatMap((line) => /\/(?<frame>[\w-]+\.spec\.ts:\d+)/u.exec(line)?.groups?.['frame'] ?? []);
  return [...new Set(frames)].slice(0, 4).join(' < ') || 'no line of a spec';
};

/**
 * The facts of one execution of the spec `id`, the only way a journey gets them: the facts of an earlier execution are
 * removed first, and only an execution that ended with exit code 0 and wrote readable facts has any. A failure names the
 * limit, the line and the steps reached: what the browser printed holds page content and is never quoted.
 */
export const factsOfRun = Effect.fn('CartBrowser.factsOfRun')(function* factsOfRun<Failure, Needed>(
  directory: string,
  id: string,
  execution: Effect.Effect<{ readonly code: number; readonly output: ChildOutput }, Failure, Needed>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const factsFile = path.join(directory, 'facts', `${id}.json`);
  const stepsFile = path.join(directory, 'facts', `${id}.steps`);
  yield* fileSystem.remove(factsFile, { force: true });
  yield* fileSystem.remove(stepsFile, { force: true });
  const { code, output } = yield* execution.pipe(
    Effect.mapError(() => new JourneyFailure({ step: `the browser run ${id} did not start or did not end` })),
  );
  if (code !== 0) {
    const steps = yield* fileSystem.readFileString(stepsFile).pipe(Effect.orElseSucceed(() => 'no recorded step'));
    return yield* new JourneyFailure({
      step: `the browser run ${id} exited ${String(code)} (${endedBy(output.all())}, at ${failedAt(output.all())}) after: ${steps.trim().split('\n').join(' > ')}`,
    });
  }
  const text = yield* fileSystem
    .readFileString(factsFile)
    .pipe(Effect.mapError(() => new JourneyFailure({ step: `the browser run ${id} passed and wrote no facts` })));
  return yield* Schema.decodeUnknownEffect(FactsJson)(text).pipe(
    Effect.mapError(() => new JourneyFailure({ step: `the facts of ${id} are not readable` })),
  );
});

/** Runs the spec `id` against the world's deployment and reads the facts it wrote. */
export const runBrowserSpec = Effect.fn('CartBrowser.runSpec')(function* runBrowserSpec(
  bw: BrowserWorld,
  directory: string,
  id: string,
) {
  const path = yield* Path.Path;
  const pattern = [String.raw`(^|\s)`, id.replaceAll(/[.-]/gu, String.raw`\$&`), '$'].join('');
  const execution = runCommand({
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
  return yield* factsOfRun(directory, id, execution);
});
