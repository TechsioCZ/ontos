import { expect, it } from 'effect-rstest';
import { orderedIdEvidence, sourceProfileIds } from '../../src/api/list-result-evidence.ts';
import { customerProfileSourcePageRead } from '../../src/api/customer-profile-source-page.read.ts';

const schema = 'commerce.customer-context.customer-profile-source-page.ordered-ids.v1';
it('enables Core query hashing for source pages', () => {
  const { descriptor } = customerProfileSourcePageRead;
  expect(descriptor.evidencePolicy).toEqual({
    captureMode: 'hash_only',
    policyKey: `${descriptor.readKey}.evidence.v2`,
  });
});

it('counts profiles and returned addresses, ignoring personal fields', () => {
  const item = {
    note: 'private',
    profile: { profileRef: { resourceId: 'b' } },
    sourceAddresses: [{ phone: '123', recipientName: 'First', savedAddressRef: { resourceId: 'a' } }],
  };
  const changed = {
    ...item,
    note: 'changed',
    sourceAddresses: [{ phone: '456', recipientName: 'Second', savedAddressRef: { resourceId: 'a' } }],
  };
  for (const row of [item, changed]) {
    expect(orderedIdEvidence(schema, sourceProfileIds(row))).toEqual({
      resultCount: 2,
      resultFingerprintHash: '02d8bc3008a9bb0dcc4b86d7fd3428ced792355c733c19756bec5a56dc61b2c5',
      resultFingerprintSchema: schema,
    });
  }
});

it('preserves returned order and hashes an empty JSON array for zero rows', () => {
  expect(orderedIdEvidence(schema, ['a', 'b']).resultFingerprintHash).toBe(
    '0473ef2dc0d324ab659d3580c1134e9d812035905c4781fdd6d529b0c6860e13',
  );
  expect(orderedIdEvidence(schema, [])).toEqual({
    resultCount: 0,
    resultFingerprintHash: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
    resultFingerprintSchema: schema,
  });
});
