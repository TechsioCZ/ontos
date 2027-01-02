#!/usr/bin/env node
/**
 * Turns one unit's generated Node deploy entry (`<unit>/.output/index.js`, emitted by `modern deploy --deploy-target
 * node`) into `<unit>/dist/zerops-entry.mjs`, which exports `start(port, configureServer, reusePort)` instead of
 * listening on `PORT` at import; `configureServer` receives the unit's Node server before it listens, and `reusePort`
 * lets several processes of the app host serve the same unit on one loopback port (the kernel spreads connections).
 * The app host imports every owner's entry into one process; all of them resolve their packages through the one
 * installed workspace, so shared dependencies load once. When the unit's API bundle carries a credential store copy,
 * the entry also re-exports that copy's claim, which the host calls before the unit serves
 * (`hosted-credential-claim.mts`); the build fails if anything the unit serves carries a copy no host can claim.
 * It also writes the API bundle in ASCII, which halves the memory its source text takes (`asciiSource`), and lets all
 * its CommonJS importers of one module share one view of it (`sharedCommonJsViews`).
 *
 *   node scripts/zerops/owner-entry.mts <unit directory> [...]
 */
import { createRequire } from 'node:module';
import path from 'node:path';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Effect, FileSystem, Layer, Schema } from 'effect';
import { Argument, Command } from 'effect/cli';

import {
  API_BUNDLE,
  bundleFormOf,
  checkUnitClaims,
  commonJsClaimShim,
  commonJsEntryExports,
  entryClaimExport,
  exposeUnitClaims,
} from './hosted-credential-claim.mts';
import { proveUnitClaim } from './hosted-credential-claim-proof.mts';

export class OwnerEntryError extends Schema.TaggedError<OwnerEntryError>()('OwnerEntryError', {
  reason: Schema.String,
}) {}

const workspaceRoot = path.resolve(import.meta.dirname, '../..');

const MAIN = 'async function main() {';
/** A package without `"type": "module"` gets the CommonJS variant of the generated entry. */
const COMMONJS_SERVER = "require('@modern-js/prod-server')";
/** Loads the CommonJS entry, so the host imports every unit through the same `dist/zerops-entry.mjs`. */
const COMMONJS_SHIM = [
  "import { createRequire } from 'node:module';",
  '',
  "export const { start } = createRequire(import.meta.url)('./zerops-entry.cjs');",
  '',
].join('\n');

export const isCommonJsEntry = (generated: string): boolean => generated.includes(COMMONJS_SERVER);
const PORT = 'const port = process.env.PORT || 8080;';
/** The unit's Node server; the host configures it (keep-alive) through `start(port, configureServer)` before it listens. */
const CREATE_SERVER = 'const app = await createProdServer(prodServerOptions);';
const RUN = '\nmain();';
/** The generated entry ends its `main` right before calling it; `start` waits for the listen there. */
const MAIN_END = /\n\}\nmain\(\);\s*$/u;
/**
 * The generated `main` calls `app.listen(...)` and returns without waiting for it. `start` resolves only once the
 * server listens, and fails when listening fails (a taken port), so the host never reports a unit it is not serving.
 * The error listener leaves once the server listens: later server errors stay the process's own, as before.
 */
const AWAIT_LISTENING = [
  '    const listening = new Promise((listened, failed) => {',
  '        const onListening = () => { app.off("error", onError); listened(); };',
  '        const onError = (cause) => { app.off("listening", onListening); failed(cause); };',
  '        app.once("listening", onListening);',
  '        app.once("error", onError);',
  '    });',
].join('\n');

const relativeImport = (distDirectory: string, absolute: string) => {
  const relative = path.relative(distDirectory, absolute);
  const specifier = relative.startsWith('.') ? relative : `./${relative}`;
  return `'${specifier}'`;
};

/**
 * Rewrites the generated entry. Its package imports were traced into `.output/node_modules`; here they resolve to the
 * installed workspace files instead (through `resolvePackage`), as paths relative to dist/ so the tree can move.
 */
export const ownerEntrySource = (
  generated: string,
  distDirectory: string,
  resolvePackage: (specifier: string) => string,
): string | undefined => {
  if (
    !generated.includes(MAIN) ||
    !generated.includes(PORT) ||
    !generated.includes(CREATE_SERVER) ||
    !MAIN_END.test(generated)
  ) {
    return undefined;
  }
  const relocated = generated
    .replaceAll(/'(?<absolute>\/[^']+\/node_modules\/[^']+)'/gu, (_match, absolute: string) =>
      relativeImport(distDirectory, absolute),
    )
    .replaceAll(/ from '(?<specifier>(?:@[^'/]+\/)?[^'./][^':]*)'/gu, (_match, specifier: string) =>
      specifier.startsWith('node:') ? _match : ` from ${relativeImport(distDirectory, resolvePackage(specifier))}`,
    )
    .replaceAll(/require\('(?<specifier>(?:@[^'/]+\/)?[^'./][^':]*)'\)/gu, (_match, specifier: string) =>
      specifier.startsWith('node:') ? _match : `require(${relativeImport(distDirectory, resolvePackage(specifier))})`,
    );
  const commonJs = isCommonJsEntry(generated);
  const serverSetup = [
    'if (hostPlugin) prodServerOptions.plugins = [...(prodServerOptions.plugins ?? []), hostPlugin];',
    CREATE_SERVER,
    'configureServer(app);',
    AWAIT_LISTENING,
  ].join('\n    ');
  return (
    relocated
      .replace(
        MAIN,
        commonJs
          ? 'async function start(port, configureServer, reusePort = false, hostPlugin) {'
          : 'export async function start(port, configureServer, reusePort = false, hostPlugin) {',
      )
      .replace(PORT, '')
      .replace(CREATE_SERVER, serverSetup)
      // Owners answer only the host's loopback relay, never the container's private network.
      .replace('app.listen({', "app.listen({ host: '127.0.0.1', reusePort,")
      .replace(MAIN_END, `\n    await listening;\n}${commonJs ? '\nmodule.exports = { start };\n' : '\n'}`)
      .replace(RUN, '')
  );
};

/** An escaped ASCII character, which stays, or a character beyond ASCII with the backslash that may needlessly precede it. */
const ESCAPE_OR_WIDE = /\\\p{ASCII}|\\?(?<wide>\P{ASCII})/gu;
const RAW_TEXT_BEYOND_ASCII = /\bString\.raw`[^`]*\P{ASCII}/u;

/** One `\uXXXX` per UTF-16 unit: regular expressions without the `u` flag know no longer escape. */
const unicodeEscapes = (text: string) =>
  Array.from({ length: text.length }, (_, index) => {
    const unit = text.charAt(index).codePointAt(0) ?? 0;
    return `\\u${unit.toString(16).padStart(4, '0')}`;
  }).join('');

/**
 * The same program in ASCII. V8 keeps the source text of a loaded script for as long as the process runs, in one byte
 * per character when all of it fits, in two as soon as one character does not. Every API bundle carried a few such
 * characters, almost all in comments, so its millions of characters took twice the memory. A `\uXXXX` escape means the
 * same character in a string, a template, a regular expression and a name; only `String.raw` would show the escape
 * itself, so a bundle with such text is refused (`undefined`).
 */
export const asciiSource = (source: string): string | undefined =>
  RAW_TEXT_BEYOND_ASCII.test(source)
    ? undefined
    : source.replaceAll(ESCAPE_OR_WIDE, (match, wide: string | undefined) =>
        wide === undefined ? match : unicodeEscapes(wide),
      );

/** esbuild's helper as it writes it: a new object with one getter per export, each time a CommonJS file requires an ES module. */
const COPIED_VIEW = 'var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);';
const SHARED_VIEW = [
  'var __commonJsViews = /* @__PURE__ */ new WeakMap();',
  'var __toCommonJS = (mod) => {',
  '  let view = __commonJsViews.get(mod);',
  '  if (view === void 0) __commonJsViews.set(mod, view = __defProp({}, "__esModule", { value: true }));',
  '  return __copyProps(view, mod);',
  '};',
].join('\n');

/**
 * One CommonJS view per ES module, as Node's own `require` of an ES module gives, instead of one per importing file. A
 * unit without `"type": "module"` compiles to CommonJS files, and hundreds of them require the same Core barrel of 784
 * exports: Catalog alone defined 222,000 getters while loading, of which 2,200 differ. A view is completed at every
 * require, so a file that meets a half-loaded module in an import cycle still sees the exports that module adds later.
 * A bundle whose helper has another shape is refused (`undefined`): it would silently bring the copies back.
 */
export const sharedCommonJsViews = (source: string): string | undefined => {
  if (!/^var __toCommonJS\b/mu.test(source) || source.includes(SHARED_VIEW)) {
    return source;
  }
  return source.includes(COPIED_VIEW) ? source.replace(COPIED_VIEW, SHARED_VIEW) : undefined;
};

const TopologySchema = Schema.Struct({
  shell: Schema.Struct({ path: Schema.String }),
  verticals: Schema.Array(Schema.Struct({ id: Schema.String, path: Schema.String })),
});

/** The unit's topology app id, by its directory: the module its credential store copy is claimed for. */
const appIdOf = Effect.fn('OwnerEntry.appIdOf')(function* appIdOf(unit: string) {
  const fs = yield* FileSystem.FileSystem;
  const topology = yield* fs
    .readFileString(path.join(workspaceRoot, 'topology', 'reference-topology.json'))
    .pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(TopologySchema))));
  const relative = path.relative(workspaceRoot, unit);
  const vertical = topology.verticals.find((candidate) => candidate.path === relative);
  if (vertical !== undefined) {
    return vertical.id;
  }
  return relative === topology.shell.path
    ? 'shell-super-app'
    : yield* new OwnerEntryError({ reason: `${relative} is no topology unit` });
});

const writeServedBundle = Effect.fn('OwnerEntry.writeServedBundle')(function* writeServedBundle(unit: string) {
  const fs = yield* FileSystem.FileSystem;
  const bundle = path.join(unit, API_BUNDLE);
  const shared = sharedCommonJsViews(yield* fs.readFileString(bundle));
  if (shared === undefined) {
    return yield* new OwnerEntryError({
      reason: `${bundle} has an unexpected __toCommonJS helper; update sharedCommonJsViews to this esbuild`,
    });
  }
  const ascii = asciiSource(shared);
  if (ascii === undefined) {
    return yield* new OwnerEntryError({ reason: `${bundle} has String.raw text beyond ASCII; write it as a string` });
  }
  return yield* fs.writeFileString(bundle, ascii);
});

const writeOwnerEntry = Effect.fn('OwnerEntry.write')(function* writeOwnerEntry(unitDirectory: string) {
  const fs = yield* FileSystem.FileSystem;
  const unit = path.resolve(workspaceRoot, unitDirectory);
  const dist = path.join(unit, 'dist');
  const generated = yield* fs.readFileString(path.join(unit, '.output', 'index.js'));
  const fromUnit = createRequire(path.join(unit, 'package.json'));
  // The prod server is a dependency of the unit's build tooling, not of the unit itself.
  const fromTools = createRequire(
    path.join(yield* fs.realPath(path.join(unit, 'node_modules', '@modern-js', 'app-tools')), 'package.json'),
  );
  const resolvePackage = (specifier: string) => {
    try {
      return fromUnit.resolve(specifier);
    } catch {
      return fromTools.resolve(specifier);
    }
  };
  const source = ownerEntrySource(generated, dist, resolvePackage);
  if (source === undefined) {
    return yield* new OwnerEntryError({ reason: `${unitDirectory}/.output/index.js has an unexpected shape` });
  }
  const entry = path.join(dist, 'zerops-entry.mjs');
  const carriesStore = (yield* exposeUnitClaims([unit])).includes(true);
  yield* writeServedBundle(unit);
  if (isCommonJsEntry(generated)) {
    yield* fs.writeFileString(
      path.join(dist, 'zerops-entry.cjs'),
      carriesStore ? source.replace('module.exports = { start };', commonJsEntryExports) : source,
    );
    yield* fs.writeFileString(entry, carriesStore ? commonJsClaimShim : COMMONJS_SHIM);
  } else {
    yield* fs.writeFileString(entry, carriesStore ? `${source.trimEnd()}\n${entryClaimExport}\n` : source);
  }
  yield* checkUnitClaims([unit]).pipe(Effect.mapError((problem) => new OwnerEntryError({ reason: problem.reason })));
  if (carriesStore) {
    // The text is in place; prove the claim really works, as the owners process will use it, before the build passes.
    yield* proveUnitClaim({
      appId: yield* appIdOf(unit),
      bundleForm: bundleFormOf(yield* fs.readFileString(path.join(unit, API_BUNDLE))),
      entry,
    }).pipe(Effect.mapError((problem) => new OwnerEntryError({ reason: problem.reason })));
  }
  return yield* Console.log(`wrote ${path.relative(workspaceRoot, entry)}`);
});

const command = Command.make(
  'owner-entry',
  { units: Argument.String('unit-directory').pipe(Argument.atLeast(1)) },
  ({ units }) => Effect.forEach(units, writeOwnerEntry, { discard: true }),
);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.build(
      Layer.effectDiscard(Command.run({ version: '1.0.0' })(command)).pipe(Layer.provide(NodeServices.layer)),
    ).pipe(Effect.scoped),
  );
}
