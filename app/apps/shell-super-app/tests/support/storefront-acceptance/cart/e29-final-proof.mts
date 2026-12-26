#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import {
  Cause,
  Clock,
  Config,
  Console,
  Effect,
  Exit,
  FileSystem,
  ManagedRuntime,
  Option,
  Schema,
  Stream,
} from 'effect';
import { Command, Flag } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import {
  acceptedIssueCount,
  countsLine,
  decodeApprovals,
  evaluateRegistry,
  headlineOf,
  readinessOf,
  registryProblems,
  stepsFromEvidenceMarkdown,
  tableMarkdown,
  testsFromSteps,
} from './bullet-registry.mts';
import type { FileOutcomes } from './rstest-output.mts';
import type { Command as ProofCommand, Observed, Readiness, Registry } from './bullet-registry.mts';
import { PlanSchema } from './cart-acceptance-model.mts';
import { loadRegistry } from './registry-loader.mts';
import {
  outcomeKey,
  parseSuiteRun,
  resultsFromObserved,
  resultsToObserved,
  TestResultsSchema,
  unmetNeeds,
} from './cart-suites.mts';

/*
 * The final proof of E29 Cart (#1906), one script, one run, at one pinned commit. It is the only thing that writes the
 * evidence folder `docs/evidence/1906` (I1 to I5, `run-environment.md`, `acceptance-table.md`), and it writes them once,
 * at the end, whatever the result. It exits 0 only when every one of the 45 issues is accepted: each bullet PASS,
 * PASS_WITH_SUBSTITUTES or ACCEPTED_BY_RULE (a declared owner rule, listed apart as accepted without a test).
 *
 *   mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/e29-final-proof.mts --sha <40 hex>
 *   mise exec -- node .../e29-final-proof.mts --dry-run [--from docs/evidence/1906] [--out <directory>]
 *   mise exec -- node .../e29-final-proof.mts --recompute --results <directory> --out <directory>
 *   mise exec -- node .../e29-final-proof.mts --phase owner --out <directory> [--suite tax-unit,pricing-unit]
 *
 * The final run needs: a clean tree, HEAD equal to `--sha`, 25 GB free, a reachable PostgreSQL (`DATABASE_ADMIN_URL`,
 * its major version is read from the server and printed), the ports named by `--ports` free, and a running
 * `caffeinate`. Then it regenerates the generated files and asserts an empty diff, runs one `pnpm build`, and runs the
 * commands of the registry in phase order: owner, composed, browser, then the plan runner, which runs the test files of
 * the plan one at a time and then the browser suites of the composed world. Every test file a bullet's evidence names is
 * executed by exactly one of these commands, and a bullet resolves against the result the run recorded for the title.
 *
 * A dry run builds and runs nothing: it evaluates the registry against the evidence and the `test-results.json` that
 * exist, says which are of another commit, and says of every bullet whether its evidence names tests that exist and are
 * in a step (PENDING a real run), or names a test the tree lacks, or maps nothing.
 *
 * `--recompute --results <dir> --out <dir>` recomputes the acceptance table from the `test-results*.json` and the scenario
 * evidence files of an earlier run in `<dir>`, at the commit those results name, without running anything: it shows
 * a lane the effect of the registry (with its overlays) and is no proof.
 *
 * `--phase <phase>` runs the commands of one phase against the CURRENT tree (dirty or not; no pinned commit, no 25 GB
 * rule, no caffeinate) into `--out`, which must not be the evidence folder: a suite whose need is missing (no PostgreSQL,
 * no Docker container, no SpiceDB) is skipped with the reason and never reported as passed; `--suite a,b` runs only those
 * suites, so that one suite runs at a time. `SPICEDB_RESTART_CONTAINER` names the SpiceDB container restarted before
 * each composed command (the restart rule); without it no restart is made.
 * The results merge into `<out>/test-results.json` of the same commit.
 */

const MINIMUM_FREE_GIGABYTES = 25;
const PHASES = ['generate', 'build', 'owner', 'composed', 'browser', 'acceptance'] as const;
/** The folder `app/`, six levels above this file. */
const APP_ROOT = new URL('../../../../../../', import.meta.url).pathname;
const RESULTS_FILE = 'test-results.json';
const FULL_SHA = /^[0-9a-f]{40}$/u;

class ProofError extends Schema.TaggedError<ProofError>()('ProofError', { message: Schema.String }) {}

interface Executed {
  readonly exitCode: number;
  readonly output: string;
}

const execute = (cwd: string, command: string, args: readonly string[], env: Readonly<Record<string, string>> = {}) =>
  Effect.scoped(
    Effect.gen(function* executeScoped() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, [...args], {
          cwd,
          env,
          extendEnv: true,
          stderr: 'pipe',
          stdin: 'ignore',
          stdout: 'pipe',
        }),
      );
      const [code, text] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], {
        concurrency: 'unbounded',
      });
      return { exitCode: Number(code), output: text } satisfies Executed;
    }),
  );

const mustSucceed = (what: string, done: Executed) =>
  done.exitCode === 0
    ? Effect.succeed(done.output)
    : Effect.fail(new ProofError({ message: `${what} failed (exit ${done.exitCode}):\n${done.output.slice(-2000)}` }));

/** Free gigabytes of the volume of the checkout, read from `df -k`. */
const freeGigabytes = (root: string) =>
  execute(root, 'df', ['-k', '.']).pipe(
    Effect.map(({ output }) => {
      const columns = (output.trim().split('\n')[1] ?? '').trim().split(/\s+/u);
      return Number(columns[3] ?? '0') / 1024 / 1024;
    }),
  );

const postgresVersion = (root: string, url: string) =>
  execute(root, 'psql', [url, '-tAc', 'show server_version']).pipe(
    Effect.map(({ exitCode, output }) => (exitCode === 0 ? output.trim() : '')),
  );

const listening = (root: string, port: string) =>
  execute(root, 'lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']).pipe(
    Effect.map(({ output }) => output.trim() !== ''),
  );

interface Prerequisites {
  readonly freeGigabytes: number;
  readonly ports: readonly string[];
  readonly postgres: string;
}

const checkPrerequisites = (repoRoot: string, appRoot: string, sha: string, head: string, ports: readonly string[]) =>
  Effect.gen(function* prerequisites() {
    const problems: string[] = [];
    if (!FULL_SHA.test(sha)) {
      problems.push('--sha must be the full 40 character commit the proof is pinned to');
    } else if (head !== sha) {
      problems.push(`HEAD is ${head}, not the pinned ${sha}`);
    }
    const dirty = yield* execute(repoRoot, 'git', [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      '.',
      ':(exclude)app/docs/evidence/1906',
    ]);
    if (dirty.output.trim() !== '') {
      problems.push(`the tree is not clean:\n${dirty.output.trim()}`);
    }
    const free = yield* freeGigabytes(appRoot);
    if (free < MINIMUM_FREE_GIGABYTES) {
      problems.push(`${free.toFixed(1)} GB free, ${MINIMUM_FREE_GIGABYTES} GB are needed`);
    }
    const url = yield* Config.option(Config.String('DATABASE_ADMIN_URL'));
    const postgres = Option.isSome(url) ? yield* postgresVersion(appRoot, url.value) : '';
    if (postgres === '') {
      problems.push('no PostgreSQL answered at DATABASE_ADMIN_URL (its version is read from the server)');
    }
    for (const port of ports) {
      if (yield* listening(appRoot, port)) {
        problems.push(`port ${port} is in use`);
      }
    }
    const awake = yield* execute(appRoot, 'pgrep', ['-x', 'caffeinate']);
    if (awake.exitCode !== 0) {
      problems.push(
        'caffeinate is not running (a sleeping machine fakes timeouts): run the proof under `caffeinate -i`',
      );
    }
    if (problems.length > 0) {
      return yield* new ProofError({ message: `The prerequisites are not met:\n- ${problems.join('\n- ')}` });
    }
    return { freeGigabytes: free, ports, postgres } satisfies Prerequisites;
  });

const generatedDiff = (repoRoot: string) =>
  execute(repoRoot, 'git', [
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--',
    '.',
    ':(exclude)app/docs/evidence/1906',
  ]).pipe(Effect.map(({ output }) => output.trim()));

interface Ran {
  readonly command: ProofCommand;
  readonly exitCode: number;
  readonly output: string;
  readonly seconds: number;
  /** Why the command did not run, when it did not. */
  readonly skipped?: string;
}

type Tests = Map<string, ReadonlyMap<string, 'FAIL' | 'PASS'>>;

/** The test results a directory holds (`test-results.json`, `test-results-plan.json`), of the commit they name. */
const resultsIn = (directory: string, name: string) =>
  Effect.gen(function* readResults() {
    const fileSystem = yield* FileSystem.FileSystem;
    const text = yield* fileSystem.readFileString(`${directory}/${name}`).pipe(Effect.option);
    return Option.isSome(text)
      ? Schema.decodeUnknownOption(Schema.fromJsonString(TestResultsSchema))(text.value)
      : Option.none();
  });

const observedFrom = (directory: string, plan: typeof PlanSchema.Type, tests: Tests, testsSha: string | undefined) =>
  Effect.gen(function* observedFromFiles() {
    const fileSystem = yield* FileSystem.FileSystem;
    const scenarios = new Map<string, { sha: string; steps: ReturnType<typeof stepsOf> }>();
    const merged: Tests = new Map(tests);
    for (const scenario of plan.scenarios) {
      const text = yield* fileSystem.readFileString(`${directory}/${scenario.file}.md`).pipe(Effect.option);
      const parsed = Option.isSome(text) ? stepsFromEvidenceMarkdown(text.value) : Option.none();
      if (Option.isSome(parsed)) {
        scenarios.set(scenario.key, { sha: parsed.value.sha, steps: parsed.value.steps });
        for (const [file, outcome] of testsFromSteps(parsed.value.steps)) {
          merged.set(file, new Map([...(merged.get(file) ?? []), ...outcome]));
        }
      }
    }
    return {
      scenarios,
      tests: merged,
      testsSha,
    } satisfies Observed;
  });

type StepsOf = NonNullable<
  ReturnType<typeof stepsFromEvidenceMarkdown> extends Option.Option<infer T> ? T : never
>['steps'];
const stepsOf = (): StepsOf => [];

interface Options {
  readonly dryRun: boolean;
  readonly from: Option.Option<string>;
  readonly out: Option.Option<string>;
  readonly phase: Option.Option<string>;
  readonly ports: Option.Option<string>;
  readonly recompute: boolean;
  readonly results: Option.Option<string>;
  readonly sha: Option.Option<string>;
  readonly suite: Option.Option<string>;
}

const loadInputs = (appRoot: string) =>
  Effect.gen(function* loadInputFiles() {
    const fileSystem = yield* FileSystem.FileSystem;
    const here = new URL('.', import.meta.url).pathname;
    const plan = yield* fileSystem
      .readFileString(`${here}cart-acceptance-plan.json`)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(PlanSchema))));
    const registry = loadRegistry(here);
    const approvals = decodeApprovals(yield* fileSystem.readFileString(`${appRoot}docs/evidence/1906/approvals.json`));
    const problems = registryProblems(registry, plan, approvals);
    if (problems.length > 0) {
      return yield* new ProofError({ message: `The bullet registry is not sound:\n- ${problems.join('\n- ')}` });
    }
    return { approvals, plan, registry };
  });

const runEnvironmentMarkdown = (sha: string, prerequisites: Prerequisites, ran: readonly Ran[], summary: string) =>
  [
    '# Run environment of the final proof of E29 Cart (#1906)',
    '',
    `- SHA: \`${sha}\` (the pinned commit; HEAD of the clean tree)`,
    `- PostgreSQL: \`${prerequisites.postgres}\` (read from the server by \`show server_version\`)`,
    `- Free disk at the start: ${prerequisites.freeGigabytes.toFixed(1)} GB`,
    `- Ports checked free: ${prerequisites.ports.length === 0 ? 'none configured' : prerequisites.ports.join(', ')}`,
    `- Result: ${summary}`,
    '',
    '## Commands, in the order they ran',
    '',
    ...ran.map(
      ({ command, exitCode }) =>
        `- \`${command.id}\` (${command.phase}, exit ${exitCode}): \`cd app/${command.cwd} && ${command.command} ${command.args.join(' ')}\` — ${command.note}`,
    ),
    '',
  ].join('\n');

/** The log of a run of one phase against the current tree: what ran, how long, what was skipped and why. */
const phaseLogMarkdown = (
  plan: typeof PlanSchema.Type,
  phase: string,
  head: string,
  dirty: boolean,
  ran: readonly Ran[],
  summary: string,
) =>
  [
    `# Run of the ${phase} phase of the final proof of E29 Cart (#1906)`,
    '',
    `- Commit: \`${head}\`${dirty ? ' (the tree had uncommitted changes: this is no evidence of the commit)' : ''}`,
    `- Result: ${summary}`,
    '',
    '| Step | Suite | Exit | Seconds | Files | Tests PASS | Tests FAIL | Skipped because |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...ran.map(({ command, exitCode, output, seconds, skipped }) => {
      const outcomes: FileOutcomes =
        command.suite === undefined ? new Map() : parseSuiteRun(plan.suites[command.suite], output);
      const all = [...outcomes.values()].flatMap((outcome) => [...outcome.values()]);
      return `| ${command.id} | ${command.suite ?? ''} | ${skipped === undefined ? exitCode : ''} | ${skipped === undefined ? seconds : ''} | ${command.tests.length} | ${all.filter((one) => one === 'PASS').length} | ${all.filter((one) => one === 'FAIL').length} | ${skipped ?? ''} |`;
    }),
    '',
  ].join('\n');

/** The static look of the dry run: does each test a bullet names exist, in a file of a step of the proof? */
const readinessOfAll = (appRoot: string, plan: typeof PlanSchema.Type, registry: Registry) =>
  Effect.gen(function* readinessOfRegistry() {
    const fileSystem = yield* FileSystem.FileSystem;
    const sources = new Map<string, string>();
    for (const bullet of registry.bullets) {
      for (const ref of bullet.evidence) {
        if (ref.kind === 'tests' && !sources.has(outcomeKey(ref.suite, ref.file))) {
          const { cwd } = plan.suites[ref.suite];
          const folder = cwd === '.' ? appRoot : `${appRoot}${cwd}/`;
          const text = yield* fileSystem.readFileString(`${folder}${ref.file}`).pipe(Effect.option);
          if (Option.isSome(text)) {
            sources.set(outcomeKey(ref.suite, ref.file), text.value);
          }
        }
      }
    }
    return new Map<string, Readiness>(
      registry.bullets.map((bullet) => [
        bullet.id,
        readinessOf(registry, bullet, (suite, file) => sources.get(outcomeKey(suite, file))),
      ]),
    );
  });

/** Runs one command and reads what it recorded of the tests of its suite into `tests`. */
const runOne = (
  appRoot: string,
  plan: typeof PlanSchema.Type,
  command: ProofCommand,
  out: string,
  restart: Option.Option<string>,
  tests: Tests,
) =>
  Effect.gen(function* runOneCommand() {
    if (command.restartSpicedb === true && Option.isSome(restart)) {
      yield* execute(appRoot, 'docker', ['restart', restart.value]);
    }
    const args = command.args.map((arg) => (arg === '{OUT}' ? out : arg));
    yield* Console.error(`running ${command.id} (${command.phase})`);
    const started = yield* Clock.currentTimeMillis;
    const done = yield* execute(
      `${appRoot}${command.cwd === '.' ? '' : command.cwd}`,
      command.command,
      args,
      command.env ?? {},
    );
    const seconds = Math.round(((yield* Clock.currentTimeMillis) - started) / 1000);
    if (command.suite !== undefined) {
      const outcomes = parseSuiteRun(plan.suites[command.suite], done.output);
      for (const { file, suite } of command.tests) {
        const outcome = outcomes.get(file);
        if (outcome !== undefined) {
          tests.set(outcomeKey(suite, file), outcome);
        }
      }
    }
    if (command.phase === 'acceptance') {
      const planned = yield* resultsIn(out, 'test-results-plan.json');
      if (Option.isSome(planned)) {
        for (const [key, outcome] of resultsToObserved(planned.value)) {
          tests.set(key, outcome);
        }
      }
    }
    if (command.phase === 'generate' || command.phase === 'build') {
      yield* mustSucceed(command.id, done);
    }
    return { command, exitCode: done.exitCode, output: done.output, seconds } satisfies Ran;
  });

/**
 * Runs the commands of the plan in the order given; a failing generate or build step ends the run. Unless `strict`, a
 * command whose suite needs something the environment lacks is skipped, with the reason, and never counted as run.
 */
const runCommands = (
  appRoot: string,
  plan: typeof PlanSchema.Type,
  commands: readonly ProofCommand[],
  out: string,
  strict: boolean,
  tests: Tests,
) =>
  Effect.gen(function* runAll() {
    const fileSystem = yield* FileSystem.FileSystem;
    const environment = yield* Config.all({
      admin: Config.option(Config.String('DATABASE_ADMIN_URL')),
      container: Config.option(Config.String('ONTOS_TEST_DB_CONTAINER')),
      endpoint: Config.option(Config.String('SPICEDB_ENDPOINT')),
      spicedb: Config.option(Config.String('SPICEDB_RESTART_CONTAINER')),
    });
    const present = new Set([
      ...(Option.isSome(environment.admin) ? ['DATABASE_ADMIN_URL'] : []),
      ...(Option.isSome(environment.container) ? ['ONTOS_TEST_DB_CONTAINER'] : []),
      ...(Option.isSome(environment.endpoint) ? ['SPICEDB_ENDPOINT'] : []),
    ]);
    const ran: Ran[] = [];
    for (const command of commands) {
      const unmet = command.suite === undefined || strict ? [] : unmetNeeds(plan.suites[command.suite].needs, present);
      if (unmet.length > 0) {
        yield* Console.error(`skipping ${command.id}: ${unmet.join('; ')}`);
        ran.push({ command, exitCode: -1, output: '', seconds: 0, skipped: unmet.join('; ') });
      } else {
        ran.push(yield* runOne(appRoot, plan, command, out, environment.spicedb, tests));
      }
    }
    yield* fileSystem.makeDirectory(out, { recursive: true });
    return ran;
  });

const runPhase = (options: Options, phase: string) =>
  Effect.gen(function* runOnePhase() {
    const fileSystem = yield* FileSystem.FileSystem;
    const appRoot = APP_ROOT;
    const repoRoot = `${appRoot}../`;
    const { approvals, plan, registry } = yield* loadInputs(appRoot);
    if (Option.isNone(options.out) || options.out.value.includes('docs/evidence')) {
      return yield* new ProofError({
        message: '--phase writes the results of a run against the current tree: give --out, not the evidence folder',
      });
    }
    const out = options.out.value;
    const head = (yield* execute(repoRoot, 'git', ['rev-parse', 'HEAD'])).output.trim();
    const dirty = (yield* generatedDiff(repoRoot)) !== '';
    const wanted = Option.isSome(options.suite) ? options.suite.value.split(',') : undefined;
    const commands = registry.commands.filter(
      ({ phase: own, suite }) =>
        own === phase && (wanted === undefined || (suite !== undefined && wanted.includes(suite))),
    );
    if (commands.length === 0) {
      return yield* new ProofError({ message: `no command of the phase ${phase} matches the suites asked for` });
    }
    const before = yield* resultsIn(out, RESULTS_FILE);
    const tests: Tests = new Map(
      Option.isSome(before) && before.value.sha === head ? resultsToObserved(before.value) : [],
    );
    const ran = yield* runCommands(appRoot, plan, commands, out, false, tests);
    const observed = yield* observedFrom(out, plan, tests, head);
    const results = evaluateRegistry(registry, plan, observed, approvals, head, false);
    const table = tableMarkdown({ acceptStale: false, head, mode: 'final', registry, results });
    const failed = ran
      .filter(({ exitCode, skipped }) => skipped === undefined && exitCode !== 0)
      .map(({ command }) => command.id);
    const skipped = ran.filter(({ skipped: why }) => why !== undefined).map(({ command }) => command.id);
    const summary = `${ran.length - skipped.length} of ${ran.length} steps ran (${skipped.length} skipped), ${failed.length} exited non-zero; bullets: ${countsLine(results.map(({ status }) => status))}`;
    yield* fileSystem.writeFileString(
      `${out}/test-results.json`,
      `${JSON.stringify(resultsFromObserved(head, tests), undefined, 2)}\n`,
    );
    yield* fileSystem.writeFileString(`${out}/acceptance-table.md`, table);
    yield* fileSystem.writeFileString(
      `${out}/run-${[phase, ...(wanted ?? [])].join('-')}.md`,
      phaseLogMarkdown(plan, phase, head, dirty, ran, summary),
    );
    yield* Console.log(summary);
    return failed.length === 0
      ? yield* Effect.void
      : yield* new ProofError({ message: `failed: ${failed.join(', ')}` });
  });

/** Recomputes the table from the stored results of a directory, running nothing: the effect of the model on a run. */
const recompute = (options: Options, directory: string) =>
  Effect.gen(function* recomputeTable() {
    const fileSystem = yield* FileSystem.FileSystem;
    const appRoot = APP_ROOT;
    const { approvals, plan, registry } = yield* loadInputs(appRoot);
    const stored = yield* resultsIn(directory, RESULTS_FILE);
    if (Option.isNone(stored)) {
      return yield* new ProofError({ message: `${directory}/test-results.json is missing or unreadable` });
    }
    const tests: Tests = new Map(resultsToObserved(stored.value));
    const planned = yield* resultsIn(directory, 'test-results-plan.json');
    if (Option.isSome(planned)) {
      for (const [key, outcome] of resultsToObserved(planned.value)) {
        tests.set(key, outcome);
      }
    }
    const head = stored.value.sha;
    const observed = yield* observedFrom(directory, plan, tests, head);
    const results = evaluateRegistry(registry, plan, observed, approvals, head, false);
    const table = tableMarkdown({ acceptStale: false, head, mode: 'recompute', registry, results });
    yield* Console.log(table);
    if (Option.isSome(options.out)) {
      if (options.out.value.includes('docs/evidence')) {
        return yield* new ProofError({ message: '--recompute writes no evidence: give --out outside docs/evidence' });
      }
      yield* fileSystem.makeDirectory(options.out.value, { recursive: true });
      yield* fileSystem.writeFileString(`${options.out.value}/acceptance-table.md`, table);
    }
    return acceptedIssueCount(registry, results) === registry.issues.length
      ? yield* Effect.void
      : yield* new ProofError({ message: headlineOf(registry, results) });
  });

const run = (options: Options) =>
  Effect.gen(function* runProof() {
    if (options.recompute) {
      return Option.isSome(options.results)
        ? yield* recompute(options, options.results.value)
        : yield* new ProofError({ message: '--recompute needs --results <directory>' });
    }
    if (Option.isSome(options.phase)) {
      return yield* runPhase(options, options.phase.value);
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const appRoot = APP_ROOT;
    const repoRoot = `${appRoot}../`;
    const { approvals, plan, registry } = yield* loadInputs(appRoot);
    const head = (yield* execute(repoRoot, 'git', ['rev-parse', 'HEAD'])).output.trim();
    const defaultOut = `${appRoot}docs/evidence/1906`;
    const out = Option.getOrElse(options.out, () => defaultOut);

    if (options.dryRun) {
      const from = Option.getOrElse(options.from, () => defaultOut);
      const recorded = yield* resultsIn(from, RESULTS_FILE);
      const tests: Tests = new Map(Option.isSome(recorded) ? resultsToObserved(recorded.value) : []);
      const observed = yield* observedFrom(from, plan, tests, Option.isSome(recorded) ? recorded.value.sha : undefined);
      const results = evaluateRegistry(registry, plan, observed, approvals, head, true);
      const readiness = yield* readinessOfAll(appRoot, plan, registry);
      const table = tableMarkdown({ acceptStale: true, head, mode: 'dry-run', readiness, registry, results });
      yield* Console.log(table);
      if (Option.isSome(options.out)) {
        yield* fileSystem.makeDirectory(out, { recursive: true });
        yield* fileSystem.writeFileString(`${out}/acceptance-table.md`, table);
      }
      const accepted = acceptedIssueCount(registry, results);
      return accepted === registry.issues.length
        ? yield* Effect.void
        : yield* new ProofError({ message: headlineOf(registry, results) });
    }

    const sha = Option.getOrElse(options.sha, () => '');
    const ports = Option.getOrElse(options.ports, () => '')
      .split(',')
      .filter((port) => port !== '');
    const prerequisites = yield* checkPrerequisites(repoRoot, appRoot, sha, head, ports);
    yield* Console.error(
      `prerequisites met at ${head}: PostgreSQL ${prerequisites.postgres}, ${prerequisites.freeGigabytes.toFixed(1)} GB free`,
    );
    const tests: Tests = new Map();
    const ran: Ran[] = [];
    for (const phase of PHASES) {
      const commands = registry.commands.filter((one) => one.phase === phase);
      ran.push(...(yield* runCommands(appRoot, plan, commands, out, true, tests)));
      if (phase === 'generate') {
        const diff = yield* generatedDiff(repoRoot);
        if (diff !== '') {
          return yield* new ProofError({ message: `the generated files are not up to date at ${head}:\n${diff}` });
        }
      }
    }
    // The plan runner exits non-zero on a FAIL step; its evidence is still the evidence of the run.
    const observed = yield* observedFrom(out, plan, tests, head);
    const results = evaluateRegistry(registry, plan, observed, approvals, head, false);
    const table = tableMarkdown({ acceptStale: false, head, mode: 'final', registry, results });
    const accepted = acceptedIssueCount(registry, results);
    const summary = `${headlineOf(registry, results)}; bullets: ${countsLine(results.map(({ status }) => status))}`;
    yield* fileSystem.makeDirectory(out, { recursive: true });
    yield* fileSystem.writeFileString(
      `${out}/test-results.json`,
      `${JSON.stringify(resultsFromObserved(head, tests), undefined, 2)}\n`,
    );
    yield* fileSystem.writeFileString(`${out}/acceptance-table.md`, table);
    yield* fileSystem.writeFileString(
      `${out}/run-environment.md`,
      runEnvironmentMarkdown(head, prerequisites, ran, summary),
    );
    yield* Console.log(summary);
    return accepted === registry.issues.length
      ? yield* Effect.void
      : yield* new ProofError({ message: `not accepted: ${summary}` });
  });

const cli = Command.make(
  'e29-final-proof',
  {
    dryRun: Flag.Boolean('dry-run').pipe(
      Flag.withDescription('Evaluate the registry on the evidence that exists; build and run nothing'),
      Flag.withDefault(false),
    ),
    from: Flag.String('from').pipe(Flag.withDescription('Directory of the evidence a dry run reads'), Flag.optional),
    out: Flag.String('out').pipe(Flag.withDescription('Directory the evidence is written to'), Flag.optional),
    phase: Flag.String('phase').pipe(
      Flag.withDescription('Run only the commands of this phase (owner, composed, browser) against the current tree'),
      Flag.optional,
    ),
    ports: Flag.String('ports').pipe(Flag.withDescription('Comma separated ports that must be free'), Flag.optional),
    recompute: Flag.Boolean('recompute').pipe(
      Flag.withDescription('Recompute the acceptance table from stored results; run nothing'),
      Flag.withDefault(false),
    ),
    results: Flag.String('results').pipe(
      Flag.withDescription('With --recompute: the directory holding test-results.json and the scenario evidence'),
      Flag.optional,
    ),
    sha: Flag.String('sha').pipe(Flag.withDescription('The full commit the proof is pinned to'), Flag.optional),
    suite: Flag.String('suite').pipe(
      Flag.withDescription('With --phase: only these suites, comma separated (one at a time is the rule)'),
      Flag.optional,
    ),
  },
  run,
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  const exit = await ManagedRuntime.make(NodeServices.layer).runPromiseExit(
    Effect.scoped(Command.run(cli, { version: '1.0.0' })).pipe(
      Effect.tapCause((cause) => Console.error(Cause.pretty(cause))),
    ),
  );
  process.exitCode = Exit.isSuccess(exit) ? 0 : 1;
}
