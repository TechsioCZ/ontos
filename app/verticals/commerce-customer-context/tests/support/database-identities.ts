import { ActionAuthorizationPreflightDatabaseLive, makeDatabaseIdentityEnrollmentLive } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import type { DatabaseOwnerIdentityDescriptor } from '@app/core-runtime/db/database-identity-manifest';
import { Layer } from 'effect';

/**
 * Test-owned enrollment. Native database suites retain the provisioned catalog's exact values;
 * The fixture does not discover an owner or import its private implementation.
 */
const FIXTURE_MODULE_KEY = 'party.registry';
export const FIXTURE_DESCRIPTOR = {
  moduleKey: FIXTURE_MODULE_KEY,
  policyPrefix: 'party_registry',
  request: {
    cloudflareHyperdrive: {
      binding: 'PARTY_REGISTRY_HYPERDRIVE',
      idVariable: 'ULTRAMODERN_CLOUDFLARE_PARTY_REGISTRY_HYPERDRIVE_ID',
    },
    gatewayScopeAudiences: ['party-registry'],
    handlesBearerAssertions: true,
    id: 'party_registry_request',
    ownerModuleKey: FIXTURE_MODULE_KEY,
    registersGatewayScopeGrants: false,
    role: 'party_registry_runtime',
    runsActions: true,
    scopeAuthority: 'gateway_grant',
    urlKey: 'PARTY_REGISTRY_DATABASE_URL',
  },
  schemas: ['party', 'contacts'],
  worker: {
    cloudflareHyperdrive: null,
    gatewayScopeAudiences: [],
    handlesBearerAssertions: false,
    id: 'party_registry_worker',
    ownerModuleKey: FIXTURE_MODULE_KEY,
    registersGatewayScopeGrants: false,
    role: 'party_registry_worker',
    runsActions: false,
    scopeAuthority: 'session_setting',
    urlKey: 'PARTY_REGISTRY_WORKER_DATABASE_URL',
  },
} as const satisfies DatabaseOwnerIdentityDescriptor;

export const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([FIXTURE_DESCRIPTOR]);
export const DATABASE_IDENTITIES = FIXTURE_DATABASE_IDENTITY_ENROLLMENT.identities;
/** The Party request login native suites target; the fixture's own copy of the Party descriptor. */
export const PARTY_REGISTRY_REQUEST_IDENTITY = FIXTURE_DESCRIPTOR.request;

/** Core's preflight database over the fixture's enrolled database identities, as each owner composition supplies them. */
export const fixturePreflightDatabaseLive = ActionAuthorizationPreflightDatabaseLive.pipe(
  Layer.provide(makeDatabaseIdentityEnrollmentLive(FIXTURE_DATABASE_IDENTITY_ENROLLMENT)),
);
