import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

import { NodeServices } from '@effect/platform-node';
import { Config, Effect, FileSystem, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

/**
 * `drizzle-kit generate` diffs the declared schema against the newest committed snapshots (the leaves of their
 * lineage). A snapshot generated on another tree, or a hand-written migration whose snapshot was not updated, leaves
 * that diff non-empty: the next generated migration then re-creates tables, policies or constraints the database
 * already has, or drops ones it lost. `drizzle-kit check` validates the lineage alone and accepts both. Every owner's
 * newest snapshots must describe its declared schema exactly.
 */
const appRoot = fileURLToPath(new URL('../..', import.meta.url));
const drizzleBinPath = fileURLToPath(
  new URL('../../packages/core-runtime/node_modules/drizzle-kit/bin.cjs', import.meta.url),
);
const MIGRATION_DIRECTORY = /^\d{14}_/u;
const OWNER_GROUPS = ['packages', 'verticals', 'apps'];

/** The owner's `schema` and `out`, as its `defineWorkspaceDrizzleConfig` call states them. */
const ownerConfigOf = (source: string) => {
  const schema = /schema:\s*'(?<path>[^']+)'/u.exec(source)?.groups?.['path'];
  const out = /out:\s*'(?<path>[^']+)'/u.exec(source)?.groups?.['path'];
  return schema === undefined || out === undefined ? Option.none() : Option.some({ out, schema });
};

/** Why the owner's newest snapshots are not its declared schema; none when they are, or when it has no migration. */
const driftOf = Effect.fn('DrizzleSnapshotDrift.driftOf')(function* driftOf(owner: string) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ownerRoot = `${appRoot}${owner}`;
  const config = ownerConfigOf(yield* fs.readFileString(`${ownerRoot}/drizzle.config.ts`));
  if (Option.isNone(config)) {
    return Option.some(`${owner}: drizzle.config.ts names no literal schema and out`);
  }
  const { out, schema } = config.value;
  const migrations = (yield* fs.readDirectory(`${ownerRoot}/${out}`))
    .filter((name) => MIGRATION_DIRECTORY.test(name))
    .toSorted();
  if (migrations.length === 0) {
    return Option.none<string>();
  }
  const compileCache = yield* Config.String('NODE_COMPILE_CACHE').pipe(Config.option);
  const temporaryRoot = yield* Config.String('OWNED_TEMP_DIR').pipe(Config.withDefault(tmpdir()));
  const directory = yield* fs.makeTempDirectoryScoped({ directory: temporaryRoot });
  // The committed history, linked rather than copied: generate reads it and writes only its own new folder.
  yield* fs.makeDirectory(`${directory}/drizzle`);
  yield* Effect.forEach(
    migrations,
    (name) => fs.symlink(`${ownerRoot}/${out}/${name}`, `${directory}/drizzle/${name}`),
    { discard: true },
  );
  const generateConfig = { dialect: 'postgresql', out: `${directory}/drizzle`, schema: `${ownerRoot}/${schema}` };
  yield* fs.writeFileString(`${directory}/drizzle.config.mjs`, `export default ${JSON.stringify(generateConfig)};\n`);
  // Positional arguments avoid shell interpolation; stdin is closed, so a rename prompt fails instead of waiting.
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(
      process.execPath,
      [drizzleBinPath, 'generate', '--config', `${directory}/drizzle.config.mjs`, '--name', 'drift'],
      {
        cwd: ownerRoot,
        env: {
          APP_ENV_PATH: '/dev/null',
          DOTENV_CONFIG_PATH: '/dev/null',
          JITI_FS_CACHE: 'false',
          // Share the runner's V8 bytecode, never the evaluated schema or generated snapshots.
          NODE_COMPILE_CACHE: Option.getOrUndefined(compileCache),
        },
        stdin: 'ignore',
        stdout: 'ignore',
      },
    ),
  );
  if (exitCode !== 0) {
    return Option.some(`${owner}: drizzle-kit generate exited ${exitCode}`);
  }
  const committed = new Set(migrations);
  const generated = (yield* fs.readDirectory(`${directory}/drizzle`)).filter((name) => !committed.has(name));
  return generated.length === 0
    ? Option.none<string>()
    : Option.some(`${owner}: newest snapshots under ${out} differ from the declared schema (${generated.join(', ')})`);
});

const everyOwnerSnapshotCase = Effect.gen(function* everyOwnerSnapshot() {
  const fs = yield* FileSystem.FileSystem;
  const groups = yield* Effect.forEach(
    OWNER_GROUPS,
    (group) =>
      fs.readDirectory(`${appRoot}${group}`).pipe(Effect.map((names) => names.map((name) => `${group}/${name}`))),
    { concurrency: OWNER_GROUPS.length },
  );
  const candidates = groups.flat().toSorted();
  const configured = yield* Effect.forEach(candidates, (owner) => fs.exists(`${appRoot}${owner}/drizzle.config.ts`), {
    concurrency: 8,
  });
  const owners = candidates.filter((_owner, index) => configured[index] === true);
  expect(owners.length).toBeGreaterThan(30);
  const drift = yield* Effect.forEach(owners, (owner) => Effect.scoped(driftOf(owner)), { concurrency: 4 });
  expect(drift.flatMap((finding) => Option.toArray(finding))).toEqual([]);
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect('every owner newest migration snapshot describes its declared schema', () => everyOwnerSnapshotCase, {
    timeout: 600_000,
  });
});
