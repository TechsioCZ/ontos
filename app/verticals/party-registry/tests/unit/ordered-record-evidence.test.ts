import { expect, it } from 'effect-rstest';
import { counterpartyIdentitiesRead } from '../../src/api/counterparty-identities.read.ts';
import { partyOfficialIdentifierHistoryRead } from '../../src/api/party-official-identifier-history.read.ts';
import { counterpartyRoleHistoryRead } from '../../src/api/counterparty-role-history.read.ts';
import { duplicateCandidateListRead } from '../../src/api/duplicate-candidate-list.read.ts';
import { partyMatchRead } from '../../src/api/party-match.read.ts';
import { searchLabelsRead } from '../../src/api/search-labels.read.ts';
import { partiesRead } from '../../src/search/parties.provider.ts';
import { counterpartiesRead } from '../../src/search/counterparties.provider.ts';
import { sourcePartySearchRead } from '../../src/api/source-party-search.read.ts';
import { customerProfileExportRead } from '../../src/api/customer-profile-export.read.ts';
import { sourceProfileExportRead } from '../../src/api/source-profile-export.read.ts';
import { sourceContactPointsRead } from '../../src/api/source-contact-points.read.ts';
import { sourceAdmissionSetRead } from '../../src/api/source-admission-set.read.ts';
import { legacyIcoInventoryRead } from '../../src/api/legacy-ico-inventory.read.ts';
import { organizationBusinessNameExportRead } from '../../src/api/organization-business-name-export.read.ts';
import { orderedCounterpartyRefIds, orderedRecordEvidence } from '../../src/api/ordered-record-evidence.ts';

it('captures query hashes for the governed reads', () => {
  for (const { descriptor } of [
    counterpartyIdentitiesRead,
    partyOfficialIdentifierHistoryRead,
    counterpartyRoleHistoryRead,
    duplicateCandidateListRead,
    partyMatchRead,
    searchLabelsRead,
    partiesRead,
    counterpartiesRead,
    sourcePartySearchRead,
    customerProfileExportRead,
    sourceProfileExportRead,
    sourceContactPointsRead,
    sourceAdmissionSetRead,
    legacyIcoInventoryRead,
    organizationBusinessNameExportRead,
  ]) {
    expect(descriptor.evidencePolicy).toEqual({
      captureMode: 'hash_only',
      policyKey: `${descriptor.readKey}.evidence.v2`,
    });
  }
});

const record = (id: string, email: string) => ({ counterpartyRef: { resourceId: id }, email });
const evidence = (rows: readonly ReturnType<typeof record>[]) =>
  orderedRecordEvidence('records.ordered-ids.v1', orderedCounterpartyRefIds(rows));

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
