import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execPath } from 'node:process';

import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

const workspaceRoot = path.resolve(import.meta.dirname, '../..');
const workflowScript = path.join(workspaceRoot, 'scripts/locki-feature.sh');
const featureSlug = 'customer-search';

interface Fixture {
  readonly binDirectory: string;
  readonly sourceRoot: string;
  readonly targetRoot: string;
}

interface WorkflowResult {
  readonly code: number | null;
  readonly stderr: string;
}

const executable = (target: string, content: string) =>
  Effect.gen(function* testEffect2() {
    yield* Effect.tryPromise(() => writeFile(target, content, 'utf-8'));
    yield* Effect.tryPromise(() => chmod(target, 0o755));
  });

const makeFixture = (withEnvironment = true) =>
  Effect.gen(function* testEffect3() {
    const root = yield* Effect.tryPromise(() => mkdtemp(path.join(os.tmpdir(), 'ontos-locki-feature-')));
    const sourceRoot = path.join(root, 'source');
    const targetRoot = path.join(root, 'target');
    const binDirectory = path.join(root, 'bin');
    yield* Effect.tryPromise(() => mkdir(path.join(sourceRoot, 'app/scripts'), { recursive: true }));
    yield* Effect.tryPromise(() => mkdir(binDirectory, { recursive: true }));
    yield* Effect.tryPromise(() => cp(workflowScript, path.join(sourceRoot, 'app/scripts/locki-feature.sh')));
    if (withEnvironment) {
      yield* Effect.tryPromise(() =>
        writeFile(path.join(sourceRoot, 'app/.env'), Buffer.from('OPAQUE-SECRET\0VALUE\n')),
      );
    }
    yield* executable(
      path.join(binDirectory, 'git'),
      `#!/bin/sh
if [ "$3" = "rev-parse" ]; then printf '%s\\n' "$TEST_SOURCE_ROOT"; exit 0; fi
if [ "$3" = "check-ignore" ]; then exit 0; fi
if [ "$3" = "cat-file" ]; then
  if [ "\${TEST_WORKFLOW_COMMITTED-true}" = "false" ]; then exit 1; fi
  exit 0
fi
if [ "$3" = "diff" ]; then exit 0; fi
exit 9
`,
    );
    yield* executable(
      path.join(binDirectory, 'mise'),
      `#!/bin/sh
if [ "\${1-}" = "install" ] && [ -n "\${LOCKI_SANDBOX_ID-}" ]; then exit 18; fi
if [ "$*" = "exec -- pnpm install --frozen-lockfile" ] && [ "\${ULTRAMODERN_SKIP_CODEX_SKILLS-}" != "1" ]; then exit 19; fi
if [ "\${FAIL_PREPARATION-}" = "true" ] && [ "\${1-}" = "install" ]; then exit 17; fi
cd "$TEST_TARGET_ROOT" || exit 1
case "$*" in
  install) mkdir installed ;;
  'exec -- pnpm install --frozen-lockfile') test -d installed && mkdir dependencies ;;
  'exec -- pnpm env:local:ensure') test -d dependencies && mkdir configured ;;
  'exec -- pnpm db:migrate') test -d running && mkdir migrated ;;
  'exec -- pnpm local:initialize') test -d migrated && mkdir initialized ;;
  'exec -- pnpm db:verify') test -d initialized && mkdir verified ;;
esac
`,
    );
    yield* executable(
      path.join(binDirectory, 'docker'),
      `#!/bin/sh
cd "$TEST_TARGET_ROOT" && test -d configured && mkdir running
`,
    );
    yield* executable(
      path.join(binDirectory, 'locki'),
      `#!/bin/sh
command_name=$1
shift
case "$command_name" in
  --version)
    printf 'locki, version %s\\n' "\${TEST_LOCKI_VERSION-0.0.32}"
    ;;
  new)
    [ "$2" = main ] && [ "$4" = codex/customer-search ] || exit 7
    if [ "\${ESCAPE_TARGET-}" = "true" ]; then
      mkdir -p "$TEST_TARGET_ROOT"
      ln -s "$TEST_SOURCE_ROOT/app" "$TEST_TARGET_ROOT/app"
    else
      mkdir -p "$TEST_TARGET_ROOT/app/scripts"
      cp "$TEST_SOURCE_ROOT/app/scripts/locki-feature.sh" "$TEST_TARGET_ROOT/app/scripts/locki-feature.sh"
      printf '%s\\n' 'STALE-ENVIRONMENT' >"$TEST_TARGET_ROOT/app/.env"
    fi
    printf '{"id":"sandbox-42","path":"%s","branch":"codex/test#locki-sandbox-42"}\\n' "$TEST_TARGET_ROOT"
    ;;
  exec)
    while [ "\${1-}" != "--" ]; do shift; done
    shift
    (cd "$TEST_TARGET_ROOT" && LOCKI_SANDBOX_ID=sandbox-42 "$@")
    ;;
  ai) test -d "$TEST_TARGET_ROOT/verified" && mkdir "$TEST_TARGET_ROOT/ai" ;;
  *) exit 8 ;;
esac
`,
    );
    return { binDirectory, sourceRoot, targetRoot };
  });

const runWorkflow = (
  fixture: Fixture,
  commandArguments: readonly string[],
  extraEnvironment: Readonly<Record<string, string>> = {},
): WorkflowResult => {
  const result = spawnSync(
    '/bin/sh',
    [path.join(fixture.sourceRoot, 'app/scripts/locki-feature.sh'), ...commandArguments],
    {
      encoding: 'utf-8',
      env: {
        ...extraEnvironment,
        PATH: `${fixture.binDirectory}:${path.dirname(execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
        TEST_SOURCE_ROOT: fixture.sourceRoot,
        TEST_TARGET_ROOT: fixture.targetRoot,
      },
    },
  );
  expect(result.error).toBeUndefined();
  return { code: result.status, stderr: result.stderr };
};

it.live('creates one sandbox from main, copies .env opaquely, and prepares in order', () =>
  Effect.gen(function* testEffect4() {
    const fixture = yield* makeFixture();
    const result = runWorkflow(fixture, ['--', featureSlug, '--no-ai']);
    expect(result.code, result.stderr).toBe(0);
    expect(yield* Effect.tryPromise(() => readFile(path.join(fixture.targetRoot, 'app/.env')))).toEqual(
      yield* Effect.tryPromise(() => readFile(path.join(fixture.sourceRoot, 'app/.env'))),
    );
    const environmentStat = yield* Effect.tryPromise(() => stat(path.join(fixture.targetRoot, 'app/.env')));
    expect(environmentStat.mode % 0o1000).toBe(0o600);
    expect(existsSync(path.join(fixture.targetRoot, 'verified'))).toBe(true);
    expect(existsSync(path.join(fixture.targetRoot, 'ai'))).toBe(false);
  }),
);

const assertRejected = (commandArguments: readonly string[]) =>
  Effect.gen(function* testEffect6() {
    const fixture = yield* makeFixture();
    const result = runWorkflow(fixture, commandArguments);
    expect(result.code).toBe(2);
    expect(existsSync(fixture.targetRoot)).toBe(false);
  });

it.live('rejects unsafe slugs and alternate options before creating a sandbox', () =>
  Effect.gen(function* testEffect5() {
    yield* assertRejected(['Bad Slug']);
    yield* assertRejected(['feature', '--from', 'main']);
  }),
);

it.live('rejects an older Locki before creating a sandbox', () =>
  Effect.gen(function* rejectsOldLocki() {
    const fixture = yield* makeFixture();
    const result = runWorkflow(fixture, [featureSlug], { TEST_LOCKI_VERSION: '0.0.31' });
    expect(result.code).toBe(1);
    expect(existsSync(fixture.targetRoot)).toBe(false);
  }),
);
it.live('fails before Locki when the source environment is missing', () =>
  Effect.gen(function* testEffect7() {
    const fixture = yield* makeFixture(false);
    const result = runWorkflow(fixture, [featureSlug]);
    expect(result.code).toBe(1);
    expect(existsSync(fixture.targetRoot)).toBe(false);
  }),
);

it.live('fails before creating a sandbox when the workflow is not committed on main', () =>
  Effect.gen(function* testEffect8() {
    const fixture = yield* makeFixture();
    const result = runWorkflow(fixture, [featureSlug], {
      TEST_WORKFLOW_COMMITTED: 'false',
    });
    expect(result.code).toBe(1);
    expect(existsSync(fixture.targetRoot)).toBe(false);
  }),
);

it.live('refuses an app path that resolves outside the returned worktree', () =>
  Effect.gen(function* testEffect9() {
    const fixture = yield* makeFixture();
    const result = runWorkflow(fixture, [featureSlug], {
      ESCAPE_TARGET: 'true',
    });
    expect(result.code).toBe(1);
    expect(yield* Effect.tryPromise(() => readFile(path.join(fixture.sourceRoot, 'app/.env')))).toEqual(
      Buffer.from('OPAQUE-SECRET\0VALUE\n'),
    );
  }),
);

it.live('preserves a failed sandbox and never launches AI', () =>
  Effect.gen(function* testEffect10() {
    const fixture = yield* makeFixture();
    const result = runWorkflow(fixture, [featureSlug], {
      FAIL_PREPARATION: 'true',
    });
    expect(result.code).toBe(1);
    expect(existsSync(fixture.targetRoot)).toBe(true);
    expect(existsSync(path.join(fixture.targetRoot, 'ai'))).toBe(false);
  }),
);

it.live('launches the configured AI only after successful preparation', () =>
  Effect.gen(function* testEffect11() {
    const fixture = yield* makeFixture();
    const result = runWorkflow(fixture, [featureSlug]);
    expect(result.code, result.stderr).toBe(0);
    expect(existsSync(path.join(fixture.targetRoot, 'ai'))).toBe(true);
  }),
);
