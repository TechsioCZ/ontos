import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import { buildKnipRuntimeEvidence } from '../../quality-audit/knip-runtime-model.mts';

const fixture = Effect.gen(function* nativeScriptFixture() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-script-consumers-' });
  const root = path.join(directory, 'app');
  const write = Effect.fn('ScriptConsumerFixture.write')(function* write(file: string, source: string) {
    const target = path.join(root, file);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, source);
  });
  yield* write('package.json', '{"name":"native-script-fixture","private":true,"type":"module"}');
  return { root, write };
});
const unusedModule = 'export const stillAudited = 1;';
const calledScript = 'scripts/called.mts';
const workflowFile = '../.github/workflows/proof.yml';
const miseFile = '.mise.toml';
const launcher = 'scripts/demo/local-stack.mts';
it.effect('workflow consumers require an actual run step in the app working directory', () =>
  Effect.gen(function* nativeWorkflowCommands() {
    const { root, write } = yield* fixture;
    for (const file of [
      calledScript,
      'scripts/comment.mts',
      'scripts/inert.mts',
      'scripts/heredoc.mts',
      'scripts/function.mts',
      'scripts/wrong-directory.mts',
    ]) {
      yield* write(file, unusedModule);
    }
    yield* write(
      workflowFile,
      `name: Native proof
jobs:
  proof:
    steps:
      - working-directory: app
        env:
          INERT: node scripts/inert.mts
        run: |
          # node scripts/comment.mts
          echo "node scripts/inert.mts"
          ignored=(node scripts/inert.mts)
          unused() {
            node scripts/function.mts
          }
          cat <<'DOCUMENT'
          node scripts/heredoc.mts
          DOCUMENT
          mise exec -- node --experimental-strip-types scripts/called.mts
      - working-directory: another-workspace
        run: node scripts/wrong-directory.mts
`,
    );
    const facts = yield* buildKnipRuntimeEvidence(root);
    expect(facts.map(({ kind, target }) => ({ kind, target }))).toEqual([{ kind: 'file', target: calledScript }]);
    expect(facts[0]?.source).toBe(workflowFile);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('workflow cwd changes and native Node flags do not turn nearby strings into entries', () =>
  Effect.gen(function* nativeWorkflowDirectories() {
    const { root, write } = yield* fixture;
    for (const file of [calledScript, 'scripts/after-cd.mts', 'scripts/evaluated.mts', 'scripts/quoted.mts']) {
      yield* write(file, unusedModule);
    }
    yield* write(
      workflowFile,
      `defaults:
  run:
    working-directory: app
jobs:
  proof:
    steps:
      - run: |
          note='multiline text
          node scripts/quoted.mts
          '
          node --eval 'node scripts/evaluated.mts'
          env FIXTURE=yes mise exec -- node --env-file=.env scripts/called.mts
          cd ../other
          node scripts/after-cd.mts
`,
    );
    expect((yield* buildKnipRuntimeEvidence(root)).map(({ target }) => target)).toEqual([calledScript]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('Mise demo tasks provide source-backed launcher entries without reviving the deleted shell', () =>
  Effect.gen(function* nativeMiseTasks() {
    const { root, write } = yield* fixture;
    yield* write(calledScript, unusedModule);
    yield* write('scripts/demo/up.sh', `node ${calledScript}`);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* write(miseFile, yield* fs.readFileString(path.resolve(import.meta.dirname, '../../.mise.toml')));
    expect(yield* buildKnipRuntimeEvidence(root)).toEqual([]);
    yield* write(launcher, unusedModule);
    const facts = yield* buildKnipRuntimeEvidence(root);
    expect(facts.map(({ kind, source, target }) => ({ kind, source, target }))).toEqual([
      { kind: 'file', source: miseFile, target: launcher },
      { kind: 'file', source: miseFile, target: launcher },
    ]);
    expect(facts.map(({ reason }) => reason)).toEqual([
      'Mise task demo:up invokes this Node source from app',
      'Mise task demo:down invokes this Node source from app',
    ]);
    yield* write(miseFile, '[tools]\nnode = "26.13.1"\n');
    expect(yield* buildKnipRuntimeEvidence(root)).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('Mise evidence rejects inert commands, other directories, missing scripts and unsupported task shapes', () =>
  Effect.gen(function* nativeMiseBoundaries() {
    const { root, write } = yield* fixture;
    yield* write(launcher, unusedModule);
    for (const body of [
      `# run = "node ${launcher} up"`,
      `description = "node ${launcher} up"`,
      `run = "echo node ${launcher} up"`,
      `run = "node ${launcher} down"`,
      `run = "node scripts/missing.mts up"`,
      `run = ["node ${launcher} up"]`,
      `dir = "../other"\nrun = "node ${launcher} up"`,
      `run = "node ${launcher} up"\nrun = "echo duplicate"`,
      `run = """\nnode ${launcher} up\n"""`,
    ]) {
      yield* write(miseFile, `[tasks."demo:up"]\n${body}\n`);
      expect(yield* buildKnipRuntimeEvidence(root)).toEqual([]);
    }
    yield* write(miseFile, `[tasks."example"]\nrun = "node ${launcher} up"\n`);
    expect(yield* buildKnipRuntimeEvidence(root)).toEqual([]);
    yield* write(miseFile, `example = '''\n[tasks."demo:up"]\nrun = "node ${launcher} up"\n'''\n`);
    expect(yield* buildKnipRuntimeEvidence(root)).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('a registered demo launcher exposes only delegated literal Node child commands', () =>
  Effect.gen(function* localStackChildren() {
    const { root, write } = yield* fixture;
    const seed = 'scripts/demo/seed-siampark-crm.mts';
    const serve = 'scripts/demo/serve-module.mts';
    const issue = 'scripts/zerops/provision-module-credentials.mts';
    for (const file of [seed, serve, issue, calledScript]) {
      yield* write(file, unusedModule);
    }
    yield* write(
      launcher,
      `
const node = process.execPath;
function* demo() {
  yield* run('seed', node, ['${seed}', ...args]);
  yield* start('serve', node, ['${serve}'], true);
  yield* processes.captureFd3('issue', node, ['${issue}', 'issue-installed']);
  // yield* run('comment', node, ['${calledScript}']);
  run('not executed as an Effect', node, ['${calledScript}']);
  yield* other('unrelated', node, ['${calledScript}']);
  yield* run('wrong executable', 'echo', ['${calledScript}']);
  yield* run('not argv[0]', node, [dynamicPath, '${calledScript}']);
  yield* run('missing', node, ['scripts/missing.mts']);
}
`,
    );
    yield* write(miseFile, `[tasks."demo:up"]\nrun = "node ${launcher} up"\n`);
    const facts = yield* buildKnipRuntimeEvidence(root);
    expect(facts.filter(({ source }) => source === launcher).map(({ target }) => target)).toEqual([seed, serve, issue]);
    yield* write(miseFile, `[tasks."demo:down"]\nrun = "node ${launcher} down"\n`);
    expect((yield* buildKnipRuntimeEvidence(root)).map(({ target }) => target)).toEqual([launcher]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
