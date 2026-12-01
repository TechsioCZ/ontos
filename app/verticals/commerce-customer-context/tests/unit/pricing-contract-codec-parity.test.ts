/**
 * Pricing publishes structural images of three Commerce Customer Context contracts so that the two
 * packages do not depend on each other. Commerce stays the only issuer. These tests decode one set of
 * versions through both published schemas.
 */
import { PricingDiscountSubjectEvidenceSchema } from '@app/pricing-contracts/domain/material-evidence';
import {
  PriceGroupAssignmentResolutionRequestSchema,
  PriceGroupAssignmentResolutionResponseSchema,
  PriceGroupAssignmentResolutionSchema,
} from '@app/pricing-contracts/domain/price-group-interpretation';
import { Exit, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  CustomerPriceGroupResolutionRequestSchema,
  CustomerPriceGroupResolutionResponseSchema,
  customerPriceGroupResolutionPredicateRef,
} from '../../shared/apis/customer-price-group-resolution.ts';
import { PricingPurchaseContextVerificationEvidenceSchema } from '../../shared/apis/pricing-purchase-context-verification.ts';
import { CustomerPriceGroupResolutionSchema } from '../../shared/domain/price-group-contracts.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const otherTenantId = '22222222-2222-4222-8222-222222222222';
const resourceId = '33333333-3333-4333-8333-333333333333';
const effectiveAt = '2026-02-15T00:00:00.000Z';
const observedAt = '2026-03-01T00:00:00.000Z';
const generation = 'commerce.customer-context.customer-price-group.generation:7';

const retailProfile = {
  kind: 'RETAIL',
  moduleId: 'commerce.customer-context',
  resourceId,
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId,
} as const;
const counterpartyProfile = {
  kind: 'COUNTERPARTY',
  moduleId: 'commerce.customer-context',
  resourceId,
  resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
  tenantId,
} as const;
const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId,
  resourceType: 'party.registry.counterparty',
  tenantId,
} as const;
const priceGroupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId,
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
} as const;
const assignmentRef = {
  moduleId: 'commerce.customer-context',
  resourceId,
  resourceType: 'commerce.customer-context.customer-price-group-assignment',
  tenantId,
} as const;

const strict = { onExcessProperty: 'error' } as const;
const accepts = (schema: Schema.ConstraintDecoder<unknown>, value: Schema.Json): boolean =>
  Exit.isSuccess(Schema.decodeUnknownExit(schema, strict)(value));
const decodeStrict = <Decoded>(schema: Schema.ConstraintDecoder<Decoded>, value: Schema.Json): Decoded =>
  Schema.decodeUnknownSync(schema, strict)(value);
const fieldNames = (schema: { readonly fields: object }): string[] => Object.keys(schema.fields).toSorted();

const withoutVerifiedScope = <Evidence extends { readonly verifiedScope: unknown }>({
  verifiedScope: _verifiedScope,
  ...image
}: Evidence) => image;

const profileSubject = {
  authorizationSubject: { kind: 'RETAIL' },
  kind: 'PROFILE',
  profileRef: {
    moduleId: retailProfile.moduleId,
    resourceId,
    resourceType: retailProfile.resourceType,
    tenantId,
  },
} as const;
const counterpartySubject = {
  authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
  kind: 'PROFILE',
  profileRef: {
    moduleId: counterpartyProfile.moduleId,
    resourceId,
    resourceType: counterpartyProfile.resourceType,
    tenantId,
  },
} as const;
const guestSubject = {
  guestEvidenceRef: 'guest-evidence:1',
  guestSessionRef: 'guest-session:1',
  kind: 'GUEST',
} as const;

const profileAuthority = (subject: typeof profileSubject | typeof counterpartySubject) => ({
  actorPrincipalId: resourceId,
  kind: 'PROFILE',
  partyAuthorityRef: 'party.registry.party:1',
  partyAuthorityRevisionRef: 'party.registry.party:1:4',
  subject,
  subjectAuthorityRef: 'commerce.customer-context.profile:1',
  subjectAuthorityRevisionRef: 'commerce.customer-context.profile:1:2',
});
const guestAuthority = {
  guestEvidenceAuthorityRef: 'guest-evidence-authority:1',
  guestSessionAuthorityRef: 'guest-session-authority:1',
  kind: 'GUEST',
  subject: guestSubject,
  subjectAuthorityRevisionRef: 'guest-session-authority:1:1',
};

const subjectEvidence = (subjectAuthority: Schema.Json, validTo: string | null = null) => ({
  currentness: { evaluatedAt: effectiveAt, observedAt, validFrom: effectiveAt, validTo },
  ownerRef: 'commerce.purchase-context:1',
  ownerRevisionRef: 'commerce.purchase-context:1:7',
  subjectAuthority,
  verificationRef: 'commerce.customer-context.purchase-context-verification:1',
  verifiedScope: { channelId: 'channel:web', legalEntityId: resourceId, marketId: 'market:cz', tenantId },
});

describe('Pricing image of the Commerce purchase subject proof', () => {
  it('keeps every owner evidence field except the verified scope', () => {
    const owner = PricingPurchaseContextVerificationEvidenceSchema;
    const image = PricingDiscountSubjectEvidenceSchema;

    expect(fieldNames(image)).toEqual(fieldNames(owner).filter((name) => name !== 'verifiedScope'));
    expect(fieldNames(image.fields.currentness)).toEqual(fieldNames(owner.fields.currentness));
    expect(image.fields.subjectAuthority.members.map(fieldNames)).toEqual(
      owner.fields.subjectAuthority.members.map(fieldNames),
    );
  });

  it('decodes each owner-accepted subject version without losing a value', () => {
    for (const version of [
      subjectEvidence(profileAuthority(profileSubject)),
      subjectEvidence(profileAuthority(counterpartySubject), '2026-04-01T00:00:00.000Z'),
      subjectEvidence(guestAuthority),
    ]) {
      const issued = decodeStrict(PricingPurchaseContextVerificationEvidenceSchema, version);

      expect(decodeStrict(PricingDiscountSubjectEvidenceSchema, withoutVerifiedScope(issued))).toEqual(
        withoutVerifiedScope(version),
      );
    }
  });

  it('rejects the same incompatible versions as the owner', () => {
    const valid = subjectEvidence(profileAuthority(profileSubject));
    const { partyAuthorityRevisionRef: _revision, ...withoutPartyRevision } = profileAuthority(profileSubject);
    const { ownerRevisionRef: _ownerRevision, ...withoutOwnerRevision } = valid;
    for (const version of [
      withoutOwnerRevision,
      subjectEvidence(withoutPartyRevision),
      subjectEvidence({ ...guestAuthority, kind: 'SERVICE' }),
      subjectEvidence({ ...guestAuthority, subject: profileSubject }),
      subjectEvidence(profileAuthority(profileSubject), effectiveAt),
      { ...valid, currentness: { ...valid.currentness, evaluatedAt: '2026-02-15' } },
      { ...valid, verificationRef: '' },
    ]) {
      expect(accepts(PricingPurchaseContextVerificationEvidenceSchema, version)).toBe(false);
      expect(accepts(PricingDiscountSubjectEvidenceSchema, withoutVerifiedScope(version))).toBe(false);
    }
  });

  it('is stricter than the owner about observation order', () => {
    const valid = subjectEvidence(guestAuthority);
    const observedEarlier = {
      ...valid,
      currentness: { ...valid.currentness, observedAt: '2026-02-14T00:00:00.000Z' },
    };

    expect(accepts(PricingPurchaseContextVerificationEvidenceSchema, observedEarlier)).toBe(true);
    expect(accepts(PricingDiscountSubjectEvidenceSchema, withoutVerifiedScope(observedEarlier))).toBe(false);
  });
});

describe('Pricing image of the Commerce Price Group resolution request', () => {
  it('sends only requests the owner accepts, with the canonical instant', () => {
    for (const request of [
      { authorizationSubject: { kind: 'RETAIL' }, effectiveAt, profile: retailProfile },
      {
        authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
        effectiveAt: '2026-02-15T00:00:00Z',
        profile: counterpartyProfile,
      },
    ]) {
      const sent = decodeStrict(PriceGroupAssignmentResolutionRequestSchema, request);

      expect(sent).toEqual({ ...request, effectiveAt });
      expect(decodeStrict(CustomerPriceGroupResolutionRequestSchema, sent)).toEqual(sent);
    }
  });

  it('rejects the same incompatible versions as the owner', () => {
    const retail = { authorizationSubject: { kind: 'RETAIL' }, effectiveAt, profile: retailProfile };
    const counterparty = {
      authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
      effectiveAt,
      profile: counterpartyProfile,
    };
    const { effectiveAt: _effectiveAt, ...withoutInstant } = retail;
    for (const version of [
      withoutInstant,
      { ...retail, authorizationSubject: counterparty.authorizationSubject },
      { ...retail, effectiveAt: '2026-02-15T01:00:00+01:00' },
      { ...retail, profile: { ...retailProfile, resourceType: counterpartyProfile.resourceType } },
      {
        ...counterparty,
        authorizationSubject: {
          counterpartyRef: { ...counterpartyRef, tenantId: otherTenantId },
          kind: 'COUNTERPARTY',
        },
      },
      { ...retail, sellingLegalEntityId: resourceId },
    ]) {
      expect(accepts(PriceGroupAssignmentResolutionRequestSchema, version)).toBe(false);
      expect(accepts(CustomerPriceGroupResolutionRequestSchema, version)).toBe(false);
    }
  });
});

const compatibility = {
  catalogRevision: 3,
  definitionEffectivePeriod: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null },
  definitionRevisionId: resourceId,
  definitionRevisionNumber: 2,
  meaningFingerprint: 'a'.repeat(64),
  priceGroupRef,
  requiredContract: { contractId: 'commerce.customer-context.price-group-assignment', version: 1 },
  trustedOperationAt: effectiveAt,
  verifiedAt: observedAt,
};
const assigned = {
  _tag: 'ASSIGNED',
  assignmentRef,
  assignmentRevision: 4,
  compatibility,
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveTo: null,
  priceGroupRef,
};
const broken = {
  _tag: 'BROKEN',
  assignmentRef,
  assignmentRevision: 4,
  catalogRevision: null,
  priceGroupRef,
  reason: 'MISSING',
};
const resolutions = [
  assigned,
  { _tag: 'NONE' },
  broken,
  { ...broken, catalogRevision: 3, reason: 'RETIRED' },
  { ...broken, catalogRevision: 3, reason: 'INCOMPATIBLE' },
  { _tag: 'INCONSISTENT', currentAssignmentCount: 2 },
];

const ownerResponse = (profile: typeof retailProfile | typeof counterpartyProfile, resolution: Schema.Json) => {
  const predicateRef = customerPriceGroupResolutionPredicateRef(profile, effectiveAt);
  return {
    completenessEvidence: {
      observedAt,
      ownerRevision: generation,
      scope: { kind: 'EXACT_PREDICATE', predicateRef },
    },
    currentnessEvidence: {
      evaluatedAt: effectiveAt,
      generation,
      observedAt,
      ownerRevision: generation,
      predicateRef,
      revalidatedAt: observedAt,
      verificationMode: 'OWNER_CURRENT_SET_REVALIDATED',
    },
    effectiveAt,
    generation,
    observedAt,
    profile,
    resolution,
    verificationReceipt: {
      generation,
      issuedAt: observedAt,
      ownerModuleId: 'commerce.customer-context',
      ownerRevision: generation,
      predicateRef,
      verificationRef: 'commerce.customer-context.customer-price-group.verification:1',
    },
  };
};

/** Pricing reads these three; the owner evidence stays validated by the owner's own response schema. */
const resolutionImage = ({ effectiveAt: at, profile, resolution }: ReturnType<typeof ownerResponse>) => ({
  effectiveAt: at,
  profile,
  resolution,
});

describe('Pricing image of the Commerce Price Group resolution response', () => {
  it('leaves exactly the owner proof fields to the owner schema and keeps every resolution field', () => {
    const imageFields = fieldNames(PriceGroupAssignmentResolutionResponseSchema);
    const ownerFields = fieldNames(CustomerPriceGroupResolutionResponseSchema);

    expect(imageFields).toEqual(['effectiveAt', 'profile', 'resolution']);
    expect(ownerFields.filter((name) => !imageFields.includes(name))).toEqual([
      'completenessEvidence',
      'currentnessEvidence',
      'generation',
      'observedAt',
      'verificationReceipt',
    ]);
    expect(PriceGroupAssignmentResolutionSchema.members.map(fieldNames)).toEqual(
      CustomerPriceGroupResolutionSchema.members.map(fieldNames),
    );
  });

  it('decodes each owner resolution version for both profile kinds without losing a value', () => {
    for (const profile of [retailProfile, counterpartyProfile]) {
      for (const resolution of resolutions) {
        const response = ownerResponse(profile, resolution);

        expect(decodeStrict(CustomerPriceGroupResolutionResponseSchema, response)).toEqual(response);
        expect(decodeStrict(PriceGroupAssignmentResolutionResponseSchema, resolutionImage(response))).toEqual(
          resolutionImage(response),
        );
        // The Pricing port decodes the whole owner response with the default excess-property policy.
        expect(Schema.decodeUnknownSync(PriceGroupAssignmentResolutionResponseSchema)(response)).toEqual(
          resolutionImage(response),
        );
      }
    }
  });

  it('rejects the same incompatible versions as the owner', () => {
    const { compatibility: _compatibility, ...withoutCompatibility } = assigned;
    for (const resolution of [
      withoutCompatibility,
      { ...assigned, assignmentRevision: 0 },
      { ...assigned, compatibility: { ...compatibility, meaningFingerprint: 'not-a-digest' } },
      { ...assigned, compatibility: { ...compatibility, verifiedAt: '2026-01-01T00:00:00.000Z' } },
      { ...broken, reason: 'SUSPENDED' },
      { _tag: 'INCONSISTENT', currentAssignmentCount: 1 },
      { _tag: 'PENDING' },
    ]) {
      const response = ownerResponse(retailProfile, resolution);
      expect(accepts(CustomerPriceGroupResolutionResponseSchema, response)).toBe(false);
      expect(accepts(PriceGroupAssignmentResolutionResponseSchema, resolutionImage(response))).toBe(false);
    }
  });

  it('is stricter than the owner schema about referenced identifiers', () => {
    for (const resolution of [
      { ...broken, priceGroupRef: { ...priceGroupRef, moduleId: 'pricing.other' } },
      { ...broken, assignmentRef: { ...assignmentRef, resourceId: 'a'.repeat(161) } },
    ]) {
      const response = ownerResponse(retailProfile, resolution);
      expect(accepts(CustomerPriceGroupResolutionResponseSchema, response)).toBe(true);
      expect(accepts(PriceGroupAssignmentResolutionResponseSchema, resolutionImage(response))).toBe(false);
    }
  });
});
