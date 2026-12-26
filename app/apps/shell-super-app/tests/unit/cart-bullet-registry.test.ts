import { readFileSync } from 'node:fs';

import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  decodeApprovals,
  decodeRegistry,
  decodeRegistryWithOverlays,
  evaluateRegistry,
  headlineOf,
  issueAccepted,
  issueStatusOf,
  registryProblems,
  stepsFromEvidenceMarkdown,
  tableMarkdown,
  testsFromSteps,
} from '../support/storefront-acceptance/cart/bullet-registry.mts';
import type {
  AcceptedByRule,
  Approvals,
  Bullet,
  EvidenceRef,
  Gap,
  Level,
  Observed,
  Registry,
} from '../support/storefront-acceptance/cart/bullet-registry.mts';
import { roleOf, stepVerdictOf } from '../support/storefront-acceptance/cart/cart-acceptance-level.mts';
import { loadRegistry } from '../support/storefront-acceptance/cart/registry-loader.mts';
import { PlanSchema } from '../support/storefront-acceptance/cart/cart-acceptance-model.mts';
import type { PartResult, PartSpec, StepResult } from '../support/storefront-acceptance/cart/cart-acceptance-model.mts';

const here = new URL('../support/storefront-acceptance/cart/', import.meta.url);
const read = (path: URL) => readFileSync(path, 'utf-8');
const committedPlan = Schema.decodeUnknownSync(Schema.fromJsonString(PlanSchema))(
  read(new URL('cart-acceptance-plan.json', here)),
);
const committedRegistry = loadRegistry(here.pathname);
const committedApprovals = decodeApprovals(
  read(new URL('../../../../docs/evidence/1906/approvals.json', import.meta.url)),
);

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

const result = (
  verdict: PartResult['verdict'],
  role: PartResult['role'],
  substitutes: readonly string[] = [],
): PartResult => ({
  level: `${role} ${verdict}`,
  observed: 'seen',
  realServices: ['D24'],
  role,
  substitutes,
  verdict,
});

const countOf = (issue: number) => committedRegistry.bullets.filter((bullet) => bullet.issue === issue).length;

describe('the level model of the acceptance harness', () => {
  it('lets the composed part decide and keeps a scripted neighbour as supporting evidence', () => {
    expect(stepVerdictOf([result('PASS', 'DECISIVE'), result('SUBSTITUTED', 'SUPPORTING', ['Pricing scripted'])])).toBe(
      'PASS',
    );
    expect(stepVerdictOf([result('SUBSTITUTED', 'DECISIVE', ['plain http']), result('PASS', 'SUPPORTING')])).toBe(
      'SUBSTITUTED',
    );
    expect(stepVerdictOf([result('BLOCKED_UPSTREAM', 'DECISIVE'), result('PASS', 'SUPPORTING')])).toBe(
      'BLOCKED_UPSTREAM',
    );
  });

  it('fails a step whose supporting part fails, and gives a step without a decisive part no verdict', () => {
    expect(stepVerdictOf([result('PASS', 'DECISIVE'), result('FAIL', 'SUPPORTING')])).toBe('FAIL');
    expect(stepVerdictOf([result('PASS', 'SUPPORTING')])).toBe('NOT_RUN');
  });

  it('takes the role from the plan: a scripted neighbour supports, a browser part decides', () => {
    const base = {
      kind: 'tests',
      level: 'x',
      real: ['a'],
      tests: [{ file: 'f', name: 'n', suite: 'edge-unit' }],
    } as const;
    const scripted: PartSpec = { ...base, substitutes: ['Pricing scripted'] };
    const clean: PartSpec = { ...base, substitutes: [] };
    const browserTest: PartSpec = { ...base, role: 'DECISIVE', substitutes: ['plain http'] };
    expect(roleOf(scripted)).toBe('SUPPORTING');
    expect(roleOf(clean)).toBe('DECISIVE');
    expect(roleOf(browserTest)).toBe('DECISIVE');
    expect(roleOf({ kind: 'scan', level: 'x', scan: 'reference-ui-kit' })).toBe('DECISIVE');
  });

  it('keeps no declared blocker the merged code closed', () => {
    const levels = committedPlan.scenarios.flatMap(({ steps }) =>
      steps.flatMap(({ parts }) => parts.map(({ level }) => level)),
    );
    for (const closed of [
      'Live Availability CART_PREPARATION',
      'Reviewed Buyer group',
      'Live Commerce Quantity Resolution',
      'Live owners for the changed context',
    ]) {
      expect(levels.some((level) => level.startsWith(closed))).toBe(false);
    }
    expect(JSON.stringify(committedPlan)).not.toContain('PostgreSQL 18');
  });
});

describe('the bullet registry', () => {
  it('holds all 45 issues, sound against the plan and the approvals', () => {
    expect(registryProblems(committedRegistry, committedPlan, committedApprovals)).toEqual([]);
    expect(committedRegistry.issues).toHaveLength(45);
    expect(new Set(committedRegistry.issues.map(({ issue }) => issue)).size).toBe(45);
    const ids = committedRegistry.bullets.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('counts the bullets of the five acceptance issues as the issues state them', () => {
    expect([1997, 1998, 2000, 2002, 2004].map(countOf)).toEqual([7, 7, 7, 6, 8]);
  });

  it('holds the bullets read from every issue of the tree, no placeholder and no long quote', () => {
    expect(committedRegistry.bullets.filter(({ source }) => source === 'AUDIT3')).toEqual([]);
    expect(
      committedRegistry.bullets.filter(
        ({ issue, quote }) => ![1997, 1998, 2000, 2002, 2004].includes(issue) && quote.length > 200,
      ),
    ).toEqual([]);
    expect(committedRegistry.bullets.filter(({ id }) => /\.A\d+$/u.test(id))).toEqual([]);
    expect(committedRegistry.bullets).toHaveLength(337);
    expect(Object.fromEntries(committedRegistry.issues.map(({ issue }) => [issue, countOf(issue)]))).toMatchObject({
      1925: 8,
      1957: 12,
      1975: 6,
      1996: 6,
      898: 6,
    });
  });

  it('requires the approvals H1 to H8 and posts none yet', () => {
    expect(committedApprovals.required.map(({ approval }) => approval)).toEqual([
      'H1',
      'H2',
      'H3',
      'H4',
      'H5',
      'H6',
      'H7',
      'H8',
    ]);
    expect(committedApprovals.posted).toEqual([]);
  });

  it('refuses a registry that mixes a level with evidence of another kind or names what the plan does not hold', () => {
    const [bullet] = committedRegistry.bullets;
    if (bullet === undefined) {
      throw new Error('no bullet');
    }
    const broken: Registry = {
      ...committedRegistry,
      bullets: [
        bullet,
        { ...bullet, id: 'x.1', level: 'OWNER_TEST' },
        { ...bullet, evidence: [{ id: 'i9.none', kind: 'journey' }], id: 'x.2' },
        { ...bullet, evidence: [{ approval: 'H99', kind: 'approval' }], id: 'x.3', level: 'APPROVAL_RECORDED' },
        { ...bullet, id: bullet.id },
      ],
    };
    const problems = registryProblems(broken, committedPlan, committedApprovals).join('\n');
    expect(problems).toContain('cannot answer level OWNER_TEST');
    expect(problems).toContain('journey i9.none is in no step of the plan');
    expect(problems).toContain('approval H99 is not required');
    expect(problems).toContain('listed twice');
  });
});

const plan = Schema.decodeUnknownSync(PlanSchema)({
  scenarios: [
    {
      file: 'I1-guest',
      issue: 1997,
      key: 'I1-GUEST',
      steps: [
        {
          expected: 'e',
          parts: [
            {
              kind: 'tests',
              level: 'owner',
              real: ['Cart'],
              substitutes: ['Pricing scripted'],
              tests: [{ file: 'f.ts', name: 'n', suite: 'cart-integration' }],
            },
            {
              blocker: { issues: [1], owner: 'o', probe: 'declared', reason: 'r' },
              journey: 'i1.one',
              kind: 'browser',
              level: 'browser',
              real: ['Chromium'],
              substitutes: [],
            },
          ],
          step: 'first step',
        },
      ],
    },
  ],
  suites: committedPlan.suites,
});
const approvals: Approvals = {
  posted: [],
  required: [{ approval: 'H1', issues: [1], question: 'q', who: 'w' }],
  schema: 1,
};
interface BulletDraft {
  readonly acceptedByRule?: AcceptedByRule;
  readonly evidence?: readonly EvidenceRef[];
  readonly gaps?: readonly Gap[];
  readonly level?: Level;
}
const bulletOf = (id: string, over: BulletDraft): Bullet => ({
  evidence: [],
  gaps: [],
  id,
  issue: 1997,
  level: 'BROWSER_REAL',
  quote: 'q',
  source: 'BODY',
  ...over,
});
const registryOf = (bullets: readonly [Bullet, ...Bullet[]]): Registry => ({
  bullets,
  commands: [],
  issues: [{ issue: 1997, title: 'I1' }],
  schema: 1,
});
const stepResult = (decisive: PartResult['verdict']): StepResult => ({
  command: 'c',
  expected: 'e',
  observed: 'o',
  parts: [
    { ...result('SUBSTITUTED', 'SUPPORTING', ['Pricing scripted']), level: 'owner' },
    { ...result(decisive, 'DECISIVE'), level: 'browser' },
  ],
  realServices: [],
  step: 'first step',
  substitutes: [],
  verdict: decisive,
});
const observedAt = (sha: string, decisive: PartResult['verdict']): Observed => ({
  scenarios: new Map([['I1-GUEST', { sha, steps: [stepResult(decisive)] }]]),
  tests: new Map([['f.ts', new Map([['the n of it', 'PASS' as const]])]]),
});
const statusOf = (
  bullet: Bullet,
  observed: Observed,
  head = HEAD,
  acceptStale = false,
  posted: Approvals = approvals,
) => evaluateRegistry(registryOf([bullet]), plan, observed, posted, head, acceptStale)[0]?.status;

describe('the evaluation of a bullet', () => {
  const step = { kind: 'step', scenario: 'I1-GUEST', step: 'first' } as const;

  it('is PASS on a composed or browser step that passed at this commit, whatever its supporting parts say', () => {
    expect(statusOf(bulletOf('1997.B1', { evidence: [step] }), observedAt(HEAD, 'PASS'))).toBe('PASS');
    expect(
      statusOf(bulletOf('1997.B1', { evidence: [{ id: 'i1.one', kind: 'journey' }] }), observedAt(HEAD, 'PASS')),
    ).toBe('PASS');
  });

  it('keeps the strictness: a substitute, a blocker, a failure and a missing mapping are never PASS', () => {
    expect(statusOf(bulletOf('1997.B1', { evidence: [step] }), observedAt(HEAD, 'SUBSTITUTED'))).toBe(
      'PASS_WITH_SUBSTITUTES',
    );
    expect(statusOf(bulletOf('1997.B1', { evidence: [step] }), observedAt(HEAD, 'BLOCKED_UPSTREAM'))).toBe('NOT_RUN');
    expect(statusOf(bulletOf('1997.B1', { evidence: [step] }), observedAt(HEAD, 'FAIL'))).toBe('FAIL');
    expect(statusOf(bulletOf('1997.B1', {}), observedAt(HEAD, 'PASS'))).toBe('MISSING');
    expect(
      statusOf(
        bulletOf('1997.B1', {
          evidence: [step],
          gaps: [{ class: 'REAL_TEST_MISSING', issue: 1997, owner: 'o', text: 'the matrix' }],
        }),
        observedAt(HEAD, 'PASS'),
      ),
    ).toBe('MISSING');
  });

  it('treats evidence of another commit as no evidence, and shows it only in a dry run', () => {
    expect(statusOf(bulletOf('1997.B1', { evidence: [step] }), observedAt(OTHER, 'PASS'))).toBe('NOT_RUN');
    expect(statusOf(bulletOf('1997.B1', { evidence: [step] }), observedAt(OTHER, 'PASS'), HEAD, true)).toBe('PASS');
  });

  it('judges an owner test by its title and a composed test with its substitutes listed', () => {
    const owner = { file: 'f.ts', kind: 'tests', name: 'the n', suite: 'cart-integration' } as const;
    expect(statusOf(bulletOf('1997.B1', { evidence: [owner], level: 'OWNER_TEST' }), observedAt(HEAD, 'PASS'))).toBe(
      'PASS',
    );
    expect(
      statusOf(
        bulletOf('1997.B1', { evidence: [{ ...owner, name: 'absent' }], level: 'OWNER_TEST' }),
        observedAt(HEAD, 'PASS'),
      ),
    ).toBe('NOT_RUN');
    expect(
      statusOf(
        bulletOf('1997.B1', { evidence: [{ ...owner, substitutes: ['x'] }], level: 'COMPOSED_REAL' }),
        observedAt(HEAD, 'PASS'),
      ),
    ).toBe('PASS_WITH_SUBSTITUTES');
    const failing: Observed = {
      ...observedAt(HEAD, 'PASS'),
      tests: new Map([['f.ts', new Map([['the n', 'FAIL' as const]])]]),
    };
    expect(statusOf(bulletOf('1997.B1', { evidence: [owner], level: 'OWNER_TEST' }), failing)).toBe('FAIL');
  });

  it('is PASS on an approval only with a posted comment', () => {
    const approval = bulletOf('1997.AP', {
      evidence: [{ approval: 'H1', kind: 'approval' }],
      level: 'APPROVAL_RECORDED',
    });
    expect(statusOf(approval, observedAt(HEAD, 'PASS'))).toBe('MISSING');
    const posted = {
      ...approvals,
      posted: [{ approval: 'H1', comment: 'https://github.com/TechsioCZ/ontos/issues/1972#issuecomment-1' }],
    };
    expect(statusOf(approval, observedAt(HEAD, 'PASS'), HEAD, false, posted)).toBe('PASS');
  });

  it('derives the first step of I5 from the other scenarios', () => {
    const derived = bulletOf('1997.B1', { evidence: [{ kind: 'derived', scenarios: ['I1-GUEST'] }] });
    expect(statusOf(derived, observedAt(HEAD, 'PASS'))).toBe('PASS');
    expect(statusOf(derived, observedAt(HEAD, 'BLOCKED_UPSTREAM'))).toBe('NOT_RUN');
  });
});

/** Nothing ran: a bullet is NOT_RUN or MISSING, except one whose only evidence is an approval the owner rule waives. */
const unrun = (status: string, rule: string | undefined) =>
  status === 'NOT_RUN' ||
  status === 'MISSING' ||
  (status === 'ACCEPTED_BY_RULE' && rule === 'APPROVAL_NOT_REQUIRED_BY_OWNER_RULE');

describe('the acceptance table', () => {
  it('has a row for each of the 45 issues and a status for every bullet', () => {
    const results = evaluateRegistry(
      committedRegistry,
      committedPlan,
      { scenarios: new Map(), tests: new Map() },
      committedApprovals,
      HEAD,
      false,
    );
    expect(results.every(({ bullet, status }) => unrun(status, bullet.acceptedByRule?.rule))).toBe(true);
    const table = tableMarkdown({
      acceptStale: false,
      head: HEAD,
      mode: 'final',
      registry: committedRegistry,
      results,
    });
    const rows = table.split('\n').filter((line) => /^\| #\d+ \|/u.test(line));
    expect(rows).toHaveLength(45);
    expect(table).toContain('Headline: 0 of 45 issues accepted: 0 of 337 bullets by passing tests');
    expect(table).toContain('## Accepted without a test (by owner rule)');
    expect(issueStatusOf(results, 1997)).toBe('NOT_RUN');
  });

  it('counts an issue accepted only when each of its bullets is PASS', () => {
    const registry = registryOf([
      bulletOf('1997.B1', { evidence: [{ kind: 'step', scenario: 'I1-GUEST', step: 'first' }] }),
      bulletOf('1997.B2', {}),
    ]);
    const results = evaluateRegistry(registry, plan, observedAt(HEAD, 'PASS'), approvals, HEAD, false);
    expect(results.map(({ status }) => status)).toEqual(['PASS', 'MISSING']);
    expect(tableMarkdown({ acceptStale: false, head: HEAD, mode: 'final', registry, results })).toContain(
      'Headline: 0 of 1 issues accepted',
    );
  });
});

describe('the evidence of the harness as the dry run reads it', () => {
  it('reads the steps of an evidence file and the tests its observations state', () => {
    const evidence = {
      command: 'c',
      scenario: 'I1-GUEST',
      sha: HEAD,
      steps: [
        {
          ...stepResult('PASS'),
          parts: [{ ...result('PASS', 'DECISIVE'), observed: '3 passed in f.ts: the n | FAILED in g.ts: one; two' }],
        },
      ],
    };
    const markdown = `# x\n\n\`\`\`json acceptance-evidence\n${JSON.stringify(evidence)}\n\`\`\`\n`;
    const parsed = stepsFromEvidenceMarkdown(markdown);
    expect(Option.isSome(parsed)).toBe(true);
    const steps = Option.isSome(parsed) ? parsed.value.steps : [];
    const tests = testsFromSteps(steps);
    expect(tests.get('f.ts')?.get('the n')).toBe('PASS');
    expect(tests.get('g.ts')?.get('two')).toBe('FAIL');
    expect(Option.isNone(stepsFromEvidenceMarkdown('no block'))).toBe(true);
  });
});

const ruleOf = (over: Partial<AcceptedByRule> = {}): AcceptedByRule => ({
  reason: 'no test can show it',
  rule: 'NO_TEST_POSSIBLE',
  ...over,
});
const owned = { file: 'f.ts', kind: 'tests', name: 'the n', suite: 'cart-integration' } as const;

describe('the owner rule of acceptance', () => {
  const step = { kind: 'step', scenario: 'I1-GUEST', step: 'first' } as const;

  it('accepts a bullet with no mapped test only when it declares the rule, never silently', () => {
    expect(statusOf(bulletOf('1997.B1', {}), observedAt(HEAD, 'PASS'))).toBe('MISSING');
    expect(statusOf(bulletOf('1997.B1', { acceptedByRule: ruleOf() }), observedAt(HEAD, 'PASS'))).toBe(
      'ACCEPTED_BY_RULE',
    );
  });

  it('accepts the part a gap leaves open by the rule, and keeps the gap a blocker without it', () => {
    const gaps = [{ class: 'REAL_TEST_MISSING', issue: 1997, owner: 'o', text: 'the matrix' } as const];
    expect(statusOf(bulletOf('1997.B1', { evidence: [step], gaps }), observedAt(HEAD, 'PASS'))).toBe('MISSING');
    expect(
      statusOf(bulletOf('1997.B1', { acceptedByRule: ruleOf(), evidence: [step], gaps }), observedAt(HEAD, 'PASS')),
    ).toBe('ACCEPTED_BY_RULE');
  });

  it('never lets the rule cover a FAIL, a test that did not run, or evidence of another commit', () => {
    const declared = { acceptedByRule: ruleOf() };
    expect(statusOf(bulletOf('1997.B1', { ...declared, evidence: [step] }), observedAt(HEAD, 'FAIL'))).toBe('FAIL');
    expect(
      statusOf(
        bulletOf('1997.B1', { ...declared, evidence: [{ ...owned, name: 'absent' }], level: 'OWNER_TEST' }),
        observedAt(HEAD, 'PASS'),
      ),
    ).toBe('NOT_RUN');
    expect(statusOf(bulletOf('1997.B1', { ...declared, evidence: [step] }), observedAt(OTHER, 'PASS'))).toBe('NOT_RUN');
  });

  it('leaves a bullet whose test passed a PASS, rule or not', () => {
    expect(
      statusOf(bulletOf('1997.B1', { acceptedByRule: ruleOf(), evidence: [step] }), observedAt(HEAD, 'PASS')),
    ).toBe('PASS');
  });

  it('turns an approval that is not posted into ACCEPTED_BY_RULE only when the bullet declares it', () => {
    const base = { evidence: [{ approval: 'H1', kind: 'approval' }], level: 'APPROVAL_RECORDED' } as const;
    expect(statusOf(bulletOf('1997.AP', base), observedAt(HEAD, 'PASS'))).toBe('MISSING');
    expect(
      statusOf(
        bulletOf('1997.AP', { ...base, acceptedByRule: ruleOf({ rule: 'APPROVAL_NOT_REQUIRED_BY_OWNER_RULE' }) }),
        observedAt(HEAD, 'PASS'),
      ),
    ).toBe('ACCEPTED_BY_RULE');
  });

  it('accepts an issue iff each bullet is PASS, PASS_WITH_SUBSTITUTES or ACCEPTED_BY_RULE, and says so in the table', () => {
    const registry = registryOf([
      bulletOf('1997.B1', { evidence: [step] }),
      bulletOf('1997.B2', { acceptedByRule: ruleOf({ owner: 'D24', rule: 'OUT_OF_SCOPE_OWNER' }), evidence: [] }),
      bulletOf('1997.B3', { evidence: [{ ...owned, substitutes: ['x'] }], level: 'OWNER_TEST' }),
    ]);
    const results = evaluateRegistry(registry, plan, observedAt(HEAD, 'PASS'), approvals, HEAD, false);
    expect(results.map(({ status }) => status)).toEqual(['PASS', 'ACCEPTED_BY_RULE', 'PASS_WITH_SUBSTITUTES']);
    expect(issueAccepted(results, 1997)).toBe(true);
    expect(headlineOf(registry, results)).toBe(
      '1 of 1 issues accepted: 2 of 3 bullets by passing tests (1 of them with listed substitutes), 1 by owner rule without a test',
    );
    const table = tableMarkdown({ acceptStale: false, head: HEAD, mode: 'final', registry, results });
    expect(table).toContain('| 1997.B2 | #1997 | OUT_OF_SCOPE_OWNER | no test can show it | D24 |  |');
    const failed = evaluateRegistry(registry, plan, observedAt(HEAD, 'FAIL'), approvals, HEAD, false);
    expect(issueAccepted(failed, 1997)).toBe(false);
    expect(tableMarkdown({ acceptStale: false, head: HEAD, mode: 'recompute', registry, results: failed })).toContain(
      '| FAIL: STEP_FAILED | 1 |',
    );
  });

  it('validates the declaration: a reason, and an owner for OUT_OF_SCOPE_OWNER', () => {
    const [bullet] = committedRegistry.bullets;
    if (bullet === undefined) {
      throw new Error('no bullet');
    }
    const withRule = (acceptedByRule: Readonly<Record<string, string>>): string =>
      JSON.stringify({ ...committedRegistry, bullets: [{ ...bullet, acceptedByRule }] });
    expect(() => decodeRegistry(withRule({ reason: '', rule: 'NO_TEST_POSSIBLE' }))).toThrow();
    expect(() => decodeRegistry(withRule({ reason: 'r', rule: 'WHATEVER' }))).toThrow();
    expect(() => decodeRegistry(withRule({ reason: 'r' }))).toThrow();
    const ownerless = decodeRegistry(withRule({ reason: 'r', rule: 'OUT_OF_SCOPE_OWNER' }));
    expect(registryProblems(ownerless, committedPlan, committedApprovals).join('\n')).toContain(
      'OUT_OF_SCOPE_OWNER names no owner',
    );
    const unapproved = decodeRegistry(withRule({ reason: 'r', rule: 'APPROVAL_NOT_REQUIRED_BY_OWNER_RULE' }));
    expect(registryProblems(unapproved, committedPlan, committedApprovals).join('\n')).toContain('names no approval');
  });
});

type OverlayOf = Readonly<Record<string, Readonly<Partial<Bullet>>>>;
const overlay = (name: string, value: OverlayOf) => ({ name, text: JSON.stringify(value) });

describe('the overlays of the bullet registry', () => {
  const base = read(new URL('bullet-registry.json', here));
  const [first, second] = committedRegistry.bullets;
  if (first === undefined || second === undefined) {
    throw new Error('no bullets');
  }
  const rule = { acceptedByRule: { reason: 'r', rule: 'NO_TEST_POSSIBLE' } } as const;

  it('replaces the named fields of a bullet and leaves the others as they are', () => {
    const merged = decodeRegistryWithOverlays(base, [
      overlay('a.json', { [first.id]: { ...rule, evidence: [], gaps: [] } }),
    ]);
    const changed = merged.bullets.find(({ id }) => id === first.id);
    expect(changed?.acceptedByRule?.rule).toBe('NO_TEST_POSSIBLE');
    expect(changed?.evidence).toEqual([]);
    expect(changed?.quote).toBe(first.quote);
    expect(merged.bullets.find(({ id }) => id === second.id)).toEqual(second);
    expect(merged.bullets).toHaveLength(committedRegistry.bullets.length);
  });

  it('applies the files in the order of their names, whatever order they are given in', () => {
    const one = overlay('a.json', { [first.id]: { quote: 'from a' } });
    const two = overlay('b.json', { [second.id]: { quote: 'from b' } });
    const forward = decodeRegistryWithOverlays(base, [one, two]);
    expect(decodeRegistryWithOverlays(base, [two, one])).toEqual(forward);
    expect(forward.bullets.find(({ id }) => id === second.id)?.quote).toBe('from b');
  });

  it('refuses an unknown bullet, two overlays of one bullet, a changed id and a field the schema refuses', () => {
    expect(() => decodeRegistryWithOverlays(base, [overlay('a.json', { '0.none': { quote: 'x' } })])).toThrow(
      'bullet 0.none is not in the registry',
    );
    expect(() =>
      decodeRegistryWithOverlays(base, [
        overlay('a.json', { [first.id]: { quote: 'x' } }),
        overlay('b.json', { [first.id]: { quote: 'y' } }),
      ]),
    ).toThrow(`bullet ${first.id} is already overlaid by a.json`);
    expect(() => decodeRegistryWithOverlays(base, [overlay('a.json', { [first.id]: { id: second.id } })])).toThrow(
      'may not change its id',
    );
    expect(() =>
      decodeRegistryWithOverlays(base, [
        overlay('a.json', { [first.id]: { acceptedByRule: { reason: '', rule: 'NO_TEST_POSSIBLE' } } }),
      ]),
    ).toThrow();
    expect(() => decodeRegistryWithOverlays(base, [{ name: 'a.json', text: '[]' }])).toThrow(
      'a.json: not valid JSON of an object keyed by bullet id',
    );
    expect(() => decodeRegistryWithOverlays(base, [{ name: 'a.json', text: '{' }])).toThrow(
      'a.json: not valid JSON of an object keyed by bullet id',
    );
  });
});
