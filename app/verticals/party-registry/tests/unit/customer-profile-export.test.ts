import { loadModule, parseSync } from 'libpg-query';
import { column, predicates, queryPlan } from '../support/query-contract.ts';
import { DateTime, Effect, Exit, Layer, Option, Predicate, Schema } from 'effect';
import { extractVerticalRuntimeSafeDescriptors, ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { CallFailure, CallOutcome } from '@app/core-runtime/sdk';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import {
  RegisteredGatewayRouteScopeSchema,
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CustomerProfileReadResponseSchema } from '@app/commerce-customer-context/api/customer-profile-read';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../../../packages/core-runtime/src/db/database-identities.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../../../../packages/core-runtime/tests/support/database-identities.ts';
import { READ_EXECUTION_BUDGET } from '../../../../packages/core-runtime/src/execution/contract.ts';
import type { CallExecutionRequest } from '../../../../packages/core-runtime/src/execution/contract.ts';
import { KernelCalls } from '../../../../packages/core-runtime/src/execution/kernel-calls.ts';
import { KernelSessions } from '../../../../packages/core-runtime/src/execution/kernel-sessions.ts';
import { KernelSessionsLive } from '../../../../packages/core-runtime/src/execution/runner.ts';
import { KernelTransactionsLive } from '../../../../packages/core-runtime/src/execution/transaction.ts';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { customerProfileExportCalls, runCustomerProfileExport } from '../../src/api/customer-profile-export.read.ts';
import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';
import {
  CUSTOMER_PROFILE_EXPORT_MAX_PROFILES,
  CustomerProfileExportAvailableSchema,
  CustomerProfileExportRequestSchema,
  CustomerProfileExportResponseSchema,
  CustomerProfileExportRowRequestSchema,
} from '../../shared/apis/customer-profile-export.ts';
import type { CustomerProfileExportRowRequest } from '../../shared/apis/customer-profile-export.ts';
import {
  customerExportUnavailable,
  exportCustomerProfile,
  exportCustomerProfiles,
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
  CustomerExportLocalServices,
  CustomerExportPorts,
  NativeCustomerExportUse,
} from '../../src/services/customer-profile-export.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const companyId = '10000000-0000-4000-8000-000000000002';
const partyRef = {
  moduleId: 'party.registry',
  resourceType: 'party.registry.party',
  tenantId,
  resourceId: 'synthetic-shop-party',
};
const input = Schema.decodeUnknownSync(CustomerProfileExportRowRequestSchema)({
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
const profileExportValidUntil = '2026-11-07T12:30:00.000Z';
const available = Schema.decodeUnknownSync(CustomerProfileExportAvailableSchema)({
  outcome: 'AVAILABLE',
  profileExportValidUntil,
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
      return { fields: ['PERSON_NAME', 'EMAIL', 'PHONE'] as const, validUntil: profileExportValidUntil };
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
      const { select } = yield* queryPlan(queries[0] ?? '');
      const roles = predicates(select?.whereClause).flatMap((predicate) => {
        if (!('SubLink' in predicate) || predicate.SubLink.subLinkType !== 'EXISTS_SUBLINK') {
          return [];
        }
        const sub = predicate.SubLink.subselect;
        if (sub === undefined || !('SelectStmt' in sub)) {
          return [];
        }
        return predicates(sub.SelectStmt.whereClause).flatMap((test) => {
          if (!('A_Expr' in test)) {
            return [];
          }
          const { lexpr, name, rexpr } = test.A_Expr;
          return rexpr !== undefined && 'A_Const' in rexpr ? [[column(lexpr), name, rexpr.A_Const.sval?.sval]] : [];
        });
      });
      for (const [field, value] of [
        ['state', 'ACTIVE'],
        ['role_type', 'CUSTOMER'],
      ]) {
        expect(roles).toContainEqual([field, [{ String: { sval: '=' } }], value]);
      }
    }),
  ).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
      permitted: () =>
        Effect.sync(() =>
          allowed ? { fields: ['PERSON_NAME'] as const, validUntil: profileExportValidUntil } : false,
        ),
    };
    expect((yield* exportCustomerProfile(input, current)).outcome).toBe('AVAILABLE');
    allowed = false;
    calls.length = 0;
    expect(yield* exportCustomerProfile(input, current)).toEqual({ outcome: 'NOT_AVAILABLE' });
    expect(calls).not.toContain('names-contacts');
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
);
it.effect('owner and indeterminate Privacy failures stay unavailable rather than absence', () =>
  Effect.gen(function* unavailable() {
    const current = { ...ports([]), permitted: () => Effect.fail(customerExportUnavailable()) };
    expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(exportCustomerProfile(input, current)))).toBe(true);
  }),
);
it('registers both native export SDK dependencies with their existing registered callers', () => {
  const safe = extractVerticalRuntimeSafeDescriptors(partyRegistryBackendRegistration);
  for (const [key, declarationKey, entrypointKey] of [
    [
      'party.registry.requirement.customer-profile-export-profile',
      'commerce.customer-context.customer-profile.read',
      'commerce.customer-context.api.customer-profile-read',
    ],
    [
      'party.registry.requirement.customer-profile-export-privacy',
      'privacy.core.source-processing-eligibility.read',
      'privacy.core.api.source-processing-eligibility',
    ],
  ]) {
    const requirement = safe.requirements?.operations.find((candidate) => candidate.key === key);
    expect(requirement?.callers).toEqual([
      { declarationKey, kind: 'registered', legalEntityScope: 'subject', pinPrincipal: false },
    ]);
    expect(requirement?.provider.entrypointKey).toBe(entrypointKey);
  }
});

it('requires a valid finite private wire deadline', () => {
  const { profileExportValidUntil: _deadline, ...withoutDeadline } = available;
  expect(Schema.is(CustomerProfileExportAvailableSchema)(withoutDeadline)).toBe(false);
  for (const invalid of ['', 'not-a-time', 'Infinity', '2026-99-99T12:30:00.000Z']) {
    expect(Schema.is(CustomerProfileExportAvailableSchema)({ ...available, profileExportValidUntil: invalid })).toBe(
      false,
    );
  }
});
it.effect('an invalid owner deadline fails unavailable before reading fields', () =>
  Effect.gen(function* invalidPermission() {
    for (const validUntil of ['', 'not-a-time', 'Infinity', '2026-99-99T12:30:00.000Z']) {
      const calls: string[] = [];
      const current: CustomerExportPorts = {
        ...ports(calls),
        permitted: () => Effect.succeed({ fields: ['PERSON_NAME'], validUntil }),
      };
      expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(exportCustomerProfile(input, current)))).toBe(true);
      expect(calls).not.toContain('names-contacts');
    }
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
it.effect('the actual native decision mapper refuses missing authority, never as an empty customer success', () =>
  Effect.gen(function* authorityFailureMapping() {
    expect(
      Schema.is(ReadPermissionDenied)(
        yield* Effect.flip(nativeProfileExportPermission(denied('AUTHORITY_NOT_CURRENT'), nativeUse)),
      ),
    ).toBe(true);
    expect(yield* nativeProfileExportPermission(denied('PROCESSING_NOT_ALLOWED'), nativeUse)).toBe(false);
    expect(yield* nativeProfileExportPermission(denied('PROTECTED_MATERIAL'), nativeUse)).toBe(false);
  }),
);

const nativePersonDecision = () =>
  Schema.decodeUnknownSync(SourceProcessingEligibilityResponseSchema.members[1])({
    outcome: 'ALLOWED',
    authorityIncarnation: 'native-person-incarnation',
    authorityRevision: 'native-person-revision',
    evaluatedAt: '2026-11-07T12:00:00.000Z',
    profileExportFields: ['PERSON_NAME', 'EMAIL'],
    profileExportValidUntil,
    evidence: {
      authoritativeReferences: [{ kind: 'ACTIVITY', reference: 'native-export-activity', revision: '1' }],
      currentnessConditions: [
        {
          authoritative: true,
          input: 'ACTIVITY',
          observedAt: '2026-11-07T12:00:00.000Z',
          revision: '1',
          sourceRef: 'native-export-activity',
          state: 'CURRENT',
          validUntil: profileExportValidUntil,
        },
      ],
      evaluatedScope: {
        controllerRef: companyId,
        dataCategoryRefs: ['native-person-name-category', 'native-email-category'],
        operation: 'PROFILE_EXPORT',
        processingScopeRef: { scopeId: 'native-person-export-scope', scopeType: 'privacy.processing-scope' },
        purposeRef: 'native-person-export-purpose',
        purposeVersionId: 'native-person-export-purpose-v1',
        recipientRefs: ['native-configured-recipient'],
        subjectRef: {
          moduleId: 'privacy.core',
          resourceType: 'privacy.core.privacy-subject',
          resourceId: 'native-person-subject',
          tenantId,
        },
      },
      outcome: 'ALLOWED',
      policyRevisions: [{ policyRef: 'native-person-export-policy', revision: '1' }],
      reasonCodes: ['PROCESSING_ALLOWED'],
      trustedDecisionTime: '2026-11-07T12:00:00.000Z',
    },
  });
it.effect('carries the actual PERSON permit deadline, not a detail reader deadline, into the private response', () =>
  Effect.gen(function* personalPermissionDeadline() {
    yield* TestClock.setTime(Date.parse('2026-11-07T12:00:00.000Z'));
    const decision = nativePersonDecision();
    const result = yield* exportCustomerProfile(input, {
      ...ports([]),
      permitted: () => nativeProfileExportPermission(decision, nativeUse),
      details: () => Effect.succeed(Option.some({ ...available, profileExportValidUntil: '2026-11-08T12:00:00.000Z' })),
    });
    expect(result).toEqual({ ...available, profileExportValidUntil: decision.profileExportValidUntil });
  }).pipe(withStandInDatabaseClock),
);
it.effect('a real PERSON permit expiring at Party return is refused despite a later detail deadline', () =>
  Effect.gen(function* expiredNativePermission() {
    yield* TestClock.setTime(Date.parse('2026-11-07T12:00:00.000Z'));
    const decision = nativePersonDecision();
    const current: CustomerExportPorts = {
      ...ports([]),
      permitted: () => nativeProfileExportPermission(decision, nativeUse),
      details: () =>
        Effect.gen(function* delayedDetails() {
          yield* TestClock.setTime(Date.parse(profileExportValidUntil));
          return Option.some({ ...available, profileExportValidUntil: '2026-11-08T12:00:00.000Z' });
        }),
    };
    expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(exportCustomerProfile(input, current)))).toBe(true);
  }).pipe(withStandInDatabaseClock),
);
it.effect('missing or invalid finite PERSON authority never becomes permission', () =>
  Effect.gen(function* invalidPersonAuthority() {
    const decision = nativePersonDecision();
    const { profileExportValidUntil: _deadline, ...withoutDeadline } = decision;
    const invalidDecisions = [
      withoutDeadline,
      ...['', 'not-a-time', 'Infinity', '2026-99-99T12:30:00.000Z'].map((invalid) => ({
        ...decision,
        profileExportValidUntil: invalid,
      })),
    ];
    for (const invalid of invalidDecisions) {
      expect(
        Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(nativeProfileExportPermission(invalid, nativeUse))),
      ).toBe(true);
    }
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
it.effect('carries real finite organization business evidence into the private AVAILABLE response', () =>
  Effect.gen(function* organizationPermissionDeadline() {
    yield* TestClock.setTime(Date.parse('2026-11-07T12:00:00.000Z'));
    const organizationUse: NativeCustomerExportUse = {
      ...nativeUse,
      identity: { ...identity, partyType: 'ORGANIZATION' },
    };
    const organization = yield* Schema.decodeUnknownEffect(CustomerProfileExportAvailableSchema)({
      outcome: 'AVAILABLE',
      partyRef,
      partyType: 'ORGANIZATION',
      revision: 1,
      businessName: 'Synthetic organization',
      contacts: [],
      profileExportValidUntil: '2026-11-08T12:00:00.000Z',
    });
    const result = yield* exportCustomerProfile(input, {
      ...ports([]),
      identity: () => Effect.succeed(Option.some(organizationUse.identity)),
      permitted: () => nativeProfileExportPermission(nativeOrganizationDecision(), organizationUse),
      details: () => Effect.succeed(Option.some(organization)),
    });
    expect(result).toEqual({ ...organization, profileExportValidUntil });
  }).pipe(withStandInDatabaseClock),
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

const batchRows = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    ...input,
    profileRef: { ...input.profileRef, resourceId: `synthetic-shop-profile-${index}` },
  }));
const nativeBatchScope = (actorAppId = 'commerce-customer-context'): OperationalScope => {
  const principalId = '10000000-0000-4000-8000-000000000003';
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
      originalPrincipalId: nativeUse.originalIntegrationPrincipalId,
      originalWorkloadBindingIncarnation: '10000000-0000-4000-8000-000000000007',
      originalWorkloadKey: 'integration.symmy-customer-export',
      workloadKey: 'party.registry.customer-export',
    },
    operations: [{ entrypointKey: 'party.registry.api.customer-profile-export', schemaVersion: '1' }],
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
    { appId: actorAppId, buildMarker: 'synthetic-batch', principalId: '10000000-0000-4000-8000-000000000009' },
    undefined,
    route,
  );
  return preserveSystemPrincipalContextTrust(verified, {
    ...verified,
    correlationId: 'synthetic-batch',
    legalEntityId: LegalEntityIdSchema.make(companyId),
  });
};
interface BatchKernelOptions {
  readonly actorAppId?: string;
  readonly failure?: { readonly name: 'profile' | 'privacy'; readonly outcome: CallFailure };
  readonly privacyDenied?: boolean;
}
/** Real kernel budgets and transaction exclusion; only external answers and database rows are scripted. */
const makeBatchKernel = (options: BatchKernelOptions = {}) => {
  const scope = nativeBatchScope(options.actorAppId);
  const operationAt = Schema.decodeUnknownSync(Schema.DateFromString)('2026-11-07T12:00:00.000Z');
  let transactionDepth = 0;
  const requests: CallExecutionRequest[] = [];
  const insideTransactions: number[] = [];
  const database = makeTestDatabase((statement) =>
    Effect.sync(() => {
      const stmt = parseSync(statement).stmts?.[0]?.stmt;
      if (stmt !== undefined && 'TransactionStmt' in stmt) {
        const { kind } = stmt.TransactionStmt;
        if (kind === 'TRANS_STMT_BEGIN' || kind === 'TRANS_STMT_START') {
          transactionDepth += 1;
        }
        if (kind === 'TRANS_STMT_COMMIT' || kind === 'TRANS_STMT_ROLLBACK') {
          transactionDepth -= 1;
        }
      }
      // The governed opener: the connected role, then the scope install and its read-back with the trusted time.
      const scopeRow = {
        legal_entity_id: companyId,
        operation_at: operationAt,
        role: 'ontos_runtime',
        tenant_id: tenantId,
      };
      if (statement === 'select current_user::text as role') {
        return [{ role: 'ontos_runtime' }];
      }
      if (
        statement.includes("set_config('ontos.tenant_id', $1, true) as tenant_id") ||
        statement.includes("current_setting('ontos.tenant_id', true) as tenant_id")
      ) {
        return [scopeRow];
      }
      if (statement.includes('statement_timestamp()')) {
        return [{ operation_at: operationAt }];
      }
      return [];
    }),
  );
  const answerCall = (request: CallExecutionRequest): CallOutcome<unknown> => {
    if (options.failure?.name === request.name) {
      return options.failure.outcome;
    }
    if (request.name === 'profile') {
      const row = Schema.decodeUnknownSync(CustomerProfileExportRowRequestSchema)(request.input);
      return {
        _tag: 'Ok',
        value: Schema.decodeUnknownSync(CustomerProfileReadResponseSchema)({
          _tag: 'PROFILE_AVAILABLE',
          completeness: 'FULL',
          profile: {
            createdAt: '2026-11-07T12:00:00.000Z',
            kind: 'RETAIL',
            profileRef: row.profileRef,
            revision: 1,
            state: 'ACTIVE',
            stateChangedAt: '2026-11-07T12:00:00.000Z',
            subject: row.authorizationSubject,
            updatedAt: '2026-11-07T12:00:00.000Z',
          },
          provenance: [],
          unavailableSections: [],
        }),
      };
    }
    return {
      _tag: 'Ok',
      value: options.privacyDenied === true ? denied('PROCESSING_NOT_ALLOWED') : nativePersonDecision(),
    };
  };
  const kernelLayer = KernelSessionsLive.pipe(
    Layer.provide(KernelTransactionsLive),
    Layer.provide(Layer.effect(CoreDatabase, database.pipe(Effect.map((executor) => ({ executor }))))),
    Layer.provide(Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT)),
    Layer.provide(
      Layer.succeed(KernelCalls, {
        execute: (request) =>
          Effect.sync(() => {
            requests.push(request);
            insideTransactions.push(transactionDepth);
            const outcome = answerCall(request);
            return {
              outcome,
              record: {
                callerKind: 'in_process',
                durationMillis: 0,
                name: request.name,
                outcome: outcome._tag,
                placement: request.placement,
                provider: request.declared.operation.provider,
                requirementKey: request.declared.requirementKey,
                route: 'Module',
                sequence: request.sequence,
              },
            };
          }),
      }),
    ),
  );
  const local: CustomerExportLocalServices = {
    identity: () => Effect.succeed(Option.some(identity)),
    details: () => Effect.succeed(Option.some(available)),
  };
  const runBatch = (rows: readonly CustomerProfileExportRowRequest[] = batchRows(12)) =>
    Effect.scoped(
      Effect.gen(function* executeKernel() {
        yield* Effect.promise(() => loadModule());
        const sessions = yield* KernelSessions;
        const session = yield* sessions.open(
          {
            budget: READ_EXECUTION_BUDGET,
            callerSource: { _tag: 'RequestPrincipal', principal: scope },
            calls: customerProfileExportCalls,
            facts: {
              compositionRevision: undefined,
              identity: yield* Schema.decodeUnknownEffect(RequestExecutionSchema)({ _tag: 'Request', via: 'system' }),
              operationKey: 'party.registry.api.customer-profile-export',
              owningModuleKey: 'party.registry',
            },
            scope,
            transactionMode: 'session_default',
          },
          {
            build: () => Effect.succeed(local),
            decide: () => Effect.succeed('allowed'),
            seal: (transaction) => ({
              transaction,
              close: () => {
                /* The scripted seal has no external resource to release. */
              },
            }),
          },
        );
        const exit = yield* Effect.exit(
          runCustomerProfileExport(
            { profiles: rows },
            {
              ...session.capabilities,
              access: {},
              readKey: 'party.registry.api.customer-profile-export',
              scope,
            },
          ),
        );
        yield* session.settle;
        return { exit, requests, insideTransactions, transactions: yield* session.transactionCount };
      }),
    );
  return { kernelLayer, runBatch };
};

it('bounds the private batch to twelve actual row contracts, never an empty or oversized batch', () => {
  expect(CUSTOMER_PROFILE_EXPORT_MAX_PROFILES).toBe(12);
  expect(Schema.is(CustomerProfileExportRowRequestSchema)(input)).toBe(true);
  expect(Schema.is(CustomerProfileExportRequestSchema)(input)).toBe(false);
  for (const count of [0, 13]) {
    expect(Schema.is(CustomerProfileExportRequestSchema)({ profiles: batchRows(count) })).toBe(false);
  }
  expect(Schema.is(CustomerProfileExportRequestSchema)({ profiles: batchRows(12) })).toBe(true);
});
describe('maximum native batch budget', () => {
  const { kernelLayer, runBatch } = makeBatchKernel();
  it.layer(kernelLayer)((suite) => {
    suite.effect(
      'exports twelve ordered, correlated rows through the real SDK within 24 calls and 24 transactions',
      () =>
        Effect.gen(function* maximumBatchBudget() {
          const rows = batchRows(12);
          const observed = yield* runBatch(rows);
          expect(Exit.isSuccess(observed.exit)).toBe(true);
          if (Exit.isSuccess(observed.exit)) {
            expect(Schema.is(CustomerProfileExportResponseSchema)(observed.exit.value.result)).toBe(true);
            expect(observed.exit.value.result.profiles).toEqual(
              rows.map((request) => ({ request, result: available })),
            );
            expect(observed.exit.value.evidence.resultCount).toBe(12);
          }
          expect(observed.requests).toHaveLength(24);
          expect(observed.transactions).toBe(24);
          expect(observed.insideTransactions).toEqual(Array.from({ length: 24 }, () => 0));
          expect(observed.requests.map(({ name }) => name)).toEqual(rows.flatMap(() => ['profile', 'privacy']));
          expect(observed.requests.filter(({ name }) => name === 'profile').map(({ input: body }) => body)).toEqual(
            rows,
          );
          expect(observed.requests.map(({ declared }) => declared.requirementKey)).toEqual(
            rows.flatMap(() => [
              'party.registry.requirement.customer-profile-export-profile',
              'party.registry.requirement.customer-profile-export-privacy',
            ]),
          );
        }).pipe(withStandInDatabaseClock),
    );
  });
});
describe.each([{ label: 'oversized' }, { label: 'cross-company' }])('$label native batch', ({ label }) => {
  const { kernelLayer, runBatch } = makeBatchKernel();
  it.layer(kernelLayer)((suite) => {
    suite.effect('fails the whole batch before any SDK call or owner transaction', () =>
      Effect.gen(function* invalidBatch() {
        const foreign = yield* Schema.decodeUnknownEffect(CustomerProfileExportRowRequestSchema)({
          ...input,
          authorizationSubject: {
            ...input.authorizationSubject,
            sellingLegalEntityRef: {
              ...input.authorizationSubject.sellingLegalEntityRef,
              resourceId: '10000000-0000-4000-8000-000000000099',
            },
          },
        });
        const rows = label === 'oversized' ? batchRows(13) : [input, foreign];
        const observed = yield* runBatch(rows);
        expect(Exit.isFailure(observed.exit)).toBe(true);
        expect(observed.requests).toEqual([]);
        expect(observed.transactions).toBe(0);
      }),
    );
  });
});
describe('non-native batch caller custody', () => {
  const { kernelLayer, runBatch } = makeBatchKernel({ actorAppId: 'symmy-integration' });
  it.layer(kernelLayer)((suite) => {
    suite.effect('cannot use the private batch', () =>
      Effect.gen(function* wrongCaller() {
        const observed = yield* runBatch(batchRows(1));
        expect(Exit.isFailure(observed.exit)).toBe(true);
        expect(observed.requests).toEqual([]);
        expect(observed.transactions).toBe(0);
      }),
    );
  });
});
describe.each<NonNullable<BatchKernelOptions['failure']>>([
  ...(['profile', 'privacy'] as const).flatMap((name) =>
    (
      [
        { _tag: 'Forbidden', reason: 'denied' },
        { _tag: 'Rejected', code: 'not_current', reason: 'rejected' },
        { _tag: 'Unavailable', reason: 'budget_exhausted', retryable: false },
      ] satisfies readonly CallFailure[]
    ).map((outcome) => ({ name, outcome })),
  ),
  { name: 'privacy', outcome: { _tag: 'NotFound', reason: 'missing authority' } },
])('failed $name ($outcome._tag)', ({ name, outcome }) => {
  const { kernelLayer, runBatch } = makeBatchKernel({ failure: { name, outcome } });
  it.layer(kernelLayer)((suite) => {
    suite.effect('fails the entire batch, never becoming ineligible rows', () =>
      Effect.gen(function* failedCalls() {
        const observed = yield* runBatch(batchRows(2));
        expect(Exit.isFailure(observed.exit)).toBe(true);
        const failure = observed.exit.pipe(Exit.findErrorOption, Option.getOrThrow);
        // Only an owner's refusal is a refusal. An owner that did not answer stays unavailable.
        expect(Schema.is(ReadPermissionDenied)(failure)).toBe(Predicate.isTagged(outcome, 'Forbidden'));
        expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(!Predicate.isTagged(outcome, 'Forbidden'));
        expect(observed.requests).toHaveLength(name === 'profile' ? 1 : 2);
        expect(observed.transactions).toBe(name === 'profile' ? 0 : 1);
      }),
    );
  });
});
describe.each<BatchKernelOptions>([
  { failure: { name: 'profile', outcome: { _tag: 'NotFound', reason: 'absent profile' } } },
  { privacyDenied: true },
])('genuine missing profiles or negative Privacy decisions (%j)', (options) => {
  const { kernelLayer, runBatch } = makeBatchKernel(options);
  it.layer(kernelLayer)((suite) => {
    suite.effect('retains every exact ordered row', () =>
      Effect.gen(function* negativeRows() {
        const rows = batchRows(2);
        const observed = yield* runBatch(rows);
        expect(Exit.isSuccess(observed.exit)).toBe(true);
        if (Exit.isSuccess(observed.exit)) {
          expect(observed.exit.value.result.profiles).toEqual(
            rows.map((request) => ({ request, result: { outcome: 'NOT_AVAILABLE' } })),
          );
        }
      }),
    );
  });
});
it.effect('a later row cannot release an earlier row whose actual native deadline has elapsed', () =>
  Effect.gen(function* expiryDuringBatch() {
    yield* TestClock.setTime(0);
    let details = 0;
    const current: CustomerExportPorts = {
      ...ports([]),
      permitted: () =>
        Effect.succeed({
          fields: ['PERSON_NAME'],
          validUntil: details === 0 ? '1970-01-01T00:00:01.000Z' : '1970-01-01T00:00:02.000Z',
        }),
      details: () =>
        Effect.gen(function* rowDetails() {
          details += 1;
          if (details === 2) {
            yield* TestClock.setTime(1000);
          }
          return Option.some(available);
        }),
    };
    const failure = yield* Effect.flip(
      exportCustomerProfiles(
        { profiles: batchRows(2) },
        { tenantId: input.profileRef.tenantId, legalEntityId: LegalEntityIdSchema.make(companyId) },
        current,
      ),
    );
    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
    expect(details).toBe(2);
  }).pipe(withStandInDatabaseClock),
);
it.effect('a detail reader cannot substitute the Party behind a correlated profile result', () =>
  Effect.gen(function* substitutedParty() {
    const failure = yield* Effect.flip(
      exportCustomerProfile(input, {
        ...ports([]),
        details: () =>
          Effect.succeed(
            Option.some({ ...available, partyRef: { ...available.partyRef, resourceId: 'different-party' } }),
          ),
      }),
    );
    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  }).pipe(withStandInDatabaseClock),
);
