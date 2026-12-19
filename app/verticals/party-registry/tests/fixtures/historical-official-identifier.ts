import { Struct } from 'effect';

import { partyOfficialIdentifiers } from '../../src/db/schema.ts';

// Compare every assertion field shared by the original-input upgrade and the current schema.
// The pinned migration chains predate later observations such as VIES.
export const historicalIdentifierColumns = Struct.pick(partyOfficialIdentifiers, [
  'officialIdentifierId',
  'tenantId',
  'partyId',
  'identifierTypeKey',
  'namespace',
  'jurisdiction',
  'normalizedValue',
  'originalInputDigits',
  'validFrom',
  'validTo',
  'recordedAt',
  'state',
  'isCurrent',
  'provenanceSource',
  'provenanceMethod',
  'externalEvidence',
  'acceptedByActionInvocationId',
  'acceptedByPrincipalId',
  'policyVersion',
  'supersedesOfficialIdentifierId',
  'retractsOfficialIdentifierId',
]);
