import { DateTime, Effect, Option, Schema } from 'effect';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';
import {
  CustomerProfileExportAvailableSchema,
  CustomerProfileExportRequestSchema,
} from '../../shared/apis/customer-profile-export.ts';
import {
  customerExportUnavailable,
  exportCustomerProfile,
  nativeProfileExportPermission,
  projectCustomerExportFields,
  resolveExportParty,
} from '../../src/services/customer-profile-export.service.ts';
import {
  NativeOrganizationProfileExportProjectionVersion,
  ProfileExportContentScopes,
  SourceProcessingEligibilityResponseSchema,
} from '@app/privacy-contracts/source-processing-eligibility';
import type {
  CustomerExportDetailReader,
  CustomerExportPorts,
  NativeCustomerExportUse,
} from '../../src/services/customer-profile-export.service.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const companyId = '10000000-0000-4000-8000-000000000002';
const partyRef = {
  moduleId: 'party.registry',
  resourceType: 'party.registry.party',
  tenantId,
  resourceId: 'synthetic-shop-party',
};
const input = Schema.decodeUnknownSync(CustomerProfileExportRequestSchema)({
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceType: 'commerce.customer-context.retail-customer-profile',
    kind: 'RETAIL',
    resourceId: 'synthetic-shop-profile',
    tenantId,
  },
  authorizationSubject: {
    kind: 'RETAIL',
    partyRef,
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceType: 'core.identity.legal-entity',
      tenantId,
      resourceId: companyId,
    },
  },
});
const identity = {
  counterpartyId: 'synthetic-shop-counterparty',
  partyId: partyRef.resourceId,
  partyType: 'PERSON',
  revision: 1,
} as const;
const nativeUse = {
  identity,
  legalEntityId: companyId,
  originalIntegrationPrincipalId: '10000000-0000-4000-8000-000000000004',
  tenantId,
};
const available = Schema.decodeUnknownSync(CustomerProfileExportAvailableSchema)({
  outcome: 'AVAILABLE',
  partyRef,
  partyType: 'PERSON',
  revision: 1,
  firstName: 'Synthetic',
  contacts: [{ type: 'EMAIL', value: 'shop@example.test' }],
});
const ports = (calls: string[]): CustomerExportPorts => ({
  profileCurrent: () =>
    Effect.sync(() => {
      calls.push('profile');
      return true;
    }),
  identity: () =>
    Effect.sync(() => {
      calls.push('current-company-customer-role');
      return Option.some(identity);
    }),
  permitted: () =>
    Effect.sync(() => {
      calls.push('native-privacy-exact-party');
      return { fields: ['PERSON_NAME', 'EMAIL', 'PHONE'] as const };
    }),
  details: () =>
    Effect.sync(() => {
      calls.push('names-contacts');
      return Option.some(available);
    }),
});
it.effect('requires an ACTIVE customer role in the native Party query, not only an unexpired period', () =>
  Effect.scoped(
    Effect.gen(function* activeRoleQuery() {
      const queries: string[] = [];
      const database = yield* makeTestDatabase((text) =>
        Effect.sync(() => {
          queries.push(text);
          return [];
        }),
      );
      const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authContextRef: 'job:party.registry.customer-export:run:1',
        authMethod: 'system',
        principalId: '10000000-0000-4000-8000-000000000003',
        tenantId,
      });
      const result = yield* resolveExportParty(
        database,
        {
          ...principal,
          correlationId: 'customer-export-active-role',
          legalEntityId: LegalEntityIdSchema.make(companyId),
        },
        input,
      );
      expect(Option.isNone(result)).toBe(true);
      expect(queries).toHaveLength(1);
      const [query] = queries;
      expect(query).toContain('"state" = \'ACTIVE\'');
      expect(query).toContain('"role_type" = \'CUSTOMER\'');
    }),
  ),
);

it.effect('exports local shop identity only after exact native owner, company CUSTOMER and Privacy proofs', () =>
  Effect.gen(function* orderedProofs() {
    const calls: string[] = [];
    const result = yield* exportCustomerProfile(input, ports(calls));
    expect(result).toEqual(available);
    expect(calls).toEqual(['profile', 'current-company-customer-role', 'native-privacy-exact-party', 'names-contacts']);
    expect(input).not.toHaveProperty('source');
    expect(input).not.toHaveProperty('consent');
    expect(result).not.toHaveProperty('addresses');
    expect(result).not.toHaveProperty('identifiers');
  }),
);
it.effect(
  'ineligible profile, expired/foreign company role, unresolved/archived Party or Privacy denial never reads names/contacts',
  () =>
    Effect.gen(function* ineligible() {
      for (const reason of ['profile', 'role', 'privacy']) {
        const calls: string[] = [];
        const baseline = ports(calls);
        const current: CustomerExportPorts = {
          ...baseline,
          profileCurrent: reason === 'profile' ? () => Effect.succeed(false) : baseline.profileCurrent,
          identity: reason === 'role' ? () => Effect.succeed(Option.none()) : baseline.identity,
          permitted: reason === 'privacy' ? () => Effect.succeed(false) : baseline.permitted,
        };
        expect(yield* exportCustomerProfile(input, current)).toEqual({ outcome: 'NOT_AVAILABLE' });
        expect(calls).not.toContain('names-contacts');
      }
    }),
);
it.effect('a fresh read observes revocation, with no retained positive permit', () =>
  Effect.gen(function* revocation() {
    const calls: string[] = [];
    let allowed = true;
    const current: CustomerExportPorts = {
      ...ports(calls),
      permitted: () => Effect.sync(() => (allowed ? { fields: ['PERSON_NAME'] as const } : false)),
    };
    expect((yield* exportCustomerProfile(input, current)).outcome).toBe('AVAILABLE');
    allowed = false;
    calls.length = 0;
    expect(yield* exportCustomerProfile(input, current)).toEqual({ outcome: 'NOT_AVAILABLE' });
    expect(calls).not.toContain('names-contacts');
  }),
);
it.effect('a finite owner permission cannot release fields at or after its expiry', () =>
  Effect.gen(function* expiredPermission() {
    yield* TestClock.setTime(0);
    const calls: string[] = [];
    const validUntil = DateTime.formatIso(yield* DateTime.now);
    const current: CustomerExportPorts = {
      ...ports(calls),
      permitted: () => Effect.succeed({ fields: ['PERSON_NAME'], validUntil }),
    };
    expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(exportCustomerProfile(input, current)))).toBe(true);
    expect(calls).not.toContain('names-contacts');
  }),
);
it.effect('contact-only authority expiring during the detail read cannot release the response', () =>
  Effect.gen(function* expiresDuringContacts() {
    yield* TestClock.setTime(0);
    const current: CustomerExportPorts = {
      ...ports([]),
      permitted: () => Effect.succeed({ fields: ['EMAIL'], validUntil: '1970-01-01T00:00:01.000Z' }),
      details: () =>
        Effect.gen(function* readContacts() {
          yield* TestClock.setTime(1000);
          return Option.some(available);
        }),
    };
    expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(exportCustomerProfile(input, current)))).toBe(true);
  }),
);
it.effect('owner and indeterminate Privacy failures stay unavailable rather than absence', () =>
  Effect.gen(function* unavailable() {
    const current = { ...ports([]), permitted: () => Effect.fail(customerExportUnavailable()) };
    expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(exportCustomerProfile(input, current)))).toBe(true);
  }),
);
it('rejects organization/person name substitution in the published response', () => {
  expect(Schema.is(CustomerProfileExportAvailableSchema)({ ...available, partyType: 'ORGANIZATION' })).toBe(false);
  expect(Schema.is(CustomerProfileExportAvailableSchema)({ ...available, businessName: 'Organization' })).toBe(false);
});
it.effect('name-only authority performs no contact read; EMAIL and PHONE are independently selected before I/O', () =>
  Effect.gen(function* exactFieldQueries() {
    const calls: string[] = [];
    const reader: CustomerExportDetailReader = {
      personName: () =>
        Effect.sync(() => {
          calls.push('person-name');
          return { firstName: 'Synthetic' };
        }),
      organizationName: () =>
        Effect.sync(() => {
          calls.push('organization-name');
          return { businessName: 'Synthetic organization' };
        }),
      contacts: (types) =>
        Effect.sync(() => {
          calls.push(`contacts:${types.join(',')}`);
          return [];
        }),
    };
    expect(yield* projectCustomerExportFields(identity, ['PERSON_NAME'], reader)).toEqual({
      firstName: 'Synthetic',
      contacts: [],
    });
    expect(calls).toEqual(['person-name']);
    for (const field of ['EMAIL', 'PHONE'] as const) {
      calls.length = 0;
      expect(yield* projectCustomerExportFields(identity, [field], reader)).toEqual({ contacts: [] });
      expect(calls).toEqual([`contacts:${field}`]);
    }
    calls.length = 0;
    const organization = { ...identity, partyType: 'ORGANIZATION' as const };
    expect(yield* projectCustomerExportFields(organization, ['ORGANIZATION_NAME'], reader)).toEqual({
      businessName: 'Synthetic organization',
      contacts: [],
    });
    expect(calls).toEqual(['organization-name']);
    calls.length = 0;
    expect(
      Schema.is(ReadHandlerUnavailable)(
        yield* Effect.flip(projectCustomerExportFields(organization, ['PERSON_NAME'], reader)),
      ),
    ).toBe(true);
    expect(calls).toEqual([]);
  }),
);
const denied = (reason: 'AUTHORITY_NOT_CURRENT' | 'PROCESSING_NOT_ALLOWED' | 'PROTECTED_MATERIAL') =>
  Schema.decodeUnknownSync(SourceProcessingEligibilityResponseSchema)({
    evaluatedAt: '2026-11-07T12:00:00.000Z',
    outcome: 'DENIED',
    reason,
  });
it.effect('the actual native decision mapper never turns unknown authority into an empty customer success', () =>
  Effect.gen(function* authorityFailureMapping() {
    expect(
      Schema.is(ReadHandlerUnavailable)(
        yield* Effect.flip(nativeProfileExportPermission(denied('AUTHORITY_NOT_CURRENT'), nativeUse)),
      ),
    ).toBe(true);
    expect(yield* nativeProfileExportPermission(denied('PROCESSING_NOT_ALLOWED'), nativeUse)).toBe(false);
    expect(yield* nativeProfileExportPermission(denied('PROTECTED_MATERIAL'), nativeUse)).toBe(false);
  }),
);

const nativeOrganizationDecision = () => {
  const privacyRef = (resourceType: string, resourceId: string) => ({
    moduleId: 'privacy.core',
    resourceType,
    resourceId,
    tenantId,
  });
  return Schema.decodeUnknownSync(SourceProcessingEligibilityResponseSchema)({
    outcome: 'ALLOWED',
    authorityIncarnation: 'native-business-incarnation',
    authorityRevision: 'native-business-revision',
    evaluatedAt: '2026-11-07T12:00:00.000Z',
    profileExportFields: ['ORGANIZATION_NAME'],
    evidence: {
      _tag: 'NATIVE_ORGANIZATION_BUSINESS',
      allowedFields: ['ORGANIZATION_NAME'],
      applicabilityDecisionRef: 'native-business-decision',
      applicabilityOutcome: 'NOT_APPLICABLE',
      classification: 'CANONICAL_ORGANIZATION',
      consumerModuleId: 'party.registry',
      contentScopeRefs: [ProfileExportContentScopes.ORGANIZATION_NAME],
      controllerRef: {
        moduleId: 'core.identity',
        resourceType: 'core.identity.legal-entity',
        resourceId: companyId,
        tenantId,
      },
      counterpartyRef: {
        moduleId: 'party.registry',
        resourceType: 'party.registry.counterparty',
        resourceId: identity.counterpartyId,
        tenantId,
      },
      currentControllerAssignmentRef: privacyRef(
        'privacy.core.privacy-responsibility-assignment',
        'native-controller-assignment',
      ),
      currentRecipientAssignmentRef: privacyRef(
        'privacy.core.privacy-responsibility-assignment',
        'native-recipient-assignment',
      ),
      evidenceRefs: ['native-business-decision'],
      hold: 'CLEAR',
      inputDigest: 'a'.repeat(64),
      legalEntityId: companyId,
      operation: 'PROFILE_EXPORT',
      originalIntegrationPrincipalId: nativeUse.originalIntegrationPrincipalId,
      partyRef,
      partyRevision: identity.revision,
      policyRevisions: [{ policyRef: 'native-business-policy', revision: '1' }],
      processingScopeRef: { scopeId: 'native-business-export-scope', scopeType: 'privacy.processing-scope' },
      projectionVersion: NativeOrganizationProfileExportProjectionVersion,
      purposeRef: privacyRef('privacy.core.processing-purpose', 'native-business-purpose'),
      purposeVersionId: '10000000-0000-4000-8000-000000000005',
      recipientRef: 'native-configured-recipient',
      source: null,
      tenantId,
      trustedDecisionTime: '2026-11-07T12:00:00.000Z',
      validUntil: '2026-11-07T12:30:00.000Z',
    },
  });
};
it.effect(
  'native organization name authority binds the actual Party, counterparty, company and original integration',
  () =>
    Effect.gen(function* organizationAuthorityBinding() {
      const organizationUse: NativeCustomerExportUse = {
        ...nativeUse,
        identity: { ...identity, partyType: 'ORGANIZATION' },
      };
      const decision = nativeOrganizationDecision();
      expect(yield* nativeProfileExportPermission(decision, organizationUse)).toEqual({
        fields: ['ORGANIZATION_NAME'],
        validUntil: '2026-11-07T12:30:00.000Z',
      });
      const mismatches: readonly NativeCustomerExportUse[] = [
        nativeUse,
        { ...organizationUse, tenantId: 'foreign-tenant' },
        { ...organizationUse, legalEntityId: 'foreign-company' },
        { ...organizationUse, originalIntegrationPrincipalId: 'different-integration' },
        { ...organizationUse, identity: { ...organizationUse.identity, partyId: 'different-party' } },
        { ...organizationUse, identity: { ...organizationUse.identity, revision: identity.revision + 1 } },
        { ...organizationUse, identity: { ...organizationUse.identity, counterpartyId: 'different-counterparty' } },
      ];
      for (const mismatch of mismatches) {
        expect(
          Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(nativeProfileExportPermission(decision, mismatch))),
        ).toBe(true);
      }
    }),
);
it('the native discriminator cannot bypass the evidence union tenant and exclusive-time validation', () => {
  const decision = Schema.decodeUnknownSync(SourceProcessingEligibilityResponseSchema.members[1])(
    nativeOrganizationDecision(),
  );
  for (const evidence of [
    { ...decision.evidence, validUntil: decision.evaluatedAt },
    {
      ...decision.evidence,
      partyRef: { ...partyRef, tenantId: '10000000-0000-4000-8000-000000000099' },
    },
  ]) {
    expect(Schema.is(SourceProcessingEligibilityResponseSchema)({ ...decision, evidence })).toBe(false);
  }
});
it('native organization authority cannot be widened to contact or personal-name fields', () => {
  const decision = nativeOrganizationDecision();
  for (const field of ['EMAIL', 'PHONE', 'PERSON_NAME']) {
    expect(
      Schema.is(SourceProcessingEligibilityResponseSchema)({
        ...decision,
        profileExportFields: ['ORGANIZATION_NAME', field],
      }),
    ).toBe(false);
  }
});
