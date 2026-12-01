import type { OperationalScope } from '@app/core-runtime';
import { Schema } from 'effect';

import { PrivacyOwnerCoverageRequestSchema } from '@app/communications-contracts/privacy-owner-coverage';
import type { PrivacyOwnerCoverageRequest } from '@app/communications-contracts/privacy-owner-coverage';
import { privacyOwnerCoverageForScope } from '../../src/services/privacy-owner-coverage.service.ts';
import type { PrivacyOwnerCoverageOptions } from '../../src/services/privacy-owner-coverage.service.ts';
import { ownerScope } from '../unit/support/privacy-owner-fixtures.ts';
import type { World } from './history-world.ts';

/**
 * TEST-ONLY way to ask the owner coverage of a world on native PostgreSQL, as the runtime role and in its own Tenant
 * scope. The lookups and the Privacy scope are FICTIONAL.
 */

export const operationalScope = (tenantId: string, legalEntityId?: string): OperationalScope => {
  const scope: OperationalScope = {
    authContextRef: 'job:communications-privacy-coverage-tests:run:1',
    authMethod: 'system',
    correlationId: 'communications-privacy-coverage-tests',
    principalId: '00000000-0000-4000-8000-0000000000b1',
    tenantId,
  };
  return legalEntityId === undefined ? scope : { ...scope, legalEntityId };
};

export const subject = (resourceId: string) =>
  ({
    _tag: 'SUBJECT_REFERENCE',
    lookupRef: `lookup-${resourceId}`,
    moduleId: 'fixture.party',
    resourceId,
    resourceType: 'fixture.recipient',
  }) as const;

export type RawLookups = (typeof PrivacyOwnerCoverageRequestSchema.Encoded)['trustedLookups'];
export const decodeRequest = Schema.decodeUnknownSync(PrivacyOwnerCoverageRequestSchema);

const requestOf = (
  tenantId: string,
  lookups: RawLookups,
  right?: NonNullable<PrivacyOwnerCoverageRequest['right']>,
): PrivacyOwnerCoverageRequest => {
  const raw = {
    scope: ownerScope({ tenantId, trustedLookupRefs: lookups.map(({ lookupRef }) => lookupRef) }),
    trustedLookups: lookups,
  };
  return decodeRequest(right === undefined ? raw : { ...raw, right });
};

export const coverageOf = (
  world: World,
  lookups: RawLookups,
  options: PrivacyOwnerCoverageOptions,
  tenantId = world.tenantId,
  right?: NonNullable<PrivacyOwnerCoverageRequest['right']>,
  legalEntityId?: string,
) =>
  world.database.inTenant(world.tenantId, (transaction) =>
    privacyOwnerCoverageForScope(transaction, operationalScope(world.tenantId, legalEntityId), options).coverage(
      requestOf(tenantId, lookups, right),
    ),
  );
