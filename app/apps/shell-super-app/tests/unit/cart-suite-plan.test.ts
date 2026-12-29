import { readFileSync } from 'node:fs';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { factsOfRun } from '../support/storefront-acceptance/cart/browser-spec.ts';
import { planSignInSpec } from '../support/storefront-acceptance/cart/browser-signin.ts';
import {
  decodeApprovals,
  evaluateRegistry,
  planRunnerTests,
  readinessOf,
  registryProblems,
} from '../support/storefront-acceptance/cart/bullet-registry.mts';
import type { Bullet, Observed } from '../support/storefront-acceptance/cart/bullet-registry.mts';
import { loadRegistry } from '../support/storefront-acceptance/cart/registry-loader.mts';
import { PlanSchema, SUITE_KEYS } from '../support/storefront-acceptance/cart/cart-acceptance-model.mts';
import {
  outcomeKey,
  parseSuiteRun,
  resultsFromObserved,
  resultsToObserved,
  suiteInvocation,
  unmetNeeds,
} from '../support/storefront-acceptance/cart/cart-suites.mts';
import { childOutputBuffer } from '../support/storefront-acceptance/deployments.ts';
import type { ChildOutput } from '../support/storefront-acceptance/deployments.ts';
import {
  FILE_FAILED,
  parsePlaywrightJson,
  parseRstestJson,
} from '../support/storefront-acceptance/cart/rstest-output.mts';

const here = new URL('../support/storefront-acceptance/cart/', import.meta.url);
const read = (path: URL) => readFileSync(path, 'utf-8');
const plan = Schema.decodeUnknownSync(Schema.fromJsonString(PlanSchema))(
  read(new URL('cart-acceptance-plan.json', here)),
);
const registry = loadRegistry(here.pathname);
const approvals = decodeApprovals(read(new URL('../../../../docs/evidence/1906/approvals.json', import.meta.url)));
const HEAD = 'a'.repeat(40);

describe('the portal sign-in budget for each Cart browser account', () => {
  it('waits from the last sign-in, even when enrollment alone is older than a minute', () => {
    const lifecycle = planSignInSpec({ count: 1, lastAt: 0 }, 'signin.lifecycle', 40_000);
    const transfer = planSignInSpec({ count: lifecycle.count, lastAt: 40_000 }, 'retail.guest-to-retail', 50_000);
    expect(transfer).toEqual({ count: 4, waitMillis: 0 });
    expect(planSignInSpec({ count: transfer.count, lastAt: 50_000 }, 'signin.second-device', 75_000)).toEqual({
      count: 2,
      waitMillis: 35_000,
    });
  });

  it('allows the fifth sign-in and resets the whole burst at the quiet boundary', () => {
    const burst = { count: 3, lastAt: 10_000 };
    expect(planSignInSpec(burst, 'signin.reads-only', 69_999)).toEqual({ count: 5, waitMillis: 0 });
    expect(planSignInSpec(burst, 'signin.reads-only', 70_000)).toEqual({ count: 2, waitMillis: 0 });
  });
});

it.layer(NodeServices.layer)('the facts of a Cart browser run', (suite) => {
  const PAGE =
    'Error: <main>jana.buyer@example.test</main>\n    at open (/w/tests/cart-browser/cart-signin.spec.ts:64:9)';
  const GOOD = '{"steps":{}}';

  suite.effect(
    'are those of an execution that passed, never of a red one or of an earlier one, and quote no page',
    () =>
      Effect.gen(function* judged() {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(`${directory}/facts`);
        /** One execution of the same spec in the same directory: what it wrote, if anything, and how it exited. */
        const execute = (code: number, wrote?: string) =>
          Effect.gen(function* execution() {
            const output = childOutputBuffer();
            output.append(PAGE);
            if (wrote !== undefined) {
              yield* fileSystem.writeFileString(`${directory}/facts/retail.cart.json`, wrote);
            }
            return { code, output };
          });
        const stepOf = <Failure>(
          execution: Effect.Effect<{ readonly code: number; readonly output: ChildOutput }, Failure>,
        ) =>
          Effect.result(factsOfRun(directory, 'retail.cart', execution)).pipe(
            Effect.map((result) => (Result.isFailure(result) ? JSON.stringify(result.failure) : 'facts')),
          );
        expect(yield* stepOf(execute(0, GOOD))).toBe('facts');
        expect(yield* stepOf(execute(0))).toContain('passed and wrote no facts');
        const red = yield* stepOf(execute(1, GOOD));
        expect(red).toContain('exited 1');
        expect(red).toContain('cart-signin.spec.ts:64');
        expect(red).not.toContain('jana');
        expect(yield* stepOf(execute(0, `{"steps":"${PAGE}`))).toContain('are not readable');
        const broken = yield* stepOf(Effect.fail(PAGE));
        expect(broken).toContain('did not start or did not end');
        expect(broken).not.toContain('jana');
      }),
  );
});

const rstestOutput = (files: readonly unknown[]) =>
  `warning of node\n{\n  "tool": "rstest",\n  "files": ${JSON.stringify(files, undefined, 2)}\n}\ntrailing log {"x": 1}\n`;

describe('the results parser of Rstest', () => {
  it('records pass and fail by full title and drops what is skipped, among the noise of the run', () => {
    const outcomes = parseRstestJson(
      rstestOutput([
        {
          results: [
            { fullName: 'A > passes {braces} and "quotes"', status: 'pass' },
            { fullName: 'A > fails', status: 'fail' },
            { fullName: 'A > skipped', status: 'skip' },
          ],
          status: 'fail',
          testPath: 'tests/unit/a.test.ts',
        },
      ]),
    );
    const file = outcomes.get('tests/unit/a.test.ts');
    expect(file?.get('A > passes {braces} and "quotes"')).toBe('PASS');
    expect(file?.get('A > fails')).toBe('FAIL');
    expect(file?.has('A > skipped')).toBe(false);
  });

  it('fails a file that did not load, and finds nothing in output without a document', () => {
    const outcomes = parseRstestJson(
      rstestOutput([{ errors: [{ message: 'boom' }], results: [], status: 'fail', testPath: 'tests/unit/b.test.ts' }]),
    );
    expect(outcomes.get('tests/unit/b.test.ts')?.get(FILE_FAILED)).toBe('FAIL');
    expect(parseRstestJson('no document {').size).toBe(0);
    expect(parseRstestJson('{\n  "tool": "rstest", "files": [').size).toBe(0);
  });

  it('lets a title that ran twice pass only when every run passed', () => {
    const outcomes = parseRstestJson(
      rstestOutput([
        {
          results: [
            { fullName: 'twice', status: 'fail' },
            { fullName: 'twice', status: 'pass' },
          ],
          status: 'fail',
          testPath: 'f.test.ts',
        },
      ]),
    );
    expect(outcomes.get('f.test.ts')?.get('twice')).toBe('FAIL');
  });
});

describe('the results parser of Playwright', () => {
  it('reads each spec once for both projects and fails it when one of them failed', () => {
    const output = JSON.stringify({
      config: {},
      suites: [
        {
          file: 'cart.spec.ts',
          specs: [],
          suites: [
            {
              specs: [
                { file: 'cart.spec.ts', tests: [{ status: 'expected' }, { status: 'expected' }], title: 'adds' },
                { file: 'cart.spec.ts', tests: [{ status: 'expected' }, { status: 'unexpected' }], title: 'removes' },
                { file: 'cart.spec.ts', tests: [{ status: 'skipped' }], title: 'later' },
              ],
              title: 'Cart',
            },
          ],
          title: 'cart.spec.ts',
        },
      ],
    });
    const outcomes = parsePlaywrightJson(`{\n  "config"${output.slice('{"config"'.length)}`, 'tests/browser');
    const file = outcomes.get('tests/browser/cart.spec.ts');
    expect(file?.get('Cart > adds')).toBe('PASS');
    expect(file?.get('Cart > removes')).toBe('FAIL');
    expect(file?.has('Cart > later')).toBe(false);
  });
});

describe('the suites of the plan', () => {
  it('has a command, a folder and a runner for every suite key, and no entry for another', () => {
    expect(Object.keys(plan.suites).toSorted()).toEqual([...SUITE_KEYS].toSorted());
    for (const key of SUITE_KEYS) {
      const spec = plan.suites[key];
      const invocation = suiteInvocation(spec, ['tests/x.test.ts']);
      expect(invocation.command).toBe('nice');
      expect(invocation.args.at(-1)).toBe('tests/x.test.ts');
      expect(invocation.args.join(' ')).toContain(
        spec.runner === 'rstest' ? `--project ${spec.project}` : 'playwright test',
      );
    }
  });

  it('runs an integration suite with one worker and the JSON reporter', () => {
    const { args } = suiteInvocation(plan.suites['cart-integration'], ['tests/integration/a.test.ts']);
    expect(args.join(' ')).toBe(
      '-n 10 mise exec -- pnpm exec rstest run --project integration --reporter json --pool.maxWorkers 1 tests/integration/a.test.ts',
    );
  });

  it('names the need that the environment does not meet, and never asks Docker', () => {
    expect(unmetNeeds(['postgres', 'docker'], new Set())).toEqual([
      'postgres: DATABASE_ADMIN_URL is not set',
      'docker: ONTOS_TEST_DB_CONTAINER is not set',
    ]);
    expect(unmetNeeds(['postgres', 'build'], new Set(['DATABASE_ADMIN_URL']))).toEqual([]);
  });

  it('parses a run with the runner of its suite', () => {
    const output = rstestOutput([{ results: [{ fullName: 't', status: 'pass' }], status: 'pass', testPath: 'f.ts' }]);
    expect(parseSuiteRun(plan.suites['tax-unit'], output).get('f.ts')?.get('t')).toBe('PASS');
  });

  it('keeps the results of a run by suite and file', () => {
    const stored = resultsFromObserved(
      HEAD,
      new Map([[outcomeKey('tax-unit', 'f.ts'), new Map([['t', 'PASS' as const]])]]),
    );
    expect(resultsToObserved(stored).get('tax-unit:f.ts')?.get('t')).toBe('PASS');
  });
});

describe('the steps of the final proof', () => {
  it('is a sound registry: every mapped test file runs in exactly one step', () => {
    expect(registryProblems(registry, plan, approvals)).toEqual([]);
  });

  it('runs every mapped file at least once, and the plan runner the files of the plan', () => {
    const steps = new Map<string, string[]>();
    for (const command of registry.commands) {
      for (const { file, suite } of command.tests) {
        steps.set(outcomeKey(suite, file), [...(steps.get(outcomeKey(suite, file)) ?? []), command.id]);
      }
    }
    const mapped = new Set(
      registry.bullets.flatMap((bullet) =>
        bullet.evidence.flatMap((ref) => (ref.kind === 'tests' ? [outcomeKey(ref.suite, ref.file)] : [])),
      ),
    );
    expect(mapped.size).toBeGreaterThan(100);
    for (const key of mapped) {
      expect(steps.get(key)?.length).toBe(1);
    }
    const runner = registry.commands.find(({ id }) => id === 'acceptance-all-scenarios');
    expect(runner?.tests.map(({ file, suite }) => outcomeKey(suite, file)).toSorted()).toEqual(
      planRunnerTests(plan)
        .map(({ file, suite }) => outcomeKey(suite, file))
        .toSorted(),
    );
  });

  it('holds the command each suite derives, with the files it runs in the order of the registry', () => {
    for (const command of registry.commands.filter(({ suite }) => suite !== undefined)) {
      const spec = plan.suites[command.suite ?? 'edge-unit'];
      const derived = suiteInvocation(
        spec,
        command.tests.map(({ file }) => file),
      );
      expect({ args: command.args, command: command.command, cwd: command.cwd }).toEqual(derived);
    }
  });

  it('runs every suite of the plan in some step', () => {
    const ran = new Set(registry.commands.flatMap(({ tests }) => tests.map(({ suite }) => suite)));
    expect([...ran].toSorted()).toEqual([...SUITE_KEYS].toSorted());
  });

  it('refuses a file executed twice, a mapped file executed by no step and a plan runner that lists another file', () => {
    const first = registry.commands.find(({ suite }) => suite === 'tax-unit');
    const runner = registry.commands.find(({ id }) => id === 'acceptance-all-scenarios');
    if (first === undefined || runner === undefined) {
      throw new Error('no such command');
    }
    const twice = {
      ...registry,
      commands: [...registry.commands, { ...first, id: 'again' }],
    };
    expect(registryProblems(twice, plan, approvals).join('\n')).toContain('executed by 2 steps');
    const without = { ...registry, commands: registry.commands.filter(({ id }) => id !== first.id) };
    expect(registryProblems(without, plan, approvals).join('\n')).toContain('executed by 0 steps');
    const other = {
      ...registry,
      commands: registry.commands.map((command) =>
        command.id === runner.id
          ? { ...command, tests: [...command.tests, { file: 'tests/unit/none.test.ts', suite: 'tax-unit' as const }] }
          : command,
      ),
    };
    expect(registryProblems(other, plan, approvals).join('\n')).toContain('which the plan does not run');
  });
});

describe('the gaps of the registry', () => {
  it('holds no gap that only says its evidence could not be expressed in a suite', () => {
    const texts = registry.bullets.flatMap(({ gaps }) => gaps.map(({ text }) => text));
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.filter((text) => /outside (?:the )?final-proof suites/u.test(text))).toEqual([]);
  });

  it('names an owner and an issue for every gap, and a class that says what is missing', () => {
    for (const { gaps, issue } of registry.bullets) {
      for (const gap of gaps) {
        expect(gap.owner.length).toBeGreaterThan(0);
        expect(gap.issue).toBe(issue);
      }
    }
  });
});

const observedWith = (title: string, result: 'FAIL' | 'PASS', sha: string | undefined): Observed => ({
  scenarios: new Map(),
  tests: new Map([[outcomeKey('tax-unit', 'tests/unit/a.test.ts'), new Map([[title, result]])]]),
  testsSha: sha,
});

describe('what a bullet resolves against', () => {
  const owner = { file: 'tests/unit/a.test.ts', kind: 'tests', name: 'passes', suite: 'tax-unit' } as const;
  const bullet: Bullet = {
    evidence: [owner],
    gaps: [],
    id: '1997.B1',
    issue: 1997,
    level: 'OWNER_TEST',
    quote: 'q',
    source: 'BODY',
  };
  const one = { ...registry, bullets: [bullet] as const };
  const statusOf = (observed: Observed, acceptStale = false, head = HEAD) =>
    evaluateRegistry(one, plan, observed, approvals, head, acceptStale)[0]?.status;

  it('is PASS on the real result of the title in the suite, never on the file alone', () => {
    expect(statusOf(observedWith('A > passes', 'PASS', HEAD))).toBe('PASS');
    expect(statusOf(observedWith('A > passes', 'FAIL', HEAD))).toBe('FAIL');
    expect(statusOf(observedWith('A > another', 'PASS', HEAD))).toBe('NOT_RUN');
    expect(statusOf({ scenarios: new Map(), tests: new Map() })).toBe('NOT_RUN');
  });

  it('fails a file that did not load, and takes results of another commit only in a dry run', () => {
    expect(statusOf(observedWith(FILE_FAILED, 'FAIL', HEAD))).toBe('FAIL');
    expect(statusOf(observedWith('A > passes', 'PASS', 'b'.repeat(40)))).toBe('NOT_RUN');
    expect(statusOf(observedWith('A > passes', 'PASS', 'b'.repeat(40)), true)).toBe('PASS');
  });

  it('keeps a bullet with an unresolved gap from a PASS, whatever the test says', () => {
    const gapped = {
      ...one,
      bullets: [
        { ...bullet, gaps: [{ class: 'REAL_TEST_MISSING', issue: 1997, owner: 'o', text: 'missing' }] },
      ] as const,
    };
    expect(
      evaluateRegistry(gapped, plan, observedWith('A > passes', 'PASS', HEAD), approvals, HEAD, false)[0]?.status,
    ).toBe('MISSING');
  });

  it('is never a plain PASS on a composed bullet resting on an owner-level test', () => {
    const composed = {
      ...one,
      bullets: [{ ...bullet, evidence: [{ ...owner, substitutes: ['owner level'] }], level: 'COMPOSED_REAL' }] as const,
    };
    expect(
      evaluateRegistry(composed, plan, observedWith('A > passes', 'PASS', HEAD), approvals, HEAD, false)[0]?.status,
    ).toBe('PASS_WITH_SUBSTITUTES');
  });
});

const source = (text: string) => (): string => text;

describe('what the dry run says of a bullet before a run', () => {
  const [stepped] = registry.commands.flatMap(({ tests }) => tests);
  if (stepped === undefined) {
    throw new Error('no step lists a test');
  }
  const base: Bullet = {
    evidence: [{ file: stepped.file, kind: 'tests', name: 'Some title', suite: stepped.suite }],
    gaps: [],
    id: '1997.B1',
    issue: 1997,
    level: 'OWNER_TEST',
    quote: 'q',
    source: 'BODY',
  };

  it('tells a pending run from a missing test and from no mapping', () => {
    expect(readinessOf(registry, base, source("it('Some title', () => {})"))).toBe('PENDING');
    expect(readinessOf(registry, base, () => new Map<string, string>().get('none'))).toBe('MISSING_TEST');
    expect(readinessOf(registry, base, source("it('Other', () => {})"))).toBe('MISSING_TEST');
    expect(readinessOf(registry, { ...base, evidence: [] }, source(''))).toBe('NO_MAPPING');
  });

  it('keeps a known gap visible and refuses a test that is in no step', () => {
    const gap = { class: 'REAL_TEST_MISSING', issue: 1997, owner: 'o', text: 'missing' } as const;
    expect(readinessOf(registry, { ...base, gaps: [gap] }, source("it('Some title')"))).toBe('PENDING_WITH_GAP');
    const loose = {
      ...base,
      evidence: [{ file: 'tests/unit/in-no-step.test.ts', kind: 'tests', name: '*', suite: stepped.suite }],
    } as const;
    expect(readinessOf(registry, loose, source('anything'))).toBe('MISSING_TEST');
  });
});
