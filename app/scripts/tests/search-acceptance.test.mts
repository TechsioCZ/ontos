import { describe, expect, it } from 'effect-rstest';

import {
  aggregateSearchStatuses,
  searchAcceptanceGaps,
  searchAcceptanceSuites,
  searchIntegrationPrerequisite,
  searchSuiteCommand,
  searchSuiteExitOutcome,
  selectSearchSuiteFiles,
  summarizeSearchAcceptance,
} from '../search-acceptance.mts';
import type { SearchSuite, SearchSuiteOutcome } from '../search-acceptance.mts';

const coreDirectory = 'packages/core-runtime';
const commerceDirectory = 'verticals/commerce-search';
const corePackage = '@app/core-runtime';
const commercePackage = '@app/commerce-search';
const lexicalTest = 'tests/unit/search-lexical.test.ts';
const unitSuite: SearchSuite = {
  directory: coreDirectory,
  id: 'core-search-unit',
  packageName: corePackage,
  project: 'unit',
  requiredFiles: [],
};
const unitPass = { outcome: searchSuiteExitOutcome(0), project: 'unit' } as const;
const integrationNotRun = {
  outcome: { reason: 'Not requested', status: 'NOT RUN' },
  project: 'integration',
} as const;

describe('focused Search acceptance runner', () => {
  it('does not turn empty or partly unexecuted evidence into PASS', () => {
    expect(aggregateSearchStatuses([])).toBe('NOT RUN');
    expect(aggregateSearchStatuses(['PASS', 'NOT RUN'])).toBe('NOT RUN');
    expect(aggregateSearchStatuses(['PASS', 'BLOCKED'])).toBe('BLOCKED');
    expect(aggregateSearchStatuses(['BLOCKED', 'FAIL', 'NOT RUN'])).toBe('FAIL');
    expect(aggregateSearchStatuses(['PASS', 'PASS'])).toBe('PASS');
  });

  it('derives executed outcomes from the child exit code', () => {
    expect(searchSuiteExitOutcome(0)).toEqual({ exitCode: 0, status: 'PASS' });
    expect(searchSuiteExitOutcome(1)).toMatchObject({ exitCode: 1, status: 'FAIL' });
    expect(searchSuiteExitOutcome(137)).toMatchObject({ exitCode: 137, status: 'FAIL' });
  });

  it('selects only actual focused Core test files, deterministically and without duplicates', () => {
    expect(
      selectSearchSuiteFiles(unitSuite, [
        'search-retrieval.test.ts',
        'access-runtime.test.ts',
        'search-lexical.test.ts',
        'search-retrieval.test.ts',
        'search-support.ts',
      ]),
    ).toEqual([lexicalTest, 'tests/unit/search-retrieval.test.ts']);
    expect(selectSearchSuiteFiles(unitSuite, [])).toEqual([]);
  });

  it('includes new Commerce Search tests without running other packages or support files', () => {
    const commerce: SearchSuite = {
      ...unitSuite,
      directory: commerceDirectory,
      id: 'commerce-search-unit',
      packageName: commercePackage,
    };
    expect(
      selectSearchSuiteFiles(commerce, [
        'foundation-contracts.test.ts',
        'facets.test.ts',
        'configuration-lifecycle.test.ts',
        'projection-lifecycle.test.ts',
        'configuration-policy.test.ts',
        'fixtures.ts',
      ]),
    ).toEqual([
      'tests/unit/configuration-lifecycle.test.ts',
      'tests/unit/configuration-policy.test.ts',
      'tests/unit/facets.test.ts',
      'tests/unit/foundation-contracts.test.ts',
      'tests/unit/projection-lifecycle.test.ts',
    ]);
  });

  it('uses focused non-watch Rstest commands with one worker for each package/project', () => {
    expect(searchSuiteCommand(unitSuite, [lexicalTest])).toEqual([
      'pnpm',
      '--filter',
      corePackage,
      'exec',
      'rstest',
      'run',
      '--project',
      'unit',
      lexicalTest,
      '--pool.maxWorkers',
      '1',
    ]);
    const keys = searchAcceptanceSuites.map((suite) => `${suite.packageName}/${suite.project}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const suite of searchAcceptanceSuites) {
      expect(suite.packageName === corePackage || suite.packageName === commercePackage).toBe(true);
      expect(searchSuiteCommand(suite, ['fixture.test.ts'])).toContain(suite.project);
    }
  });

  it('requires closed configuration in provisioned CI before opting into integration', () => {
    expect(searchIntegrationPrerequisite({ appEnvPath: '/dev/null', ci: true })).toBeUndefined();
    expect(searchIntegrationPrerequisite({ appEnvPath: '/dev/null', ci: false })).toContain('provisioned CI');
    expect(searchIntegrationPrerequisite({ appEnvPath: '.env', ci: true })).toContain('APP_ENV_PATH=/dev/null');
  });

  it('reports passing foundation units without pretending to have run integration or business acceptance', () => {
    expect(summarizeSearchAcceptance([unitPass, integrationNotRun], { dryRun: false, integration: false })).toEqual({
      acceptance: 'BLOCKED',
      exitCode: 0,
      foundation: 'PASS',
      integration: 'NOT RUN',
    });
    expect(searchAcceptanceGaps.map(({ id }) => id)).toEqual(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'J9']);
    expect(searchAcceptanceGaps.find(({ id }) => id === 'H5')?.prerequisite).toContain(
      'No performance measurement is executed here',
    );
  });

  it('fails delivery of mandatory units and explicitly requested integrations without hiding other statuses', () => {
    const blocked: SearchSuiteOutcome = { reason: 'Missing test file', status: 'BLOCKED' };
    for (const outcome of [searchSuiteExitOutcome(2), blocked]) {
      expect(
        summarizeSearchAcceptance([{ outcome, project: 'unit' }], { dryRun: false, integration: false }).exitCode,
      ).toBe(1);
    }
    expect(
      summarizeSearchAcceptance([unitPass, integrationNotRun], { dryRun: false, integration: true }).exitCode,
    ).toBe(1);
  });

  it('keeps dry-run selections unexecuted and does not manufacture evidence', () => {
    const summary = summarizeSearchAcceptance(
      [{ outcome: { reason: 'Dry run', status: 'NOT RUN' }, project: 'unit' }, integrationNotRun],
      { dryRun: true, integration: false },
    );
    expect(summary).toEqual({ acceptance: 'BLOCKED', exitCode: 0, foundation: 'NOT RUN', integration: 'NOT RUN' });
    expect(summarizeSearchAcceptance([], { dryRun: false, integration: false }).foundation).toBe('NOT RUN');
    expect(summarizeSearchAcceptance([], { dryRun: false, integration: false }).exitCode).toBe(1);
  });
});
