import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, OwnerAuthorizationInput } from '@app/core-runtime';
import {
  RegisteredGatewayRouteScopeSchema,
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { nativeCustomerExportProfileProof } from '../../src/persistence/owner-authorization-overlay.ts';
import { customerProfileReadRead } from '../../src/api/customer-profile-read.read.ts';
import { CustomerProfileReadRequestSchema } from '../../shared/domain/customer-profile-read-request.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const companyId = '10000000-0000-4000-8000-000000000002';
const principalId = '10000000-0000-4000-8000-000000000003';
const operation = 'commerce.customer-context.api.customer-profile-read';
const nativeScope = (actorAppId = 'party-registry', entrypointKey = operation) => {
  const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:integration.symmy.route-read:run:10000000-0000-4000-8000-000000000004',
    authMethod: 'system',
    principalId,
    tenantId,
  });
  const route = Schema.decodeUnknownSync(RegisteredGatewayRouteScopeSchema)({
    legalEntityId: companyId,
    nativeReadReceiver: {
      bindingIncarnation: '10000000-0000-4000-8000-000000000008',
      enrollmentLegalEntityId: companyId,
      originalPrincipalId: '10000000-0000-4000-8000-000000000006',
      originalWorkloadBindingIncarnation: '10000000-0000-4000-8000-000000000007',
      originalWorkloadKey: 'integration.symmy-customer-export',
      workloadKey: 'commerce.customer-context.customer-export',
    },
    operations: [{ entrypointKey, schemaVersion: '1' }],
    principalId,
    routeId: '10000000-0000-4000-8000-000000000005',
    routeKey: 'adminCustomerExport',
    routeRevision: '1',
    sourceRouteId: '10000000-0000-4000-8000-000000000005',
    sourceRouteRevision: '1',
    tenantId,
  });
  const verified = trustVerifiedGatewayPrincipalContext(
    principal,
    'a'.repeat(64),
    undefined,
    { appId: actorAppId, buildMarker: 'synthetic-owner-proof', principalId: '10000000-0000-4000-8000-000000000009' },
    undefined,
    route,
  );
  const scope: OperationalScope = {
    ...verified,
    correlationId: 'synthetic-owner-proof',
    legalEntityId: companyId,
  };
  return preserveSystemPrincipalContextTrust(verified, scope);
};
const input = (scope: OwnerAuthorizationInput['scope'] = nativeScope()): OwnerAuthorizationInput => ({
  capabilityKey: 'commerce.customer-context.customer-profile.read',
  operation: 'read',
  operationAt: DateTime.makeUnsafe('2026-11-07T12:00:00.000Z'),
  operationKey: operation,
  owningModuleKey: 'commerce.customer-context',
  scope,
  targets: [],
});
it('admits only the sealed private Party callback, never the original integration page or a generic system caller', () => {
  expect(nativeCustomerExportProfileProof(input())).toBe(true);
  expect(nativeCustomerExportProfileProof(input(nativeScope('symmy-integration')))).toBe(false);
  expect(nativeCustomerExportProfileProof(input(nativeScope('commerce-customer-context')))).toBe(false);
  expect(
    nativeCustomerExportProfileProof(
      input(nativeScope('party-registry', 'commerce.customer-context.api.customer-profile-export-page')),
    ),
  ).toBe(false);
  expect(
    nativeCustomerExportProfileProof({
      ...input(),
      operationKey: 'commerce.customer-context.api.customer-profile-ico',
    }),
  ).toBe(false);
  const real = nativeScope();
  expect(nativeCustomerExportProfileProof(input({ ...real }))).toBe(false);
  const { legalEntityId: _legalEntityId, ...withoutCompany } = real;
  expect(nativeCustomerExportProfileProof(input(preserveSystemPrincipalContextTrust(real, withoutCompany)))).toBe(
    false,
  );
});
it('keeps ordinary portal owner facts and adds exact native profile/company proof facts without granting them authority', () => {
  const request = Schema.decodeUnknownSync(CustomerProfileReadRequestSchema)({
    authorizationSubject: {
      kind: 'RETAIL',
      partyRef: {
        moduleId: 'party.registry',
        resourceId: 'synthetic-party',
        resourceType: 'party.registry.party',
        tenantId,
      },
      sellingLegalEntityRef: {
        moduleId: 'core.identity',
        resourceId: companyId,
        resourceType: 'core.identity.legal-entity',
        tenantId,
      },
    },
    profileRef: {
      kind: 'RETAIL',
      moduleId: 'commerce.customer-context',
      resourceId: 'synthetic-profile',
      resourceType: 'commerce.customer-context.retail-customer-profile',
      tenantId,
    },
  });
  const facts = customerProfileReadRead.descriptor.accessOwnerFacts?.(request, input().scope) ?? {};
  expect(facts).toMatchObject({
    customerExportCompanyId: companyId,
    customerExportProfileId: 'synthetic-profile',
    customerExportSubjectId: 'synthetic-party',
    customerExportTenantId: tenantId,
    retailPermission: 'retail.profile.read',
    retailProfileId: 'synthetic-profile',
  });
  const human = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '10000000-0000-4000-8000-000000000010',
    authContextRef: 'synthetic-api-principal',
    authMethod: 'api_key',
    legalEntityId: companyId,
    principalId,
    tenantId,
  });
  expect(
    nativeCustomerExportProfileProof({
      ...input(),
      ownerFacts: facts,
      scope: { ...human, correlationId: 'synthetic-direct-detail' },
    }),
  ).toBe(false);
});
