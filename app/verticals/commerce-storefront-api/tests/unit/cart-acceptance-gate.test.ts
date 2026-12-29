import { storefrontOpenApiDocument } from '@app/commerce-storefront-api-contracts/openapi';
import { describe, expect, it } from 'effect-rstest';

import { commerceStorefrontApiApi, commerceStorefrontApiApiContract } from '../../shared/api.ts';
import {
  missingOperations,
  ownerSurfaces,
  readDocument,
  requiredOperations,
  resultOf,
  resultsOf,
  scenarios,
  verdictOf,
} from '../support/cart-acceptance-gate.ts';
import type { RunRecord, ScenarioResult } from '../support/cart-acceptance-gate.ts';

const published = readDocument(
  storefrontOpenApiDocument(commerceStorefrontApiApi, commerceStorefrontApiApiContract.apiPrefix),
);

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const everySurface = new Set(Object.values(ownerSurfaces).map(({ id }) => id));

const scenario = (issue: number) => {
  const found = scenarios.find((candidate) => candidate.issue === issue);
  if (found === undefined) {
    throw new Error(`No scenario for #${issue}`);
  }
  return found;
};

type Override = Partial<
  Record<'holds' | 'realServices' | 'scenario' | 'sha' | 'substitutes', boolean | string | readonly string[]>
>;

const run = (scenarioKey: string, step: string, over: Override = {}) => ({
  command: 'pnpm test:e29 (a real local run)',
  holds: true,
  observed: 'as expected',
  realServices: ['D24', 'commerce.cart'],
  scenario: scenarioKey,
  sha: SHA,
  step,
  substitutes: [],
  ...over,
});

/** Runs for every step of one scenario, the derived first step of I5 left out as the gate wants it. */
const runsOf = (issue: number, over: Override = {}) => {
  const { derivesFirstStepFrom, key, steps } = scenario(issue);
  return (derivesFirstStepFrom === undefined ? steps : steps.slice(1)).map((step) => run(key, step, over));
};
const allRuns = (over: Override = {}) => scenarios.flatMap(({ issue }) => runsOf(issue, over));
const record = (runs: readonly object[], head = SHA): RunRecord => ({ head, runs });

/** A document that publishes every D24 route the gate asks for, so a scenario is judged on owners and evidence. */
const withAllOperations = readDocument({
  paths: {
    '/storefront/v1/carts/current': { get: {} },
    '/storefront/v1/carts/current/lines': { post: {} },
    '/storefront/v1/carts/current/lines/{lineId}': { delete: {}, patch: {} },
    '/storefront/v1/carts/current/price-confirmation': { post: {} },
  },
});

const kinds = (results: readonly ScenarioResult[]) => results.map(({ result }) => result.kind);

describe('the E29 acceptance gate against the published Storefront API', () => {
  it('blocks every mandatory scenario today, naming each owed route and owner surface and who owes it', () => {
    for (const { issue } of scenarios) {
      const result = resultOf(published, scenario(issue));
      expect(result.kind, `#${issue}`).toBe('BLOCKED_UPSTREAM');
      if (result.kind === 'BLOCKED_UPSTREAM') {
        for (const { impact, owed } of result.missing) {
          expect(impact).not.toBe('');
          expect(owed.length).toBeGreaterThan(0);
          for (const { issues, owner } of owed) {
            expect(issues.length).toBeGreaterThan(0);
            expect(owner).not.toBe('');
          }
        }
      }
    }
  });

  it('finds the five D24 routes published, so only the owners behind them still block a scenario (#1974)', () => {
    // With every owner surface declared available, nothing is owed: no scenario misses a D24 route.
    for (const { issue } of scenarios) {
      expect(missingOperations(published, scenario(issue), everySurface), `#${issue}`).toStrictEqual([]);
    }
    // And with none, each scenario is still blocked, naming owners and never D24.
    const owners = scenarios.flatMap(({ issue }) =>
      missingOperations(published, scenario(issue)).flatMap(({ owed }) => owed.map(({ owner }) => owner)),
    );
    expect(owners.length).toBeGreaterThan(0);
    expect(owners.filter((owner) => owner.includes('D24'))).toStrictEqual([]);
  });

  it('does not accept E29 while anything is blocked', () => {
    expect(verdictOf(resultsOf(published))).toBe('NOT_ACCEPTED');
  });

  it('blames the Cart owner, not D24, for a customer operation the Cart owner does not offer', () => {
    const result = resultOf(withAllOperations, scenario(1997), record(allRuns()));
    expect(result.kind).toBe('BLOCKED_UPSTREAM');
    if (result.kind === 'BLOCKED_UPSTREAM') {
      const owners = result.missing.flatMap(({ owed }) => owed.map(({ owner }) => owner)).join(' | ');
      expect(owners).toContain('commerce.cart');
      expect(owners).not.toContain('D24');
    }
  });

  it('names D24 only for a route it does not publish, and each owner for its own surface', () => {
    const noRemove = readDocument({
      paths: { ...withAllOperations.paths, '/storefront/v1/carts/current/lines/{lineId}': { patch: {} } },
    });
    const missing = missingOperations(noRemove, scenario(1997), everySurface);
    expect(missing.map(({ operation }) => operation)).toEqual(['d24-cart-remove']);
    expect(missing.flatMap(({ owed }) => owed.map(({ owner }) => owner.split(' ')[0]))).toEqual(['D24']);
  });

  it('counts only an anchored path and method: a price confirmation is not a first add, a Cart delete not a line remove', () => {
    const lookalikes = readDocument({
      paths: {
        '/storefront/v1/carts/{cartId}': { delete: {}, get: {} },
        '/storefront/v1/carts/current/price-confirmation': { post: {} },
      },
    });
    const missing = missingOperations(lookalikes, scenario(1997), everySurface).map(({ operation }) => operation);
    expect(missing).toContain('d24-cart-add-first');
    expect(missing).toContain('d24-cart-remove');
    expect(missing).toContain('d24-cart-change');
    expect(missing).not.toContain('d24-cart-read');
  });
});

describe('what a scenario needs besides a published route and an owner', () => {
  it('is NOT_RUN, never PASS, where routes and owners exist and nothing was recorded', () => {
    expect(kinds(resultsOf(withAllOperations, undefined, everySurface))).toEqual(
      Array.from({ length: 5 }, () => 'NOT_RUN'),
    );
  });

  it('is NOT_RUN while a step has no recorded run, and names the step', () => {
    const guest = scenario(1997);
    const result = resultOf(withAllOperations, guest, record(runsOf(1997).slice(0, 1)), everySurface);
    expect(result.kind).toBe('NOT_RUN');
    expect(JSON.stringify(result)).toContain(guest.steps[1] ?? 'missing');
  });

  it('fails on a recorded step that did not hold, and does not let the others cover it', () => {
    const runs = runsOf(1997).map((one, position) => (position === 1 ? { ...one, holds: false } : one));
    expect(resultOf(withAllOperations, scenario(1997), record(runs), everySurface).kind).toBe('FAIL');
  });

  it('passes every scenario, I5 included, only on held, recorded runs of every step at one HEAD', () => {
    const results = resultsOf(withAllOperations, record(allRuns()), everySurface, SHA);
    expect(kinds(results)).toEqual(Array.from({ length: 5 }, () => 'PASS'));
    expect(verdictOf(results)).toBe('ACCEPTED_LOCALLY');
  });

  it('keeps a blocked scenario blocked whatever evidence is offered for it', () => {
    expect(resultOf(published, scenario(1997), record(runsOf(1997))).kind).toBe('BLOCKED_UPSTREAM');
  });
});

const judged = (runs: readonly object[], head = SHA, currentHead?: string) =>
  resultOf(withAllOperations, scenario(1997), record(runs, head), everySurface, currentHead);

describe('what makes recorded runs countable', () => {
  it('refuses a run that is not decodable evidence, as a bare holds:true object', () => {
    const result = judged(runsOf(1997).map(({ step }) => ({ holds: true, step })));
    expect(result.kind).toBe('NOT_RUN');
    expect(JSON.stringify(result)).toContain('do not decode');
  });

  it('refuses any substitute', () => {
    const runs = runsOf(1997).map((one, position) =>
      position === 0 ? { ...one, substitutes: ['mock Pricing'] } : one,
    );
    const result = judged(runs);
    expect(result.kind).toBe('NOT_RUN');
    expect(JSON.stringify(result)).toContain('substitute');
  });

  it('refuses runs with no named real service', () => {
    expect(judged(runsOf(1997, { realServices: [] })).kind).toBe('NOT_RUN');
  });

  it('refuses a run at another sha than the recorded HEAD, a short sha, or a HEAD that is not the one checked out', () => {
    const mixed = runsOf(1997).map((one, position) => (position === 0 ? { ...one, sha: OTHER_SHA } : one));
    expect(judged(mixed).kind).toBe('NOT_RUN');
    expect(judged(runsOf(1997, { sha: 'abc1234' })).kind).toBe('NOT_RUN');
    expect(judged(runsOf(1997), 'abc1234').kind).toBe('NOT_RUN');
    expect(judged(runsOf(1997), SHA, OTHER_SHA).kind).toBe('NOT_RUN');
  });

  it('does not let a step of one scenario count for the same words in another', () => {
    const asOther = runsOf(1997).map((one) => ({ ...one, scenario: 'I2-RETAIL-COUNTERPARTY' }));
    expect(judged(asOther).kind).toBe('NOT_RUN');
  });

  it('does not take I5’s first step from a statement: I1-I4 have to pass', () => {
    const independence = scenario(2004);
    const statedOnly = [...runsOf(2004), run('I5-INDEPENDENCE', independence.steps[0] ?? 'x')];
    const results = resultsOf(withAllOperations, record(statedOnly), everySurface);
    expect(results.find(({ key }) => key === 'I5-INDEPENDENCE')?.result.kind).toBe('NOT_RUN');
  });
});

const pass = (key: ScenarioResult['key']): ScenarioResult => ({ key, result: { kind: 'PASS', steps: 1 } });

describe('the verdict of the whole branch', () => {
  const allPassed = scenarios.map(({ key }) => pass(key));

  it('does not accept E29 when one scenario has only a substitute', () => {
    const results = allPassed.map((one) =>
      one.key === 'I1-GUEST' ? { key: one.key, result: { kind: 'NOT_RUN' as const, reason: 'substitute' } } : one,
    );
    expect(verdictOf(results)).toBe('NOT_ACCEPTED');
  });

  it('does not accept five PASS results that are not five distinct scenarios', () => {
    expect(verdictOf(Array.from({ length: 5 }, () => pass('I1-GUEST')))).toBe('NOT_ACCEPTED');
    expect(verdictOf(allPassed.slice(1))).toBe('NOT_ACCEPTED');
  });

  it('accepts E29 locally when every distinct mandatory scenario passed, and says nothing of production', () => {
    expect(verdictOf(allPassed)).toBe('ACCEPTED_LOCALLY');
  });

  it('asks every one of the five issues of #1915 and no other, each operation with an owner surface', () => {
    expect(scenarios.map(({ issue }) => issue)).toEqual([1997, 1998, 2000, 2002, 2004]);
    expect(requiredOperations.every(({ ownerSurfaces: owners }) => owners.length > 0)).toBe(true);
  });
});
