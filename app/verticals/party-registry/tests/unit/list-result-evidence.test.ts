import { expect, it } from 'effect-rstest';

import { customerListRead } from '../../src/api/customer-list.read.ts';
import { contactPointListEvidence, customerListEvidence } from '../../src/api/list-result-evidence.ts';
import { partyContactPointsRead } from '../../src/api/party-contact-points.read.ts';

it('opts both governed lists into Core query hashing and result fingerprints', () => {
  for (const { descriptor } of [customerListRead, partyContactPointsRead]) {
    expect(descriptor.evidencePolicy).toEqual({
      captureMode: 'hash_only',
      policyKey: `${descriptor.readKey}.evidence.v2`,
    });
  }
});

it('fingerprints only the returned IDs in display order, never customer or contact fields', () => {
  const customers = [
    { counterpartyId: 'b', displayName: 'First', partyId: 'one' },
    { counterpartyId: 'a', displayName: 'Second', partyId: 'two' },
  ];
  const contacts = [
    { contactPointRef: { resourceId: 'b' }, value: 'first@example.test' },
    { contactPointRef: { resourceId: 'a' }, value: '+420123456789' },
  ];
  // SHA-256 of the UTF-8 JSON sequence ["b","a"].
  const resultFingerprintHash = '02d8bc3008a9bb0dcc4b86d7fd3428ced792355c733c19756bec5a56dc61b2c5';
  expect(customerListEvidence(customers)).toEqual({
    resultCount: 2,
    resultFingerprintHash,
    resultFingerprintSchema: 'party.registry.customer-list.ordered-counterparty-ids.v1',
  });
  expect(contactPointListEvidence(contacts)).toEqual({
    resultCount: 2,
    resultFingerprintHash,
    resultFingerprintSchema: 'party.registry.party-contact-points.ordered-contact-point-ids.v1',
  });
  expect(customerListEvidence(customers.toReversed()).resultFingerprintHash).not.toBe(resultFingerprintHash);
});

it('records zero visible rows with the digest of an empty ID sequence', () => {
  for (const evidence of [customerListEvidence([]), contactPointListEvidence([])]) {
    expect(evidence.resultCount).toBe(0);
    expect(evidence.resultFingerprintHash).toBe('4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
  }
});
