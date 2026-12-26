import { readFileSync, readdirSync } from 'node:fs';

import { storefrontOpenApiDocument } from '@app/commerce-storefront-api-contracts/openapi';
import { describe, expect, it } from 'effect-rstest';

import { commerceStorefrontApiApi, commerceStorefrontApiApiContract } from '../../shared/api.ts';
import {
  evidenceJsonOf,
  ownerSurfaces,
  readDocument,
  resultsFromEvidence,
  scenarios,
  verdictOf,
} from '../support/cart-acceptance-gate.ts';

const published = readDocument(
  storefrontOpenApiDocument(commerceStorefrontApiApi, commerceStorefrontApiApiContract.apiPrefix),
);
const everySurface = new Set(Object.values(ownerSurfaces).map(({ id }) => id));
const SHA = 'c'.repeat(40);

type Over = Readonly<
  Record<string, boolean | string | readonly string[] | { issues: number[]; owner: string; reason: string }>
>;

const part = (verdict: string, over: Over = {}) => ({
  level: 'composed',
  observed: 'seen',
  realServices: ['D24', 'commerce.cart'],
  substitutes: [],
  verdict,
  ...over,
});

const stepOf = (step: string, verdict: string, over: Over = {}, partOver: Over = {}) => ({
  command: 'node cart-acceptance.mts',
  expected: 'as the issue says',
  observed: 'seen',
  parts: [part(verdict, partOver)],
  realServices: ['D24', 'commerce.cart'],
  step,
  substitutes: [],
  verdict,
  ...over,
});

const filesOf = (verdict: string, over: Over = {}, partOver: Over = {}, sha = SHA) =>
  scenarios.map(({ derivesFirstStepFrom, key, steps }) => ({
    command: 'node cart-acceptance.mts',
    scenario: key,
    sha,
    steps: (derivesFirstStepFrom === undefined ? steps : steps.slice(1)).map((step) =>
      stepOf(step, verdict, over, partOver),
    ),
  }));

const kinds = (files: readonly unknown[], head?: string) =>
  resultsFromEvidence(published, files, everySurface, head).map(({ result }) => result.kind);

describe('the acceptance gate reads the evidence of the composed harness', () => {
  it('counts a PASS on real services, and only then', () => {
    expect(kinds(filesOf('PASS'), SHA)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
    expect(verdictOf(resultsFromEvidence(published, filesOf('PASS'), everySurface, SHA))).toBe('ACCEPTED_LOCALLY');
  });

  it('never counts a step that ran on a substitute, and names the substitute', () => {
    const substituted = resultsFromEvidence(
      published,
      filesOf('SUBSTITUTED', { substitutes: ['Pricing scripted'] }, { substitutes: ['Pricing scripted'] }),
      everySurface,
      SHA,
    );
    expect(substituted.map(({ result }) => result.kind)).toEqual([
      'NOT_RUN',
      'NOT_RUN',
      'NOT_RUN',
      'NOT_RUN',
      'NOT_RUN',
    ]);
    expect(JSON.stringify(substituted[0]?.result)).toContain('Pricing scripted');
  });

  it('refuses a PASS that names a substitute or whose part did not pass', () => {
    expect(kinds(filesOf('PASS', { substitutes: ['Pricing scripted'] }), SHA)).not.toContain('PASS');
    const parted = filesOf('PASS').map((file) => ({
      ...file,
      steps: file.steps.map((step) => ({ ...step, parts: [part('SUBSTITUTED', { substitutes: ['x'] })] })),
    }));
    expect(kinds(parted, SHA)).not.toContain('PASS');
  });

  it('takes the verdict of a step from its decisive part: a supporting part with a scripted neighbour does not take a PASS away', () => {
    const supporting = filesOf('PASS').map((file) => ({
      ...file,
      steps: file.steps.map((step) => ({
        ...step,
        parts: [part('PASS'), part('SUBSTITUTED', { role: 'SUPPORTING', substitutes: ['Pricing scripted'] })],
      })),
    }));
    expect(kinds(supporting, SHA)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
    const failing = supporting.map((file) => ({
      ...file,
      steps: file.steps.map((step) => ({
        ...step,
        parts: [part('PASS'), part('FAIL', { role: 'SUPPORTING' })],
      })),
    }));
    expect(kinds(failing, SHA)).not.toContain('PASS');
    const substitutedDecisive = supporting.map((file) => ({
      ...file,
      steps: file.steps.map((step) => ({ ...step, parts: [part('PASS', { substitutes: ['plain http'] })] })),
    }));
    expect(kinds(substitutedDecisive, SHA)).not.toContain('PASS');
  });

  it('keeps a recorded blocker as BLOCKED_UPSTREAM with its owner and issues', () => {
    const blocked = resultsFromEvidence(
      published,
      filesOf(
        'BLOCKED_UPSTREAM',
        {},
        { blocker: { issues: [1974], owner: 'composed world', reason: 'no Cart' }, realServices: [] },
      ),
      everySurface,
      SHA,
    );
    const first = blocked[0]?.result;
    expect(first?.kind).toBe('BLOCKED_UPSTREAM');
    expect(JSON.stringify(first)).toContain('composed world');
    expect(verdictOf(blocked)).toBe('NOT_ACCEPTED');
  });

  it('fails a scenario with a failed step, and refuses evidence of another sha or one that does not decode', () => {
    expect(kinds(filesOf('FAIL'), SHA)).toEqual(['FAIL', 'FAIL', 'FAIL', 'FAIL', 'FAIL']);
    expect(kinds(filesOf('PASS'), 'd'.repeat(40))).not.toContain('PASS');
    expect(kinds([...filesOf('PASS'), { scenario: 'I1-GUEST' }], SHA)).not.toContain('PASS');
    expect(kinds(filesOf('PASS').slice(0, 4), SHA)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'NOT_RUN']);
  });

  it('reads the committed evidence of #1906 and does not accept E29 on it', () => {
    const directory = new URL('../../../../docs/evidence/1906/', import.meta.url);
    const files = readdirSync(directory)
      .filter((name) =>
        /^I[1-5]-(?<name>guest|retail-counterparty|recalculation|concurrency|independence)\.md$/u.test(name),
      )
      .map((name) => JSON.parse(evidenceJsonOf(readFileSync(new URL(name, directory), 'utf-8')) ?? 'null'));
    expect(files).toHaveLength(5);
    const results = resultsFromEvidence(published, files, everySurface);
    expect(results.map(({ result }) => result.kind)).not.toContain('PASS');
    expect(verdictOf(results)).toBe('NOT_ACCEPTED');
  });
});
