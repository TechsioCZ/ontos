#!/usr/bin/env node
import { ok } from 'node:assert/strict';
import path from 'node:path';

import { resolveEffectTsrsCompiler } from '@modern-js/app-tools-extensions/config';
import { Clock, Console, Effect, FileSystem, Schema, Stream } from 'effect';
import { Command, Flag } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { runQualityCli } from '../quality-cli-lifecycle.mts';
import { addedLines, diagnosticLedger } from './typecheck-diagnostics.mts';
import { partitionSources, projectFiles, sourceDiffArgs } from './typecheck-inventory.mts';
import { assertOrdinaryPolicy, auditOptions, buildOutputs, PluginSettings } from './typecheck-policy.mts';

class TypecheckFailed extends Schema.TaggedError<TypecheckFailed, { readonly brand: unique symbol }>()(
  'TypecheckFailed',
  { message: Schema.String },
) {}
const failure = (message: string) => new TypecheckFailed({ message });
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      compilerOptions: Schema.optional(
        Schema.Struct({
          noEmit: Schema.optional(Schema.Boolean),
          plugins: Schema.optional(Schema.Array(PluginSettings)),
        }),
      ),
      files: Schema.optional(Schema.Array(Schema.String)),
      references: Schema.optional(Schema.Array(Schema.Struct({ path: Schema.String }))),
    }),
  ),
);
const decodeBase = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      compilerOptions: Schema.Struct({ plugins: Schema.Array(PluginSettings) }),
    }),
  ),
);
const decodeSettings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ultramodern: Schema.Struct({
        typecheck: Schema.Struct({ builders: Schema.Number, checkers: Schema.Number, fast: Schema.Literal(true) }),
      }),
    }),
  ),
);

// Read both streams to completion and check the exit status. Missing input is never an empty inventory.
const capture = Effect.fn('Typecheck.capture')(function* capture(exe: string, args: readonly string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(exe, args, { stderr: 'inherit', stdin: 'ignore' }));
  const [text, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], {
    concurrency: 2,
  });
  if (status !== 0) {
    return yield* failure(`${exe} ${args.join(' ')} exited ${status}: ${text.slice(0, 1000)}`);
  }
  return text;
}, Effect.scoped);

// Sibling configs retain each project's type lookup and rootDir. Only the audit's references, declarations
// and build info are redirected; no checked-in project or ordinary typecheck cache is overwritten.
const overlay = (mode: string, project: string) =>
  path.join(path.dirname(project), `.tsgo.${mode}.${path.basename(project)}.resolved.json`);
const temporary = Effect.fn('Typecheck.temporary')(function* temporary(file: string, contents: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.acquireRelease(fs.writeFileString(file, contents, { flag: 'wx' }), () =>
    fs.remove(file).pipe(Effect.orDie),
  );
  return file;
});

const configure = Effect.fn('Typecheck.configure')(function* configure(mode: 'focused' | 'maximum', compiler: string) {
  const fs = yield* FileSystem.FileSystem;
  const tracked = (yield* capture('git', ['ls-files', '-z', '--full-name', ':/'])).split('\0').filter(Boolean);
  const projects = projectFiles(tracked);
  const base = yield* decodeBase(yield* fs.readFileString('tsconfig.base.json'));
  const [plugin] = base.compilerOptions.plugins;
  if (!plugin || base.compilerOptions.plugins.length !== 1 || projects.length === 0) {
    return yield* failure('Expected one Effect plugin and a nonempty project inventory');
  }
  const readme = yield* fs.readFileString('node_modules/@effect/tsgo/README.md');
  const options = yield* Effect.try({
    catch: (cause) => failure(String(cause)),
    try: () => {
      if (mode === 'focused') {
        assertOrdinaryPolicy(plugin);
      }
      return auditOptions(mode, plugin, readme);
    },
  });
  const cache = path.resolve('node_modules/.cache/tsgo-repo', mode);
  const output = `.codex/reports/typecheck-${mode}`;
  yield* fs.makeDirectory(output, { recursive: true });
  const show = Effect.fn('Typecheck.show')(function* show(project: string) {
    return yield* decodeConfig(yield* capture(compiler, ['--showConfig', '--pretty', 'false', '--project', project]));
  });
  // Both tracked next-env declarations import generated route types, even on a clean checkout.
  for (const storefront of ['akros-storefront', 'n1-storefront']) {
    yield* capture('pnpm', ['--dir', storefront, 'exec', 'next', 'typegen']);
  }
  const root = 'tsconfig.json';
  const solution = yield* show(root);
  if ((solution.files?.length ?? 0) > 0) {
    return yield* failure('The root must be a references-only solution');
  }
  const projectSet = new Set(projects);
  const references = (project: string, refs: readonly { readonly path: string }[] = []) =>
    refs.map((ref) => {
      const target = path.join(path.dirname(project), ref.path);
      const config = target.endsWith('.json') ? target : path.join(target, root);
      ok(projectSet.has(config), `Reference outside the project inventory: ${config}`);
      return { path: path.relative(path.dirname(project), overlay(mode, config)) };
    });
  references(root, solution.references);
  const roots = new Map<string, string[]>();
  const write = Effect.fn('Typecheck.write')(function* write(
    project: string,
    noEmit: boolean,
    config: {
      readonly compilerOptions?: {
        readonly customConditions: readonly string[];
        readonly noEmit: true;
        readonly types: readonly string[];
      };
      readonly extends: string | readonly string[];
      readonly files: readonly string[];
      readonly include: readonly string[];
      readonly references?: readonly { readonly path: string }[];
    },
    plugins: readonly (typeof PluginSettings.Type)[] = [],
  ) {
    const dir = path.join(cache, project.startsWith('../') ? 'repository' : 'app', project.replace(/^\.\.\//u, ''));
    return yield* temporary(
      overlay(mode, project),
      yield* encode({
        ...config,
        compilerOptions: {
          ...options,
          plugins: [...options.plugins, ...plugins.filter((entry) => entry['name'] !== plugin['name'])],
          ...config.compilerOptions,
          ...buildOutputs(dir, noEmit),
        },
      }),
    );
  });
  const targets = yield* Effect.forEach(
    projects,
    Effect.fn('Typecheck.project')(function* project(file) {
      const resolved = yield* show(file);
      // --showConfig retains plugin names, not their options. Check before replacing the plugins for the audit.
      if (
        mode === 'focused' &&
        resolved.compilerOptions?.plugins?.filter((entry) => entry['name'] === plugin['name']).length !== 1
      ) {
        return yield* failure(`Expected one ordinary Effect plugin for ${file}`);
      }
      if (resolved.files === undefined || resolved.files.length === 0) {
        return yield* failure(`No inputs resolved for ${file}`);
      }
      roots.set(
        file,
        resolved.files.map((name) => path.join(path.dirname(file), name)),
      );
      const original = `./${path.basename(file)}`;
      return yield* write(
        file,
        resolved.compilerOptions?.noEmit === true,
        {
          extends:
            file === 'tools/oxlint/effect-native/tsconfig.json' ? ['../../../tsconfig.base.json', original] : original,
          files: resolved.files,
          include: [],
          references: references(file, resolved.references),
        },
        resolved.compilerOptions?.plugins,
      );
    }),
    { concurrency: 2 },
  );
  const inventory = partitionSources(tracked, roots);
  const probe = `${output}/control.ts`;
  yield* temporary(
    probe,
    'import { Effect } from "effect";\nexport const invalid: number = "text";\nEffect.succeed(1);\n',
  );
  const groups = { control: [probe], fixtures: inventory.fixtures, unowned: inventory.unowned };
  for (const [name, files] of Object.entries(groups)) {
    if (files.length > 0) {
      targets.push(
        yield* write(`${name}.json`, true, {
          compilerOptions: {
            customConditions: ['node'],
            noEmit: true,
            types: ['node', './apps/shell-super-app/node_modules/bun-types/sqlite'],
          },
          extends: './tsconfig.base.json',
          files,
          include: [],
        }),
      );
    }
  }
  yield* fs.writeFileString(
    `${output}/inventory.json`,
    yield* encode({ projects: Object.fromEntries(roots), ...inventory }),
  );
  return { inventory, output, probe, projects, targets };
});

const command = Command.make(
  'typecheck-repo',
  {
    base: Flag.String('base').pipe(Flag.withDefault('')),
    maximum: Flag.Boolean('maximum').pipe(Flag.withDefault(false)),
  },
  Effect.fn('Typecheck.run')(function* run({ base, maximum }) {
    const mode = maximum ? 'maximum' : 'focused';
    const started = yield* Clock.currentTimeMillis;
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const compiler = resolveEffectTsrsCompiler({ from: import.meta.url });
    const version = (yield* capture(compiler, ['--version'])).trim();
    const {
      ultramodern: {
        typecheck: { builders, checkers },
      },
    } = yield* decodeSettings(yield* fs.readFileString('package.json'));
    if (base !== '' && !/^[0-9a-f]{40}$/u.test(base)) {
      return yield* failure('Expected a full comparison commit');
    }
    const diff = base === '' ? '' : yield* capture('git', sourceDiffArgs(base));
    const { inventory, output, probe, projects, targets } = yield* configure(mode, compiler);
    const { fixtures, owned, sources, unowned } = inventory;
    const heading = `${projects.length} projects · ${sources.length} tracked inputs = ${owned.length} project roots + ${unowned.length} unowned + ${fixtures.length} lint fixtures`;
    yield* Console.log(`${version}\n${heading}`);
    const ledger = diagnosticLedger({
      changed: addedLines(diff),
      fixtures: new Set(fixtures),
      maximum,
      probe,
      sources: new Set(sources),
    });
    const args = [
      '--build',
      ...targets,
      '--builders',
      String(builders),
      '--checkers',
      String(checkers),
      '--fast',
      '--incremental',
      '--pretty',
      'false',
      '--verbose',
    ];
    const log = `${output}/compiler.log`;
    const child = yield* spawner.spawn(
      ChildProcess.make(compiler, args, { stderr: 'pipe', stdin: 'ignore', stdout: 'pipe' }),
    );
    const [exit] = yield* Effect.all([child.exitCode, Stream.run(child.all, fs.sink(log))], { concurrency: 2 });
    yield* fs.stream(log).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Effect.sync(() => ledger.consume(line))),
    );
    const result = ledger.finish(Number(exit), targets);
    const { dependencies, effect, fixtures: fixtureSites, typescript } = result.totals;
    const elapsed = ((yield* Clock.currentTimeMillis) - started) / 1000;
    const summary = [
      `## Whole-repository Effect typecheck · ${mode}`,
      version,
      '',
      heading,
      '',
      `**${result.failures.length} blockers** · ${typescript} TypeScript and ${effect} Effect diagnostic sites outside fixtures.`,
      `${fixtureSites} fixture and ${dependencies} dependency sites reported separately. Counts are unique locations and codes, not confirmed defects.`,
      '',
      `${builders} builders × ${checkers} checkers · ${elapsed.toFixed(2)} s · ${maximum ? '159 rules and library declarations (advisory)' : '47 focused rules plus existing policy'}`,
      '',
      '| Most common live diagnostics | Sites |',
      '|---|---:|',
      ...result.byRule.slice(0, 12).map(([rule, count]) => `| ${rule} | ${count} |`),
      '',
    ].join('\n');
    yield* fs.writeFileString(`${output}/summary.md`, summary);
    yield* fs.writeFileString(
      `${output}/result.json`,
      yield* encode({ base, builders, checkers, elapsed, mode, version, ...result }),
    );
    yield* Console.log(summary);
    if (result.failures.length > 0) {
      return yield* failure(`${result.failures.slice(0, 20).join('\n')}\nSee ${output} for the full diagnostic log.`);
    }
    return yield* Effect.void;
  }),
);
runQualityCli(Command.run(command, { version: '1.0.0' }));
