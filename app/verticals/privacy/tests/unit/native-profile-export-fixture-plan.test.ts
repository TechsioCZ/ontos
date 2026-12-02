import { privacySubjectRefForParty } from '@app/consent-authority-contracts';
import { ProfileExportContentScopes } from '@app/privacy-contracts/source-processing-eligibility';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  NativeOrganizationNameExportSeedPlanSchema,
  NativeProfileExportSeedPlanSchema,
} from '../support/source-processing-native.ts';
import type {
  NativeOrganizationNameExportSeedPlan,
  NativeProfileExportSeedPlan,
} from '../support/source-processing-native.ts';

const id = (suffix: string) => `10000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
const tenantId = id('1');
const ref = <const Module extends string, const ResourceType extends string>(
  moduleId: Module,
  resourceType: ResourceType,
  resourceId: string,
) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const personPartyRef = ref('party.registry', 'party.registry.party', id('4'));
const plan: NativeProfileExportSeedPlan = {
  authMethod: 'api_key',
  configuredRecipientRef: ref('privacy.core', 'privacy.core.recipient', id('8')),
  contractEvidenceRef: 'ci-only:explicit-native-person-contract',
  dataCategoryRef: ref('privacy.core', 'privacy.core.data-category', id('9')),
  exportMode: 'NAME_ONLY',
  fixturePurpose: 'implementation-1096-registered-workload-gateway',
  kind: 'NATIVE_PERSON_PROFILE_EXPORT',
  legalEntityId: id('2'),
  originalPrincipalId: id('3'),
  partyRef: personPartyRef,
  privacySubjectId: privacySubjectRefForParty(personPartyRef).resourceId,
  processingScopeId: id('6'),
  profileEffectiveAt: '2026-11-25T12:00:00.000Z',
  profileRef: ref('commerce.customer-context', 'commerce.customer-context.retail-customer-profile', id('7')),
  retentionRequest: {
    applicability: 'PROSPECTIVE_ONLY',
    businessStartRef: 'ci-only:native-profile-created',
    contentScopeRef: ProfileExportContentScopes.PERSON_NAME,
    effectiveFrom: '2026-11-25T12:00:00.000Z',
    effectiveTo: '2026-11-25T13:00:00.000Z',
    retentionWindow: { durationDays: 365, kind: 'DURATION' },
    retroactiveApprovalRef: null,
    ruleRef: id('10'),
    ruleVersion: 1,
  },
  systemOfRecordRef: ref('party.registry', 'party.registry.system-of-record', id('11')),
  tenantId,
  validUntil: '2026-11-25T13:00:00.000Z',
};
const decode = Schema.decodeUnknownSync(NativeProfileExportSeedPlanSchema, { onExcessProperty: 'error' });

describe('the separately tagged native PERSON export seed plan', () => {
  it('accepts only the explicit name-only owner scope and durable configured recipient', () => {
    const decoded = decode(plan);
    expect(decoded.kind).toBe('NATIVE_PERSON_PROFILE_EXPORT');
    expect(decoded.authMethod).toBe('api_key');
    expect(decoded.configuredRecipientRef.resourceId).toBe(id('8'));
    expect(decoded.retentionRequest.contentScopeRef).toBe(ProfileExportContentScopes.PERSON_NAME);
  });

  it('does not admit source helper contexts or source-null relabels', () => {
    for (const candidate of [
      { ...plan, kind: 'SOURCE_PROCESSING' },
      { ...plan, source: null },
      { ...plan, request: { consumerModuleId: 'party.registry', operation: 'PROFILE_EXPORT', source: null } },
      { ...plan, contexts: [] },
      { ...plan, targetAdmission: 'CURRENT_SOURCE_PERSON' },
    ]) {
      expect(() => decode(candidate)).toThrow();
    }
  });

  it('rejects consumer or private receiver aliases in place of a configured recipient', () => {
    for (const alias of ['party.registry', 'commerce.customer-context', 'privacy.core.source-processing-check']) {
      expect(() =>
        decode({
          ...plan,
          configuredRecipientRef: { ...plan.configuredRecipientRef, resourceId: alias },
        }),
      ).toThrow();
    }
    expect(() =>
      decode({
        ...plan,
        configuredRecipientRef: { ...plan.configuredRecipientRef, resourceType: 'core.principal' },
      }),
    ).toThrow();
  });

  it('cannot broaden the PERSON-only fixture into contact or organization export', () => {
    for (const exportMode of ['CONTACT', 'ORGANIZATION_NAME', 'PERSON_AND_CONTACT']) {
      expect(() => decode({ ...plan, exportMode })).toThrow();
    }
    for (const contentScopeRef of [
      ProfileExportContentScopes.EMAIL,
      ProfileExportContentScopes.PHONE,
      ProfileExportContentScopes.ORGANIZATION_NAME,
    ]) {
      expect(() => decode({ ...plan, retentionRequest: { ...plan.retentionRequest, contentScopeRef } })).toThrow();
    }
  });

  it('does not synthesize retroactive retention approval', () => {
    expect(() =>
      decode({
        ...plan,
        retentionRequest: { ...plan.retentionRequest, applicability: 'EXPLICIT_RETROACTIVE' },
      }),
    ).toThrow();
    expect(() =>
      decode({
        ...plan,
        retentionRequest: { ...plan.retentionRequest, retroactiveApprovalRef: 'invented-approval' },
      }),
    ).toThrow();
  });

  it('rejects owner refs from another tenant and category/system substitutions', () => {
    for (const key of [
      'partyRef',
      'profileRef',
      'configuredRecipientRef',
      'dataCategoryRef',
      'systemOfRecordRef',
    ] as const) {
      expect(() => decode({ ...plan, [key]: { ...plan[key], tenantId: id('99') } })).toThrow();
    }
    expect(() => decode({ ...plan, privacySubjectId: id('5') })).toThrow();
    expect(() => decode({ ...plan, dataCategoryRef: plan.configuredRecipientRef })).toThrow();
    expect(() => decode({ ...plan, systemOfRecordRef: plan.dataCategoryRef })).toThrow();
    expect(() => decode({ ...plan, authMethod: 'session' })).toThrow();
  });
});

const organizationPlan: NativeOrganizationNameExportSeedPlan = {
  authMethod: 'api_key',
  counterpartyRef: ref('party.registry', 'party.registry.counterparty', id('21')),
  exportMode: 'ORGANIZATION_NAME_ONLY',
  fixturePurpose: 'implementation-1096-registered-workload-gateway',
  kind: 'NATIVE_ORGANIZATION_NAME_EXPORT',
  legalEntityId: id('2'),
  originalPrincipalId: id('3'),
  partyRef: ref('party.registry', 'party.registry.party', id('20')),
  profileRef: ref('commerce.customer-context', 'commerce.customer-context.counterparty-purchasing-profile', id('22')),
  recipientHolder: ref('core.identity', 'core.identity.legal-entity', id('23')),
  tenantId,
  validUntil: '2026-11-25T13:00:00.000Z',
};
const decodeOrganization = Schema.decodeUnknownSync(NativeOrganizationNameExportSeedPlanSchema, {
  onExcessProperty: 'error',
});

describe('the separate nonpersonal native ORGANIZATION name fixture plan', () => {
  it('names the actual organization/customer/profile and a legal recipient holder, not a GDPR subject', () => {
    const decoded = decodeOrganization(organizationPlan);
    expect(decoded.kind).toBe('NATIVE_ORGANIZATION_NAME_EXPORT');
    expect(decoded.exportMode).toBe('ORGANIZATION_NAME_ONLY');
    expect(decoded.recipientHolder.resourceId).toBe(id('23'));
    expect(decoded.profileRef.resourceType).toBe('commerce.customer-context.counterparty-purchasing-profile');
  });

  it('rejects source relabels, caller-invented proof/digest, and personal legal coverage', () => {
    for (const candidate of [
      { ...organizationPlan, kind: 'NATIVE_PERSON_PROFILE_EXPORT' },
      { ...organizationPlan, source: null },
      { ...organizationPlan, nativeOrganizationFacts: { canonical: true, partyType: 'ORGANIZATION' } },
      { ...organizationPlan, inputDigest: 'a'.repeat(64) },
      { ...organizationPlan, privacySubjectId: id('5') },
      { ...organizationPlan, basis: 'CONTRACT' },
      { ...organizationPlan, activityRef: ref('privacy.core', 'privacy.core.processing-activity', id('24')) },
      { ...organizationPlan, consent: true },
    ]) {
      expect(() => decodeOrganization(candidate)).toThrow();
    }
  });

  it('cannot request PERSON/contact material or substitute receiver principals for legal recipients', () => {
    for (const exportMode of ['NAME_ONLY', 'CONTACT', 'EMAIL', 'PERSON_NAME']) {
      expect(() => decodeOrganization({ ...organizationPlan, exportMode })).toThrow();
    }
    expect(() => decodeOrganization({ ...organizationPlan, recipientHolder: plan.configuredRecipientRef })).toThrow();
    expect(() =>
      decodeOrganization({
        ...organizationPlan,
        recipientHolder: {
          ...organizationPlan.recipientHolder,
          resourceType: 'core.identity.principal',
        },
      }),
    ).toThrow();
  });

  it('rejects foreign tenant references and Retail profiles', () => {
    for (const key of ['partyRef', 'counterpartyRef', 'profileRef', 'recipientHolder'] as const) {
      expect(() =>
        decodeOrganization({ ...organizationPlan, [key]: { ...organizationPlan[key], tenantId: id('99') } }),
      ).toThrow();
    }
    expect(() => decodeOrganization({ ...organizationPlan, profileRef: plan.profileRef })).toThrow();
    expect(() => decodeOrganization({ ...organizationPlan, authMethod: 'system' })).toThrow();
  });
});
