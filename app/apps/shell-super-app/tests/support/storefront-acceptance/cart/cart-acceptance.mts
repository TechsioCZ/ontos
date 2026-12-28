#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import { Cause, Config, Console, Effect, Exit, FileSystem, ManagedRuntime, Option, Path, Schema, Stream } from 'effect';
import { Command, Flag } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { roleOf, stepVerdictOf } from './cart-acceptance-level.mts';
import { BROWSER_SUITES, JourneyFileSchema, PlanSchema, VERDICT_ORDER } from './cart-acceptance-model.mts';
import type {
  JourneyRecord,
  PartResult,
  PartSpec,
  ScenarioSpec,
  StepResult,
  StepSpec,
  SuiteKey,
  TestRef,
  Verdict,
} from './cart-acceptance-model.mts';
import { outcomeKey, parseSuiteRun, resultsFromObserved, suiteInvocation } from './cart-suites.mts';
import type { SuiteOutcome } from './rstest-output.mts';

/*
 * The acceptance harness of E29 Cart (#1915). It runs the plan of `cart-acceptance-plan.json` and gives every step one
 * verdict, prints it and records it as one evidence file per scenario:
 *
 *   PASS              every part ran on real services only and passed
 *   FAIL              a part ran and did not hold, or its test no longer exists, or a blocker was found resolved
 *   BLOCKED_UPSTREAM  a part needs an owner that has not delivered it; the owner, issues and reason are recorded
 *   SUBSTITUTED       a part ran, but a scripted owner or transport stood in; the substitute is named, never a PASS
 *   NOT_RUN           the environment for a part is missing
 *
 * The verdict of a step is taken from the composed run at step level (H9a): the browser or composed parts decide, in the
 * order FAIL, BLOCKED_UPSTREAM, NOT_RUN, SUBSTITUTED, PASS. A part with a scripted neighbour is SUPPORTING evidence: it
 * is listed with its own verdict, a failure of it fails the step, and it never gives a PASS. A decisive part that lists
 * any substitute makes the step SUBSTITUTED. Nothing is green by substitution. A blocker that is only declared by the
 * plan says so in its record; a probed one is checked against the tree in this run, and a blocker that no longer holds
 * fails the step until the real run is wired.
 *
 * The run needs a clean committed tree (the evidence names the commit it ran on), a PostgreSQL the owner suites can
 * reach (DATABASE_ADMIN_URL and the variables of `pnpm db:migrate`), and for the Customer Context Action suite a build
 * of that exact commit. The suites run one file at a time, from source, each file in one process of `nice`, and the
 * result of every test of every file is read from the runner's JSON and written to `test-results-plan.json`.
 *
 *   mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts [--scenario I1-GUEST]
 */

class AcceptanceRunError extends Schema.TaggedError<AcceptanceRunError>()('AcceptanceRunError', {
  message: Schema.String,
}) {}

interface Observations {
  readonly environment: boolean;
  readonly files: ReadonlyMap<string, SuiteOutcome>;
  /** The journeys of the browser run of this commit, by id; absent when no browser run was made or its file is stale. */
  readonly journeys: ReadonlyMap<string, JourneyRecord>;
  /** Why `journeys` is empty, when it is. */
  readonly journeysNote: string;
  /** Whether a suite needs a PostgreSQL to run at all. */
  readonly needsDatabase: (suite: SuiteKey) => boolean;
}

const BROWSER_SUITE_KEY = 'composed-world';

/** What a judge says of a part; the role of the part in its step is added by `judgePart`. */
type Judged = Omit<PartResult, 'role'>;

const fileKey = outcomeKey;

const runCommand = (cwd: string, command: string, args: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* runCommandScoped() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, [...args], {
          cwd,
          extendEnv: true,
          stderr: 'pipe',
          stdin: 'ignore',
          stdout: 'pipe',
        }),
      );
      const [code, text] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], {
        concurrency: 'unbounded',
      });
      return { exitCode: Number(code), output: text };
    }),
  );

const git = (root: string, args: readonly string[]) =>
  runCommand(root, 'git', args).pipe(Effect.map(({ output }) => output.trim()));

const testsOf = (parts: readonly PartSpec[]): readonly TestRef[] =>
  parts.flatMap((part) => (part.kind === 'tests' ? part.tests : []));

const needsDatabaseIn = (plan: typeof PlanSchema.Type) => (suite: SuiteKey) =>
  plan.suites[suite].needs.includes('postgres');

const browserPartsOf = (parts: readonly PartSpec[]) =>
  parts.filter((part): part is Extract<PartSpec, { kind: 'browser' }> => part.kind === 'browser');

/** Runs one browser suite and reads the journeys it recorded for the commit the run is made on. */
const observeBrowserSuite = (
  appRoot: string,
  plan: typeof PlanSchema.Type,
  sha: string,
  suite: (typeof BROWSER_SUITES)[number],
  files: Map<string, SuiteOutcome>,
) =>
  Effect.gen(function* observeJourneys() {
    const fileSystem = yield* FileSystem.FileSystem;
    const file = `${appRoot}${suite.journeys}`;
    yield* fileSystem.remove(file, { force: true });
    // The owners of the world listen on fixed ports, which the previous suite of this run may still hold for a moment: a
    // run that wrote no journey file is repeated once after a pause.
    const attempt = Effect.gen(function* attempting() {
      const invocation = suiteInvocation(plan.suites[BROWSER_SUITE_KEY], [suite.file]);
      const { output } = yield* runCommand(`${appRoot}${invocation.cwd}`, invocation.command, invocation.args);
      const outcome = parseSuiteRun(plan.suites[BROWSER_SUITE_KEY], output).get(suite.file) ?? new Map();
      files.set(fileKey(BROWSER_SUITE_KEY, suite.file), outcome);
      yield* Console.error(`ran ${BROWSER_SUITE_KEY} ${suite.file}: ${outcome.size} tests`);
      return yield* fileSystem.readFileString(file).pipe(Effect.option);
    });
    const first = yield* attempt;
    const text = Option.isSome(first) ? first : yield* Effect.sleep('45 seconds').pipe(Effect.andThen(attempt));
    if (Option.isNone(text)) {
      return { journeys: new Map<string, JourneyRecord>(), note: `${suite.file} wrote no journey file` };
    }
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(JourneyFileSchema))(text.value).pipe(
      Effect.option,
    );
    if (Option.isNone(decoded)) {
      return { journeys: new Map<string, JourneyRecord>(), note: `the journey file of ${suite.file} is not readable` };
    }
    return decoded.value.sha === sha
      ? { journeys: new Map(decoded.value.journeys.map((record) => [record.id, record] as const)), note: '' }
      : {
          journeys: new Map<string, JourneyRecord>(),
          note: `the journey file of ${suite.file} is of ${decoded.value.sha}, not of ${sha}`,
        };
  });

const journeyIdsOf = (selected: readonly ScenarioSpec[]) =>
  selected.flatMap(({ steps }) => steps.flatMap(({ parts }) => browserPartsOf(parts).map(({ journey }) => journey)));

/** Runs the browser suites and merges the journeys they recorded; a later suite runs only for a journey still missing. */
const observeBrowser = (
  appRoot: string,
  plan: typeof PlanSchema.Type,
  selected: readonly ScenarioSpec[],
  sha: string,
  files: Map<string, SuiteOutcome>,
) =>
  Effect.gen(function* observeAllJourneys() {
    const wanted = new Set(journeyIdsOf(selected));
    const journeys = new Map<string, JourneyRecord>();
    const notes: string[] = [];
    for (const suite of BROWSER_SUITES) {
      if ([...wanted].every((id) => journeys.has(id))) {
        break;
      }
      const seen = yield* observeBrowserSuite(appRoot, plan, sha, suite, files);
      for (const [id, record] of seen.journeys) {
        journeys.set(id, record);
      }
      if (seen.note !== '') {
        notes.push(seen.note);
      }
    }
    return { journeys, note: notes.join('; ') };
  });

/** Runs each test file once, one process at a time, and reads what it printed. */
const observe = (appRoot: string, plan: typeof PlanSchema.Type, selected: readonly ScenarioSpec[], sha: string) =>
  Effect.gen(function* observeSuites() {
    const databaseUrl = yield* Config.option(Config.String('DATABASE_ADMIN_URL'));
    const refs = selected.flatMap(({ steps }) => testsOf(steps.flatMap(({ parts }) => parts)));
    const wanted = [...new Map(refs.map((ref) => [fileKey(ref.suite, ref.file), ref])).values()];
    const files = new Map<string, SuiteOutcome>();
    const environment = Option.isSome(databaseUrl);
    const needsDatabase = needsDatabaseIn(plan);
    for (const ref of wanted) {
      if (needsDatabase(ref.suite) && !environment) {
        continue;
      }
      const invocation = suiteInvocation(plan.suites[ref.suite], [ref.file]);
      const { output } = yield* runCommand(`${appRoot}${invocation.cwd}`, invocation.command, invocation.args);
      const outcome = parseSuiteRun(plan.suites[ref.suite], output).get(ref.file) ?? new Map();
      files.set(fileKey(ref.suite, ref.file), outcome);
      yield* Console.error(`ran ${ref.suite} ${ref.file}: ${outcome.size} tests`);
    }
    const browsing = selected.some(({ steps }) => steps.some(({ parts }) => browserPartsOf(parts).length > 0));
    const browsed =
      browsing && environment
        ? yield* observeBrowser(appRoot, plan, selected, sha, files)
        : { journeys: new Map<string, JourneyRecord>(), note: 'the browser suite was not run (no database)' };
    return {
      environment,
      files,
      journeys: browsed.journeys,
      journeysNote: browsed.note,
      needsDatabase,
    } satisfies Observations;
  });

const judgeTests = (part: Extract<PartSpec, { kind: 'tests' }>, observations: Observations): Judged => {
  if (part.tests.some(({ suite }) => observations.needsDatabase(suite)) && !observations.environment) {
    return {
      level: part.level,
      observed: 'DATABASE_ADMIN_URL is not set, so the PostgreSQL suites did not run',
      realServices: [],
      substitutes: [],
      verdict: 'NOT_RUN',
    };
  }
  const lines: string[] = [];
  let failedAny = false;
  for (const ref of part.tests) {
    const outcome = observations.files.get(fileKey(ref.suite, ref.file));
    const titles = outcome === undefined ? [] : [...outcome.keys()];
    const matched = ref.name === '*' ? titles : titles.filter((title) => title.includes(ref.name));
    const failed = matched.filter((title) => outcome?.get(title) !== 'PASS');
    failedAny ||= matched.length === 0 || failed.length > 0;
    if (matched.length === 0) {
      lines.push(`no test of ${ref.file} is titled “${ref.name}” (it did not run, or the plan is stale)`);
    } else if (failed.length > 0) {
      lines.push(`FAILED in ${fileKey(ref.suite, ref.file)}: ${failed.join('; ')}`);
    } else {
      lines.push(
        `${matched.length} passed in ${fileKey(ref.suite, ref.file)}: ${ref.name === '*' ? 'every test' : ref.name}`,
      );
    }
  }
  let verdict: Verdict = part.substitutes.length > 0 ? 'SUBSTITUTED' : 'PASS';
  if (failedAny) {
    verdict = 'FAIL';
  }
  return {
    level: part.level,
    observed: lines.join(' | '),
    realServices: part.real,
    substitutes: part.substitutes,
    verdict,
  };
};

interface Probed {
  readonly holds: boolean;
  readonly observed: string;
}

/** What the tree says about one blocker: does it still hold? */
const probes = (appRoot: string) =>
  Effect.gen(function* makeProbes() {
    const fileSystem = yield* FileSystem.FileSystem;
    const read = (path: string) => fileSystem.readFileString(`${appRoot}${path}`);
    return {
      declared: Effect.succeed({
        holds: true,
        observed: 'declared by the plan; not probed in this run',
      } satisfies Probed),
      'market-eligibility-unwired': Effect.gen(function* marketEligibility() {
        const production = yield* read(
          'verticals/commerce-customer-context/src/services/purchase-purpose-context-production.ts',
        );
        const unwired =
          /market:\s*PurchasePurposeMarketEligibility\s*=\s*unavailablePurchasePurposeMarketEligibility/u.test(
            production,
          );
        return {
          holds: unwired,
          observed: `production purchase-purpose context Market eligibility bound to the unavailable port: ${unwired}`,
        } satisfies Probed;
      }),
      'repeat-owner-unavailable': Effect.gen(function* repeatOwner() {
        const layers = yield* read(
          'verticals/commerce-customer-context/api/commerce-customer-context-production-layers.ts',
        );
        const unavailable = /Layer\.succeed\(RepeatCartOwner,\s*unavailable/u.test(layers);
        return {
          holds: unavailable,
          observed: `production RepeatCartOwner bound to the unavailable port: ${unavailable}`,
        } satisfies Probed;
      }),
    };
  });

const judgeBlocked = (appRoot: string, part: Extract<PartSpec, { kind: 'blocked' }>) =>
  Effect.gen(function* blocked() {
    const available = yield* probes(appRoot);
    const { holds, observed } = yield* available[part.blocker.probe];
    const { issues, owner, reason } = part.blocker;
    return holds
      ? ({
          blocker: { issues, owner, reason },
          level: part.level,
          observed: `${observed}. ${reason}`,
          realServices: [],
          substitutes: [],
          verdict: 'BLOCKED_UPSTREAM',
        } satisfies Judged)
      : ({
          level: part.level,
          observed: `${observed}. The blocker no longer holds: wire the real run of this part`,
          realServices: [],
          substitutes: [],
          verdict: 'FAIL',
        } satisfies Judged);
  });

/**
 * A part the browser answers: the record of the journey of this commit. A passed journey ran on the real reference
 * Storefront, its real BFF and the real D24; a blocked one stopped at an owner the record names, and what the page
 * showed there is part of the record; a journey that is not in the record did not run.
 */
const judgeBrowser = (part: Extract<PartSpec, { kind: 'browser' }>, observations: Observations): Judged => {
  const record = observations.journeys.get(part.journey);
  if (record === undefined) {
    const { issues, owner, reason } = part.blocker;
    return {
      blocker: { issues, owner, reason },
      level: part.level,
      observed: `journey ${part.journey} did not run at this commit: ${observations.journeysNote || 'it is not in the record'}`,
      realServices: [],
      substitutes: [],
      verdict: 'NOT_RUN',
    };
  }
  const calls = record.calls.length === 0 ? 'none' : record.calls.join('; ');
  const observed = `${record.observed} [D24 calls of the backend: ${calls}]`;
  const failing = record.firstFailingStep === undefined ? '' : `first failing step: ${record.firstFailingStep}. `;
  if (record.outcome === 'FAILED') {
    return {
      level: part.level,
      observed: `${failing}${observed}`,
      realServices: [],
      substitutes: [],
      verdict: 'FAIL',
    };
  }
  if (record.outcome === 'BLOCKED_UPSTREAM') {
    const blocker = record.blockedBy ?? part.blocker;
    return {
      blocker: { issues: blocker.issues, owner: blocker.owner, reason: blocker.reason },
      level: part.level,
      observed: `${failing}${observed}`,
      realServices: part.real,
      substitutes: part.substitutes,
      verdict: 'BLOCKED_UPSTREAM',
    };
  }
  return {
    level: part.level,
    observed,
    realServices: part.real,
    substitutes: part.substitutes,
    verdict: part.substitutes.length > 0 ? 'SUBSTITUTED' : 'PASS',
  };
};

const CART_SOURCES = ['verticals/commerce-cart', 'verticals/commerce-storefront-api'] as const;
const SOURCE_FOLDERS = ['src', 'api', 'shared', 'server'] as const;
const IMPORT_FROM = /from\s+'(?<specifier>\.[^']+)'/gu;

const judgeScan = (appRoot: string, part: Extract<PartSpec, { kind: 'scan' }>) =>
  Effect.gen(function* scan() {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (part.scan === 'reference-ui-kit') {
      const directory = `${appRoot}apps/storefront-reference/src/cart`;
      const files = (yield* fileSystem.readDirectory(directory)).filter((name) => name.endsWith('.tsx'));
      const sources = yield* Effect.forEach(files, (name) => fileSystem.readFileString(`${directory}/${name}`), {
        concurrency: 1,
      });
      const importing = sources.filter((source) => source.includes('@techsio/ui-kit')).length;
      const raw = files.filter((_, index) => /<(?:button|input|select|dialog|textarea)\b/u.test(sources[index] ?? ''));
      const rawText = raw.length === 0 ? 'none' : raw.join(', ');
      return {
        level: part.level,
        observed: `${importing} of ${files.length} Cart screen files import @techsio/ui-kit; raw form controls in: ${rawText}`,
        realServices: ['source files of apps/storefront-reference/src/cart'],
        substitutes: [],
        verdict: importing > 0 && raw.length === 0 ? 'PASS' : 'FAIL',
      } satisfies Judged;
    }
    const violations: string[] = [];
    let scanned = 0;
    for (const own of CART_SOURCES) {
      for (const folder of SOURCE_FOLDERS) {
        const root = `${appRoot}${own}/${folder}`;
        if (!(yield* fileSystem.exists(root))) {
          continue;
        }
        const names = (yield* fileSystem.readDirectory(root, { recursive: true })).filter((name) =>
          /\.m?tsx?$/u.test(name),
        );
        for (const name of names) {
          const file = `${root}/${name}`;
          const source = yield* fileSystem.readFileString(file);
          scanned += 1;
          for (const match of source.matchAll(IMPORT_FROM)) {
            const specifier = match.groups?.['specifier'] ?? '';
            const resolved = path.resolve(path.dirname(file), specifier);
            const crossed = /\/verticals\/(?<vertical>[^/]+)\//u.exec(resolved)?.groups?.['vertical'];
            if (crossed !== undefined && !own.endsWith(crossed)) {
              violations.push(`${own}/${folder}/${name} -> ${specifier}`);
            }
          }
        }
      }
    }
    const crossings = violations.length === 0 ? 'none' : violations.join(', ');
    return {
      level: part.level,
      observed: `${scanned} source files scanned; relative imports into another vertical: ${crossings}`,
      realServices: ['source files of commerce-cart and commerce-storefront-api'],
      substitutes: [],
      verdict: violations.length === 0 ? 'PASS' : 'FAIL',
    } satisfies Judged;
  });

const unique = (values: readonly string[]) => [...new Set(values)];

const judgePart = (appRoot: string, observations: Observations, part: PartSpec) => {
  const role = roleOf(part);
  if (part.kind === 'tests') {
    return Effect.succeed({ ...judgeTests(part, observations), role } satisfies PartResult);
  }
  if (part.kind === 'browser') {
    return Effect.succeed({ ...judgeBrowser(part, observations), role } satisfies PartResult);
  }
  if (part.kind === 'blocked') {
    return Effect.map(judgeBlocked(appRoot, part), (one): PartResult => ({ ...one, role }));
  }
  return Effect.map(judgeScan(appRoot, part), (one): PartResult => ({ ...one, role }));
};

const judgeStep = (appRoot: string, observations: Observations, step: StepSpec, command: string) =>
  Effect.gen(function* judgeOneStep() {
    const parts = yield* Effect.forEach(step.parts, (part) => judgePart(appRoot, observations, part), {
      concurrency: 1,
    });
    const decisive = parts.filter(({ role }) => role === 'DECISIVE');
    const ran = decisive.filter((part) => part.verdict === 'PASS' || part.verdict === 'SUBSTITUTED');
    const substituted = decisive.filter((part) => part.verdict === 'SUBSTITUTED');
    return {
      command,
      expected: step.expected,
      observed: parts
        .map(
          (part) =>
            `[${part.verdict}${part.role === 'SUPPORTING' ? ', supporting' : ''}] ${part.level}: ${part.observed}`,
        )
        .join('\n'),
      parts,
      realServices: unique(ran.flatMap((part) => part.realServices)),
      step: step.step,
      substitutes: unique(substituted.flatMap((part) => part.substitutes)),
      verdict: stepVerdictOf(parts),
    } satisfies StepResult;
  });

const countsOf = (items: readonly { readonly verdict: Verdict }[]) =>
  VERDICT_ORDER.map((one) => `${items.filter(({ verdict }) => verdict === one).length} ${one}`).join(', ');

const idsOf = (issues: readonly number[]) => issues.map((issue) => `#${issue}`).join(', ');

const stepMarkdown = (step: StepResult) => [
  `### ${step.verdict} — ${step.step}`,
  '',
  `- Expected: ${step.expected}`,
  `- Real services: ${step.realServices.length === 0 ? 'none' : step.realServices.join('; ')}`,
  `- Substitutes: ${step.substitutes.length === 0 ? 'none' : step.substitutes.join('; ')}`,
  '- Observed:',
  ...step.parts.flatMap((part) => [
    `  - **${part.verdict}**${part.role === 'SUPPORTING' ? ' (supporting, lower level)' : ''} ${part.level}: ${part.observed}`,
    ...(part.blocker === undefined
      ? []
      : [`    - Blocked by: ${part.blocker.owner} (issues ${idsOf(part.blocker.issues)})`]),
  ]),
  '',
];

const FENCE = '```';
const markdownOf = (scenario: ScenarioSpec, steps: readonly StepResult[], sha: string, command: string) => {
  const evidence = { command, scenario: scenario.key, sha, steps };
  return [
    `# ${scenario.key} — evidence for #${scenario.issue} (E29 Cart, #1915)`,
    '',
    `- SHA: \`${sha}\` (\`git rev-parse HEAD\` of the clean tree the run was made on)`,
    `- Command: \`${command}\``,
    '- Scope: local run on the developer machine; no cloud, no deployment; the PostgreSQL and SpiceDB it was given are named in the run-environment file of this folder',
    `- Steps: ${countsOf(steps)}`,
    `- Parts: ${countsOf(steps.flatMap((step) => step.parts))}`,
    '',
    'The verdict of a step is that of its composed or browser parts (H9a). A part with a scripted neighbour is supporting',
    'evidence, listed with its own verdict. A SUBSTITUTED step ran, but a scripted owner or transport stood in, and never',
    'counts as a PASS. A BLOCKED_UPSTREAM part names the owner and issues that owe the missing piece.',
    `The rules and Gherkin are those of #${scenario.issue}; its comments are binding.`,
    '',
    ...steps.flatMap((step) => stepMarkdown(step)),
    `${FENCE}json acceptance-evidence`,
    JSON.stringify(evidence, undefined, 2),
    FENCE,
    '',
  ].join('\n');
};

const printScenario = (scenario: ScenarioSpec, steps: readonly StepResult[], sha: string) =>
  Effect.gen(function* print() {
    yield* Console.log(`\n${scenario.key} (#${scenario.issue}) at ${sha}`);
    for (const step of steps) {
      yield* Console.log(`  ${step.verdict.padEnd(16)} ${step.step}`);
      for (const part of step.parts) {
        const note = part.blocker === undefined ? part.observed : `${part.blocker.owner} ${idsOf(part.blocker.issues)}`;
        yield* Console.log(`    ${part.verdict.padEnd(16)} ${part.level} — ${note.slice(0, 160)}`);
      }
    }
    yield* Console.log(`  steps: ${countsOf(steps)}`);
  });

interface Options {
  readonly allowDirty: boolean;
  readonly out: Option.Option<string>;
  readonly scenario: Option.Option<string>;
}

const run = (options: Options) =>
  Effect.gen(function* runAcceptance() {
    const fileSystem = yield* FileSystem.FileSystem;
    const appRoot = new URL('../../../../../../', import.meta.url).pathname;
    const repoRoot = `${appRoot}../`;
    const plan = yield* fileSystem
      .readFileString(new URL('cart-acceptance-plan.json', import.meta.url).pathname)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(PlanSchema))));
    const outDirectory = Option.getOrElse(options.out, () => `${appRoot}docs/evidence/1906`);
    const wanted = Option.getOrUndefined(options.scenario);
    const selected = plan.scenarios.filter(({ key }) => wanted === undefined || key === wanted);
    if (selected.length === 0) {
      return yield* new AcceptanceRunError({ message: 'No such scenario' });
    }
    if (options.allowDirty && Option.isNone(options.out)) {
      return yield* new AcceptanceRunError({
        message: '--allow-dirty needs --out: it never writes the evidence of #1906',
      });
    }
    const sha = yield* git(repoRoot, ['rev-parse', 'HEAD']);
    const dirty = yield* git(repoRoot, [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      '.',
      ':(exclude)app/docs/evidence/1906',
    ]);
    if (dirty !== '' && !options.allowDirty) {
      return yield* new AcceptanceRunError({
        message: `The tree is not clean, so the evidence cannot name a commit:\n${dirty}`,
      });
    }
    const observations = yield* observe(appRoot, plan, selected, sha);
    yield* fileSystem.makeDirectory(outDirectory, { recursive: true });
    yield* fileSystem.writeFileString(
      `${outDirectory}/test-results-plan.json`,
      `${JSON.stringify(resultsFromObserved(sha, observations.files), undefined, 2)}\n`,
    );
    let failed = 0;
    for (const scenario of selected) {
      const command = `cd app && mise exec -- node apps/shell-super-app/tests/support/storefront-acceptance/cart/cart-acceptance.mts --scenario ${scenario.key}`;
      // The first step of I5 is derived from I1-I4 by the gate: a recorded statement would be a statement, not a run.
      const derived = scenario.key === 'I5-INDEPENDENCE' ? scenario.steps.slice(1) : scenario.steps;
      const steps = yield* Effect.forEach(derived, (step) => judgeStep(appRoot, observations, step, command), {
        concurrency: 1,
      });
      yield* fileSystem.writeFileString(
        `${outDirectory}/${scenario.file}.md`,
        markdownOf(scenario, steps, sha, command),
      );
      yield* printScenario(scenario, steps, sha);
      failed += steps.filter(({ verdict }) => verdict === 'FAIL').length;
    }
    return failed > 0 ? yield* new AcceptanceRunError({ message: `${failed} step(s) FAILED` }) : yield* Effect.void;
  });

const cli = Command.make(
  'cart-acceptance',
  {
    allowDirty: Flag.Boolean('allow-dirty').pipe(
      Flag.withDescription('Iterate on an uncommitted tree; needs --out, and its output is no evidence'),
      Flag.withDefault(false),
    ),
    out: Flag.String('out').pipe(Flag.withDescription('Directory for the evidence files'), Flag.optional),
    scenario: Flag.String('scenario').pipe(Flag.withDescription('One scenario key, e.g. I1-GUEST'), Flag.optional),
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
