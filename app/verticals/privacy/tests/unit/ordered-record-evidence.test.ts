import { expect, it } from 'effect-rstest';
import { dsrCasesRead } from '../../src/api/dsr-cases.read.ts';
import { privacySubjectsRead } from '../../src/api/privacy-subjects.read.ts';
import { ownConsentsRead } from '../../src/api/own-consents.read.ts';
import { currentConsentRead } from '../../src/api/current-consent.read.ts';
import { preVerificationBindingsRead } from '../../src/api/pre-verification-bindings.read.ts';
import { responsibilityAssignmentsRead } from '../../src/api/responsibility-assignments.read.ts';
import { orderedCaseRefIds, orderedRecordEvidence } from '../../src/api/ordered-record-evidence.ts';

it('captures query hashes for the governed reads', () => {
  for (const { descriptor } of [
    dsrCasesRead,
    privacySubjectsRead,
    ownConsentsRead,
    currentConsentRead,
    preVerificationBindingsRead,
    responsibilityAssignmentsRead,
  ]) {
    expect(descriptor.evidencePolicy).toEqual({
      captureMode: 'hash_only',
      policyKey: `${descriptor.readKey}.evidence.v2`,
    });
  }
});

const record = (id: string, email: string) => ({ caseRef: id, email });
const evidence = (rows: readonly ReturnType<typeof record>[]) =>
  orderedRecordEvidence('records.ordered-ids.v1', orderedCaseRefIds(rows));

it('binds evidence to the returned order, not personal fields', () => {
  const rows = [record('b', 'first@example.test'), record('a', 'second@example.test')];
  const original = evidence(rows);
  expect(original.resultCount).toBe(2);
  expect(evidence(rows.toReversed()).resultFingerprintHash).not.toBe(original.resultFingerprintHash);
  expect(evidence([record('b', 'changed@example.test'), record('a', '')])).toEqual(original);
});

it('fingerprints an empty result without dropping the schema', () => {
  expect(evidence([])).toEqual({
    resultCount: 0,
    resultFingerprintHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
    resultFingerprintSchema: 'records.ordered-ids.v1',
  });
});
