/**
 * Pricing restates Commerce Customer Context contracts so that the two packages do not depend on each
 * other. Commerce stays the only issuer. There are two sets of images: the reading ones (Discount subject
 * proof, resolution request and response) and the complete ones retained in the fence sources. These tests
 * decode the same versions through the issuer schema and the images. Field names plus the listed boundary
 * cases are checked; this is not a proof that every constraint matches.
 */
import {
  PricingCustomerContextPurchaseFenceSourceSchema,
  PricingDiscountSubjectEvidenceSchema,
  PricingSetBackedMaterialEvidenceFenceSourceSchema,
} from '@app/pricing-contracts/domain/material-evidence';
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
import {
  PricingPurchaseContextSchema,
  PricingPurchaseContextVerificationEvidenceSchema,
  PricingPurchaseContextVerificationRequestSchema,
} from '../../shared/apis/pricing-purchase-context-verification.ts';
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
  verifiedScope: { channelId: 'B2C', legalEntityId: resourceId, marketId: 'market:cz', tenantId },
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

/** The reading image takes these three; the complete image retained by the fence carries the owner proof. */
const resolutionImage = ({ effectiveAt: at, profile, resolution }: ReturnType<typeof ownerResponse>) => ({
  effectiveAt: at,
  profile,
  resolution,
});

describe('Pricing image of the Commerce Price Group resolution response', () => {
  it('leaves exactly the owner proof fields out of the reading image and keeps every resolution field', () => {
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

type JsonRecord = Readonly<Record<string, Schema.Json>>;
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Json));

/** One variant per field path with only that field changed: removed, or set to `replacement`. */
const fieldVariants = (value: Schema.Json, replacement?: Schema.Json): (readonly [string, Schema.Json])[] => {
  if (!isRecord(value)) {
    return [];
  }
  const record: JsonRecord = value;
  return Object.entries(record).flatMap(([key, nested]) => {
    const rest = Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
    return [
      [key, replacement === undefined ? rest : { ...rest, [key]: replacement }] as const,
      ...fieldVariants(nested, replacement).map(
        ([path, changed]) => [`${key}.${path}`, { ...record, [key]: changed }] as const,
      ),
    ];
  });
};

const withoutScope = (evidence: JsonRecord) =>
  Object.fromEntries(Object.entries(evidence).filter(([name]) => name !== 'verifiedScope'));

/** An unknown path yields `null`, which every schema here rejects, so a misspelt path fails its test. */
const withValueAt = (value: Schema.Json, path: string, replacement: Schema.Json): Schema.Json =>
  new Map(fieldVariants(value, replacement)).get(path) ?? null;

const purchaseVersion = (
  subject: Schema.Json,
  actor: Schema.Json,
  subjectAuthority: Schema.Json,
  validTo: string | null = null,
) => ({
  evidence: subjectEvidence(subjectAuthority, validTo),
  request: {
    actor,
    operationTime: effectiveAt,
    purchasingContext: {
      channelId: 'B2C',
      contextRef: 'commerce.purchase-context:1',
      contextRevision: 'commerce.purchase-context:1:7',
      marketId: 'market:cz',
      sellingLegalEntityId: resourceId,
    },
    subject,
    tenantId,
  },
});
const customerActor = { kind: 'AUTHENTICATED_CUSTOMER', principalId: resourceId };
const guestVersion = purchaseVersion(guestSubject, { kind: 'GUEST' }, guestAuthority);
const retailVersion = purchaseVersion(profileSubject, customerActor, profileAuthority(profileSubject));
const purchaseVersions = [
  guestVersion,
  retailVersion,
  purchaseVersion(
    counterpartySubject,
    customerActor,
    profileAuthority(counterpartySubject),
    '2026-04-01T00:00:00.000Z',
  ),
];

const purchaseSource = (evidence: Schema.Json, request: Schema.Json) => ({
  verificationMaterial: { evidence, kind: 'CUSTOMER_CONTEXT_PURCHASE_AUTHORITY', request },
});
const imageAcceptsPurchase = (evidence: Schema.Json, request: Schema.Json): boolean =>
  accepts(PricingCustomerContextPurchaseFenceSourceSchema, purchaseSource(evidence, request));

describe('Pricing complete image of the Commerce purchase request and proof', () => {
  it('declares the owner fields, including the verified scope', () => {
    const image = PricingCustomerContextPurchaseFenceSourceSchema.fields.verificationMaterial.fields;
    const request = PricingPurchaseContextVerificationRequestSchema.fields;
    const evidence = PricingPurchaseContextVerificationEvidenceSchema.fields;

    expect(fieldNames(image.request)).toEqual(fieldNames(PricingPurchaseContextVerificationRequestSchema));
    expect(image.request.fields.actor.members.map(fieldNames)).toEqual(request.actor.members.map(fieldNames));
    expect(fieldNames(image.request.fields.purchasingContext)).toEqual(fieldNames(PricingPurchaseContextSchema));
    expect(fieldNames(image.evidence)).toEqual(fieldNames(PricingPurchaseContextVerificationEvidenceSchema));
    expect(fieldNames(image.evidence.fields.currentness)).toEqual(fieldNames(evidence.currentness));
    expect(fieldNames(image.evidence.fields.verifiedScope)).toEqual(fieldNames(evidence.verifiedScope));
    expect(image.evidence.fields.subjectAuthority.members.map(fieldNames)).toEqual(
      evidence.subjectAuthority.members.map(fieldNames),
    );
  });

  it('retains each owner-accepted version without losing or changing a value', () => {
    for (const { evidence, request } of purchaseVersions) {
      expect(decodeStrict(PricingPurchaseContextVerificationEvidenceSchema, evidence)).toEqual(evidence);
      expect(decodeStrict(PricingPurchaseContextVerificationRequestSchema, request)).toEqual(request);
      const source = purchaseSource(evidence, request);
      expect(decodeStrict(PricingCustomerContextPurchaseFenceSourceSchema, source)).toEqual(source);
    }
  });

  it('rejects, as the owner does, a version with any one field dropped', () => {
    for (const { evidence, request } of purchaseVersions) {
      expect(
        fieldVariants(evidence).filter(
          ([, changed]) =>
            accepts(PricingPurchaseContextVerificationEvidenceSchema, changed) ||
            imageAcceptsPurchase(changed, request),
        ),
      ).toEqual([]);
      expect(
        fieldVariants(request).filter(
          ([, changed]) =>
            accepts(PricingPurchaseContextVerificationRequestSchema, changed) ||
            imageAcceptsPurchase(evidence, changed),
        ),
      ).toEqual([]);
    }
  });
});

/** Reference lengths either side of the owner bound (300) and the image bound (1000). */
const referenceBounds = [
  { image: false, owner: false, reference: '' },
  { image: false, owner: false, reference: ' padded ' },
  { image: true, owner: true, reference: 'a'.repeat(300) },
  { image: true, owner: false, reference: 'a'.repeat(301) },
  { image: true, owner: false, reference: 'a'.repeat(1000) },
  { image: false, owner: false, reference: 'a'.repeat(1001) },
];

describe('Differences between the owner schemas and the Pricing images, for the owner verdict', () => {
  it('lets both proof images carry longer references than the owner accepts', () => {
    const shared = ['ownerRef', 'ownerRevisionRef', 'verificationRef', 'subjectAuthority.subjectAuthorityRevisionRef'];
    for (const { paths, version } of [
      {
        paths: [
          ...shared,
          'subjectAuthority.partyAuthorityRef',
          'subjectAuthority.partyAuthorityRevisionRef',
          'subjectAuthority.subjectAuthorityRef',
        ],
        version: retailVersion,
      },
      {
        paths: [...shared, 'subjectAuthority.guestEvidenceAuthorityRef', 'subjectAuthority.guestSessionAuthorityRef'],
        version: guestVersion,
      },
    ]) {
      for (const path of paths) {
        for (const { image, owner, reference } of referenceBounds) {
          const evidence = withValueAt(version.evidence, path, reference);
          expect({
            discount: isRecord(evidence) && accepts(PricingDiscountSubjectEvidenceSchema, withoutScope(evidence)),
            full: imageAcceptsPurchase(evidence, version.request),
            owner: accepts(PricingPurchaseContextVerificationEvidenceSchema, evidence),
            path,
          }).toEqual({ discount: image, full: image, owner, path });
        }
      }
    }
  });

  it('lets the request image carry longer context references than the owner accepts', () => {
    for (const path of ['purchasingContext.contextRef', 'purchasingContext.contextRevision']) {
      for (const { image, owner, reference } of referenceBounds) {
        const request = withValueAt(retailVersion.request, path, reference);
        expect({
          image: imageAcceptsPurchase(retailVersion.evidence, request),
          owner: accepts(PricingPurchaseContextVerificationRequestSchema, request),
          path,
        }).toEqual({ image, owner, path });
      }
    }
  });

  it('rejects scope values in the complete image that the owner accepts', () => {
    for (const [evidencePath, requestPath, value] of [
      ['verifiedScope.channelId', 'purchasingContext.channelId', 'channel:web'],
      ['verifiedScope.legalEntityId', 'purchasingContext.sellingLegalEntityId', 'legal-entity:1'],
      ['verifiedScope.marketId', 'purchasingContext.marketId', '*'],
    ] as const) {
      const evidence = withValueAt(retailVersion.evidence, evidencePath, value);
      const request = withValueAt(retailVersion.request, requestPath, value);

      expect(accepts(PricingPurchaseContextVerificationEvidenceSchema, evidence)).toBe(true);
      expect(accepts(PricingPurchaseContextVerificationRequestSchema, request)).toBe(true);
      expect(imageAcceptsPurchase(evidence, retailVersion.request)).toBe(false);
      expect(imageAcceptsPurchase(retailVersion.evidence, request)).toBe(false);
    }
  });

  it('rejects subject values in both images that the owner accepts', () => {
    const untrimmedGuest = { ...guestSubject, guestSessionRef: ' guest-session:1 ' };
    const mixedKinds = { ...profileSubject, profileRef: counterpartySubject.profileRef };
    for (const version of [
      purchaseVersion(untrimmedGuest, { kind: 'GUEST' }, { ...guestAuthority, subject: untrimmedGuest }),
      purchaseVersion(mixedKinds, customerActor, { ...profileAuthority(profileSubject), subject: mixedKinds }),
    ]) {
      expect(accepts(PricingPurchaseContextVerificationEvidenceSchema, version.evidence)).toBe(true);
      expect(accepts(PricingPurchaseContextVerificationRequestSchema, version.request)).toBe(true);
      expect(accepts(PricingDiscountSubjectEvidenceSchema, withoutVerifiedScope(version.evidence))).toBe(false);
      expect(imageAcceptsPurchase(version.evidence, guestVersion.request)).toBe(false);
      expect(imageAcceptsPurchase(guestVersion.evidence, version.request)).toBe(false);
    }
  });
});

const basis = {
  catalogSelection: {
    productRef: { moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product', tenantId },
    variantRef: { moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.variant', tenantId },
  },
  commercialScope: { channelId: 'B2C', marketId: 'market:cz', sellingLegalEntityId: resourceId },
  currencyCode: 'CZK',
  unitBasis: {
    quantity: '1',
    unitRef: { moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product-unit', tenantId },
  },
};
const ownerScope = {
  ownerModuleId: 'commerce.customer-context',
  ownerRootRef: resourceId,
  predicateRef: 'predicate:1',
  tenantId,
};
const assignmentRequest = { authorizationSubject: { kind: 'RETAIL' }, effectiveAt, profile: retailProfile };

/** Everything but `response` is fixed Pricing material that the fence source requires around it. */
const groupSource = (response: Schema.Json) => ({
  sourceEvidence: {
    _tag: 'VERIFIED_ABSENT',
    completeness: {
      completenessEvidence: {
        observedAt,
        ownerRevision: generation,
        scope: { kind: 'EXACT_PREDICATE', predicateRef: ownerScope.predicateRef },
      },
      family: 'COMMERCIAL_CONTEXT',
      ownerScope,
      ownerSetRevisionRef: generation,
      temporal: {
        effectiveAt,
        evaluatedAt: effectiveAt,
        evaluationMode: 'CURRENT_AT_OWNER_EVALUATION',
        observedAt,
        requestedAt: effectiveAt,
      },
      verification: { kind: 'OWNER_VERIFIABLE_OPAQUE_REFERENCE', verificationRef: 'verification:1' },
    },
    request: { effectiveAt, family: 'COMMERCIAL_CONTEXT', ownerScope, requestedAt: effectiveAt },
  },
  verificationMaterial: {
    input: { assignmentRequest, basis },
    interpretation: {
      _tag: 'NONE',
      assignmentResolution: { _tag: 'NONE' },
      basis,
      discountAudience: { kind: 'NONE' },
      priceSelector: { kind: 'NO_GROUP' },
    },
    kind: 'CUSTOMER_CONTEXT_GROUP_AUTHORITY',
    request: assignmentRequest,
    response,
  },
});
const imageAcceptsGroup = (response: Schema.Json): boolean =>
  accepts(PricingSetBackedMaterialEvidenceFenceSourceSchema, groupSource(response));

const boundedResponse = () => {
  const response = ownerResponse(retailProfile, assigned);
  return {
    ...response,
    completenessEvidence: { ...response.completenessEvidence, nextApplicabilityBoundary: '2026-04-01T00:00:00.000Z' },
  };
};

describe('Pricing complete image of the Commerce Price Group resolution response', () => {
  it('declares the owner fields', () => {
    // Tuple position of the Customer Context Price Group authority; another member has no `response` of this shape.
    const image = PricingSetBackedMaterialEvidenceFenceSourceSchema.fields.verificationMaterial.members[9].fields;
    const owner = CustomerPriceGroupResolutionResponseSchema.fields;

    expect(image.kind.literal).toBe('CUSTOMER_CONTEXT_GROUP_AUTHORITY');
    expect(fieldNames(image.response)).toEqual(fieldNames(CustomerPriceGroupResolutionResponseSchema));
    expect(fieldNames(image.response.fields.currentnessEvidence)).toEqual(fieldNames(owner.currentnessEvidence));
    expect(fieldNames(image.response.fields.verificationReceipt)).toEqual(fieldNames(owner.verificationReceipt));
  });

  it('retains each owner response version without losing or changing a value', () => {
    for (const response of [
      boundedResponse(),
      ...[retailProfile, counterpartyProfile].flatMap((profile) =>
        resolutions.map((resolution) => ownerResponse(profile, resolution)),
      ),
    ]) {
      expect(decodeStrict(CustomerPriceGroupResolutionResponseSchema, response)).toEqual(response);
      const source = groupSource(response);
      expect(decodeStrict(PricingSetBackedMaterialEvidenceFenceSourceSchema, source)).toEqual(source);
    }
  });

  it('rejects, as the owner does, a version with any one required field dropped', () => {
    expect(
      fieldVariants(ownerResponse(retailProfile, assigned)).filter(
        ([, changed]) => accepts(CustomerPriceGroupResolutionResponseSchema, changed) || imageAcceptsGroup(changed),
      ),
    ).toEqual([]);
  });

  it('restates fewer cross-field rules than the owner response schema, for the owner verdict', () => {
    const response = ownerResponse(retailProfile, assigned);
    for (const [path, value] of [
      ['currentnessEvidence.evaluatedAt', '2026-02-14T00:00:00.000Z'],
      ['verificationReceipt.issuedAt', '2026-03-02T00:00:00.000Z'],
    ] as const) {
      const changed = withValueAt(response, path, value);

      expect(accepts(CustomerPriceGroupResolutionResponseSchema, changed)).toBe(false);
      expect(imageAcceptsGroup(changed)).toBe(true);
    }
  });
});
