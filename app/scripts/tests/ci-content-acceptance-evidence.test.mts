import { existsSync } from 'node:fs';

import { Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { contentAcceptanceEvidence } from '../ci/content-acceptance-evidence.mts';
import type { RunInput } from '../ci/core-media-evidence.mts';

const HANDOFF_PAGE = 'docs/architecture/CONTENT_HANDOFF.md';
const SUITE = 'scripts/integration/content-acceptance.test.mts';
const ALLOW_LIST_CASE = 'C4-07 ';
const NOT_VERIFIED = 'NOT VERIFIED';
/** How the case names of the suite begin, one per executed case of the matrix. */
const CASES = [
  'C4-01 ',
  'C4-02 ',
  'C4-03 ',
  'C4-03s ',
  'C4-04 ',
  'C4-05 and 1452-R4 ',
  'C4-06 ',
  ALLOW_LIST_CASE,
  'C4-08a ',
  'C4-08b ',
  'C4-08c ',
  'C4-09 ',
  '#2293 ',
  'C4-10 and C4-11 ',
  'Published clients: ',
  'Outage: ',
];

const run = (results: readonly (readonly [string, string])[]): RunInput => {
  const status = results.some(([, result]) => result === 'fail') ? 'fail' : 'pass';
  return {
    declared: [SUITE],
    name: 'composed',
    packageDirectory: '',
    report: Option.some({
      files: [
        {
          results: results.map(([name, result]) => ({ fullName: `acceptance > ${name}case`, status: result })),
          status,
          testPath: SUITE,
        },
      ],
      status,
    }),
    settings: {},
  };
};
const everyCase = (result = 'pass') => CASES.map((name) => [name, result] as const);
const COMMIT = 'a'.repeat(40);
const builtFrom = (...revisions: readonly (string | null)[]) => ({
  commit: COMMIT,
  compiledServers: revisions.map((sourceRevision) => ({ sourceRevision })),
});
const evidenceOf = (runs: readonly RunInput[]) => contentAcceptanceEvidence(runs, builtFrom(COMMIT, COMMIT));

it('passes only when every executed case of the matrix ran and passed', () => {
  const evidence = evidenceOf([run(everyCase())]);
  expect(evidence.status).toBe('PASS');
  // The cases this suite cannot execute stay listed, and never as passed.
  const unexecuted = evidence.cases.filter((entry) => 'reason' in entry);
  // The emulator proves no real provider, and public delivery is another owner's.
  expect(unexecuted.map(({ caseId }) => caseId)).toEqual(
    expect.arrayContaining(['C4-08 (c), against a real object store provider', 'C4-08 (d)']),
  );
  expect(evidence.cases).toContainEqual(expect.objectContaining({ caseId: 'C4-08 (b)', status: 'PASS' }));
  // Per-Storefront selection is executed, not listed as waiting for its owner.
  expect(evidence.cases).toContainEqual(
    expect.objectContaining({ caseId: 'C4-03 (Storefront targets)', status: 'PASS' }),
  );
  expect(unexecuted.map(({ caseId }) => caseId)).not.toContain('C4-03 (Storefront targets)');
  expect(unexecuted.every(({ status }) => status === 'BLOCKED_UPSTREAM' || status === 'NOT_RUN')).toBe(true);
});

it('never passes a case that is missing, skipped or failed', () => {
  const missing = everyCase().filter(([name]) => name !== ALLOW_LIST_CASE);
  const skipped = everyCase().map(([name, result]) => [name, name === ALLOW_LIST_CASE ? 'skip' : result] as const);
  for (const results of [missing, skipped]) {
    const evidence = evidenceOf([run(results)]);
    expect(evidence.status).toBe(NOT_VERIFIED);
    expect(evidence.cases).toContainEqual(expect.objectContaining({ caseId: 'C4-07', status: NOT_VERIFIED }));
  }
  expect(evidenceOf([run(everyCase('fail'))]).status).toBe('FAIL');
  expect(evidenceOf([]).status).toBe(NOT_VERIFIED);
});

it('never passes a run whose compiled servers were not built from the recorded commit', () => {
  const runs = [run(everyCase())];
  for (const builds of [builtFrom(COMMIT, 'b'.repeat(40)), builtFrom(null, COMMIT), builtFrom()]) {
    expect(contentAcceptanceEvidence(runs, builds).status).toBe(NOT_VERIFIED);
  }
});

it('lists C4-12 as the committed handoff page, a written record and never a run', () => {
  const handoff = evidenceOf([run(everyCase())]).cases.find(({ caseId }) => caseId === 'C4-12');
  expect(handoff).toMatchObject({ status: 'NOT_RUN' });
  expect(handoff).toHaveProperty('reason', expect.stringContaining(HANDOFF_PAGE));
  // The reference is to a page that exists in the application tree, not to a local note.
  expect(existsSync(new URL(`../../${HANDOFF_PAGE}`, import.meta.url))).toBe(true);
});
