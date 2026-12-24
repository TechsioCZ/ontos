import {
  ASSORTMENT_REQUEST_IDENTITY,
  ASSORTMENT_WORKER_IDENTITY,
  SHARED_RUNTIME_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  STRUCTURED_SEARCH_STAFF_ROUTINES,
} from '@app/core-runtime/db/database-identity-manifest';
import { expect, it } from 'effect-rstest';

import {
  PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR,
  PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
  PARTY_REGISTRY_REQUEST_IDENTITY,
  PARTY_REGISTRY_WORKER_IDENTITY,
} from '@app/party-registry-identity-contracts';
import {
  PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR as pureDescriptor,
  PARTY_REGISTRY_REQUEST_IDENTITY as pureRequestIdentity,
  PARTY_REGISTRY_WORKER_IDENTITY as pureWorkerIdentity,
} from '@app/party-registry-identity-contracts/data';
import {
  PARTY_REGISTRY_REQUEST_DATABASE_GRANTS,
  PARTY_REGISTRY_WORKER_DATABASE_GRANTS,
} from '../../src/db/database-grants.ts';

it('publishes the complete Party identity contract without changing its roles or authority', () => {
  expect(PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR).toEqual({
    moduleKey: 'party.registry',
    policyPrefix: 'party_registry',
    request: {
      cloudflareHyperdrive: {
        binding: 'PARTY_REGISTRY_HYPERDRIVE',
        idVariable: 'ULTRAMODERN_CLOUDFLARE_PARTY_REGISTRY_HYPERDRIVE_ID',
      },
      gatewayScopeAudiences: ['party-registry'],
      handlesBearerAssertions: true,
      id: 'party_registry_request',
      ownerModuleKey: 'party.registry',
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
      ownerModuleKey: 'party.registry',
      registersGatewayScopeGrants: false,
      role: 'party_registry_worker',
      runsActions: false,
      scopeAuthority: 'session_setting',
      urlKey: 'PARTY_REGISTRY_WORKER_DATABASE_URL',
    },
  });
  expect(PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT.owners).toEqual([PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR]);
  expect(PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT.dedicatedModuleKeys).toEqual(['party.registry']);
  // Every enrollment carries the platform identities, the Assortment logins among them (demo: Assortment builds
  // its staff search units as its own worker), before the owner's own.
  expect(PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT.identities).toEqual([
    SHARED_RUNTIME_IDENTITY,
    SHELL_GATEWAY_ISSUER_IDENTITY,
    ASSORTMENT_REQUEST_IDENTITY,
    ASSORTMENT_WORKER_IDENTITY,
    PARTY_REGISTRY_REQUEST_IDENTITY,
    PARTY_REGISTRY_WORKER_IDENTITY,
  ]);
});

it('freezes the public owner descriptor and every nested identity fact', () => {
  for (const value of [
    PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR,
    PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR.schemas,
    PARTY_REGISTRY_REQUEST_IDENTITY,
    PARTY_REGISTRY_REQUEST_IDENTITY.cloudflareHyperdrive,
    PARTY_REGISTRY_REQUEST_IDENTITY.gatewayScopeAudiences,
    PARTY_REGISTRY_WORKER_IDENTITY,
    PARTY_REGISTRY_WORKER_IDENTITY.gatewayScopeAudiences,
  ]) {
    expect(Object.isFrozen(value)).toBe(true);
  }
});

it('re-exports the same pure identity facts while retaining validated runtime enrollment', () => {
  expect(PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR).toBe(pureDescriptor);
  expect(PARTY_REGISTRY_REQUEST_IDENTITY).toBe(pureRequestIdentity);
  expect(PARTY_REGISTRY_WORKER_IDENTITY).toBe(pureWorkerIdentity);
  expect(PARTY_REGISTRY_REQUEST_IDENTITY).toBe(pureDescriptor.request);
  expect(PARTY_REGISTRY_WORKER_IDENTITY).toBe(pureDescriptor.worker);
});

it('grants request-scope trust routines, and both logins only the staff search writer routines besides', () => {
  expect(PARTY_REGISTRY_REQUEST_DATABASE_GRANTS.routines).toEqual([
    'trust.lock_source_execution_fence(uuid,uuid)',
    'trust.read_source_execution_fence(uuid,uuid)',
    'trust.registered_workload_delivery_is_active(uuid,text,text,text,uuid)',
    'trust.establish_gateway_scope(text)',
    'trust.current_tenant_id()',
    'trust.current_legal_entity_id()',
    'trust.auth_binding_issuing_legal_entity(uuid,uuid)',
    'trust.lock_access_scope_fence(uuid,uuid)',
    'contacts.sweep_expired_gateway_assertion_redemptions(double precision,integer)',
    'party.issue_ico_correlation_witness(uuid)',
    'party.observe_ico_correlation_coverage(uuid[],jsonb)',
    'party.decision_source_record_id_v1(jsonb)',
    'party.receipt_source_record_id_v1(jsonb)',
    // Party Actions write their OntOS Search staff entries in their own transactions; the worker builds the unit.
    ...STRUCTURED_SEARCH_STAFF_ROUTINES,
  ]);
  expect(PARTY_REGISTRY_WORKER_DATABASE_GRANTS.routines).toEqual([...STRUCTURED_SEARCH_STAFF_ROUTINES]);
});
