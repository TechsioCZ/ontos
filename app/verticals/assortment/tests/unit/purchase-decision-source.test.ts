import { expect, it } from 'effect-rstest';
import { Context, DateTime, Effect, Schema } from 'effect';

import { adaptCommerceCustomerGroupMemberships } from '../../src/adapters/commerce-customer-group-memberships.ts';
import { AssortmentConsumerDecisionEvidenceReferenceSchema } from '../../shared/domain/consumer-evidence.ts';
import {
  AssortmentCandidateSchema,
  AssortmentCatalogSelectionSchema,
  AssortmentDecisionSubjectSchema,
  AssortmentDependencyFailureError,
  AssortmentOwnerModuleIdSchema,
  AssortmentOwnerResourceRefSchema,
  AssortmentTrustedCommerceContextSchema,
} from '../../shared/domain/decision-contracts.ts';
import type { AssortmentCandidate, AssortmentDecisionSubject } from '../../shared/domain/decision-contracts.ts';
import {
  ASSORTMENT_ORDINARY_CANDIDATE_SET,
  AssortmentCompleteDecisionSetV1Schema,
  AssortmentCompleteOrdinaryCandidateSetV1Schema,
} from '../../shared/domain/decision-set-query.ts';
import type {
  AssortmentApplicableBoundaryQueryV1,
  AssortmentOrdinaryCandidateQueryV1,
} from '../../shared/domain/decision-set-query.ts';
import {
  AssortmentPurchaseEvaluationRequestSchema,
  makeAssortmentDecisionEvaluation,
} from '../../shared/domain/ports/decision-evaluation.ts';
import type { AssortmentDecisionEvidenceStore } from '../../shared/domain/ports/decision-evaluation.ts';
import {
  AssortmentCatalogSelectionResolutionSchema,
  AssortmentCommerceMembershipPredicate,
  AssortmentOwnerEvidence,
  AssortmentSetCompositionResolutionSchema,
  makeUnavailableAssortmentOwnerEvidencePort,
} from '../../shared/domain/ports/owner-evidence.ts';
import type { AssortmentOwnerEvidencePort } from '../../shared/domain/ports/owner-evidence.ts';
import {
  AssortmentPurchaseDecisionSets,
  makeAssortmentPurchaseDecisionSource,
} from '../../src/services/purchase-decision-source.ts';
import { verifyPurchaseDecisionEvidence } from '../../src/services/purchase-evidence-verification.ts';

const tenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a11';
const sellerId = '10000000-0000-4000-8000-000000000001';
const otherSellerId = '10000000-0000-4000-8000-000000000002';
const operationTime = '2026-09-22T10:00:00.000Z';

const ref = (moduleId: string, resourceType: string, resourceId: string) =>
  Schema.decodeUnknownSync(AssortmentOwnerResourceRefSchema)({ moduleId, resourceId, resourceType, tenantId });

const catalogRef = (resourceType: string, resourceId: string) => ref('catalog.owner', resourceType, resourceId);
const channelRef = ref('commerce.channel', 'commerce.channel', 'web');
const sellingLegalEntityRef = ref('commerce.legal-entity', 'commerce.legal-entity', sellerId);
const productRef = catalogRef('catalog.product', 'product-1');
const retailProfileRef = ref(
  'commerce.customer-context',
  'commerce.customer-context.retail-customer-profile',
  '20000000-0000-4000-8000-000000000001',
);
const counterpartyRef = ref('party.registry', 'party.registry.counterparty', '20000000-0000-4000-8000-000000000002');
const groupRef = ref(
  'commerce.customer-context',
  'commerce.customer-context.customer-group',
  '30000000-0000-4000-8000-000000000001',
);
const membershipRef = ref(
  'commerce.customer-context',
  'commerce.customer-context.customer-group-membership',
  '40000000-0000-4000-8000-000000000001',
);

const trustedContextRef = ref('commerce.gateway', 'commerce.gateway.trusted-context', 'context-1');
const trustedContext = (legalEntityId = sellerId) =>
  Schema.decodeUnknownSync(AssortmentTrustedCommerceContextSchema)({
    channelRef,
    operationTime,
    sellingLegalEntityRef: ref('commerce.legal-entity', 'commerce.legal-entity', legalEntityId),
    tenantId,
  });

const subjectOf = (value: typeof AssortmentDecisionSubjectSchema.Encoded): AssortmentDecisionSubject =>
  Schema.decodeUnknownSync(Schema.toType(AssortmentDecisionSubjectSchema))(value);
const guestSubject = subjectOf({
  guestEvidence: {
    evidenceRef: ref('commerce.assortment', 'commerce.assortment.guest-browse-context', 'guest-1'),
    ownerModuleId: 'commerce.assortment',
  },
  kind: 'GUEST_PURCHASE_CONTEXT',
});
const retailPurchasing = { kind: 'RETAIL_CUSTOMER_PROFILE', profileRef: retailProfileRef } as const;
const counterpartyPurchasing = { counterpartyRef, kind: 'COUNTERPARTY' } as const;
const retailSubject = subjectOf({ kind: 'IDENTIFIED', subject: retailPurchasing });
const counterpartySubject = subjectOf({ kind: 'IDENTIFIED', subject: counterpartyPurchasing });

const atomic = (variantId: string) =>
  Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
    configuration: { kind: 'NONE' },
    productRef,
    variantKind: 'ATOMIC',
    variantRef: catalogRef('catalog.variant', variantId),
  });
const compositionRevision = (revision: string) => ({
  ownerModuleId: 'catalog.owner' as const,
  revision,
  sourceRef: catalogRef('catalog.set-composition-revision', revision),
});
const setSelection = (revision = 'composition-r1') =>
  Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
    configuration: { kind: 'NONE' },
    productRef,
    setCompositionRevision: compositionRevision(revision),
    variantKind: 'SET',
    variantRef: catalogRef('catalog.variant', 'set-variant'),
  });
const component = (variantId: string) => ({ catalogSelection: atomic(variantId), role: 'REQUIRED_COMPONENT' as const });
const setComposition = (revision = 'composition-r1') => ({
  requiredComponents: [component('component-a'), component('component-b')],
  setCompositionRevision: compositionRevision(revision),
});

type Audience =
  | { readonly kind: 'SHARED' }
  | { readonly groupRef: typeof groupRef; readonly kind: 'COMMERCE_CUSTOMER_GROUP' }
  | { readonly kind: 'SUBJECT'; readonly subject: typeof counterpartyPurchasing | typeof retailPurchasing };
const sharedAudience: Audience = { kind: 'SHARED' };
const groupAudience: Audience = { groupRef, kind: 'COMMERCE_CUSTOMER_GROUP' };
const counterpartyAudience: Audience = { kind: 'SUBJECT', subject: counterpartyPurchasing };

let counter = 0;
const candidate = (
  variantId: string | undefined,
  effect: 'ALLOW' | 'DENY',
  audience: Audience = sharedAudience,
): AssortmentCandidate => {
  counter += 1;
  return Schema.decodeUnknownSync(AssortmentCandidateSchema)({
    audience,
    bindingRef: ref('commerce.assortment', 'commerce.assortment.applicability-binding', `binding-${counter}`),
    commercialScope: { channelRef, sellingLegalEntityRef },
    decisionPurpose: 'PURCHASE',
    effect,
    ruleRevision: {
      ownerModuleId: 'commerce.assortment',
      revision: `r${counter}`,
      sourceRef: ref('commerce.assortment', 'commerce.assortment.rule-revision', `revision-${counter}`),
    },
    selector:
      variantId === undefined
        ? { kind: 'ALL' }
        : { kind: 'VARIANT', variantRef: catalogRef('catalog.variant', variantId) },
  });
};

const proof = (resourceId: string) => ({
  evidenceRef: ref('commerce.assortment', 'commerce.assortment.decision-set', resourceId),
  ownerModuleId: 'commerce.assortment',
});

interface Fixture {
  readonly boundaries?: readonly unknown[];
  /** Candidates by selected variant; a variant without an entry has an empty, complete set. */
  readonly candidates: Readonly<Record<string, readonly AssortmentCandidate[]>>;
  readonly legalEntityId?: string;
  readonly memberships?: boolean;
  readonly ownerEvidence?: Partial<AssortmentOwnerEvidencePort>;
  /** The proof id of the n-th read of any set; lets a test change a proof between two reads. */
  readonly proofOf?: (read: number) => string;
}

const membershipPort = (outage = false, stale = false, memberOf = groupRef) => {
  const profile = { profileKind: 'RETAIL' as const, profileRef: retailProfileRef };
  const digest = 'a'.repeat(64);
  return adaptCommerceCustomerGroupMemberships({
    observe: () =>
      outage
        ? Effect.fail('customer context is down')
        : Effect.succeed({
            asOf: operationTime,
            legalEntityId: sellerId,
            memberships: [
              {
                assignedAt: '2026-01-01T00:00:00.000Z',
                assignmentReason: 'fixture',
                effectiveFrom: '2026-01-01T00:00:00.000Z',
                effectiveTo: null,
                groupRef: memberOf,
                membershipRef,
                profile,
                removal: null,
                revision: 3,
                state: 'VALID' as const,
              },
            ],
            predicateRef: AssortmentCommerceMembershipPredicate,
            profile,
            proof: { complete: true, digestAlgorithm: 'SHA-256', itemCount: 1, membershipSetSha256: digest },
          }),
    requestCorrelation: 'purchase-source-test',
    trustedLegalEntityId: sellerId,
    trustedTenantId: tenantId,
    verify: () =>
      Effect.succeed({
        asOf: operationTime,
        itemCount: 1,
        legalEntityId: sellerId,
        membershipSetSha256: digest,
        predicateRef: AssortmentCommerceMembershipPredicate,
        profile,
        status: stale ? ('STALE' as const) : ('CURRENT' as const),
      }),
  });
};

const dependencyFailure = () =>
  new AssortmentDependencyFailureError({
    code: 'DEPENDENCY_FAILURE',
    ownerModuleId: AssortmentOwnerModuleIdSchema.make('commerce.customer-context'),
    retryable: true,
    safeReasonCode: 'DEPENDENCY_UNAVAILABLE',
  });

const catalogStates = (selection: ReturnType<typeof atomic>) =>
  Schema.decodeUnknownSync(AssortmentCatalogSelectionResolutionSchema)({
    selection,
    source: {
      evidenceRef: catalogRef('catalog.selection-evidence', 'evidence-selection'),
      ownerModuleId: 'catalog.owner',
    },
  });

const harness = (fixture: Fixture, subject: AssortmentDecisionSubject) => {
  const ordinaryQueries: AssortmentOrdinaryCandidateQueryV1[] = [];
  const boundaryQueries: AssortmentApplicableBoundaryQueryV1[] = [];
  let reads = 0;
  const proofOf = fixture.proofOf ?? (() => 'proof-1');
  const sets = AssortmentPurchaseDecisionSets.of({
    boundaries: (query) => {
      boundaryQueries.push(query);
      reads += 1;
      const set = Schema.decodeUnknownSync(Schema.toType(AssortmentCompleteDecisionSetV1Schema))({
        boundaries: fixture.boundaries ?? [],
        completeness: {
          evidence: {
            predicate: 'all current Closed Assortment Boundaries for this exact decision',
            proof: proof(`boundary-${proofOf(reads)}`),
            scope: 'commerce.assortment.applicable-boundaries',
            state: 'COMPLETE',
          },
          scope: {
            commercialScope: { channelRef, sellingLegalEntityRef },
            decisionPurpose: 'PURCHASE',
            kind: 'APPLICABLE_CLOSED_BOUNDARIES',
            operationTime: query.operationTime,
            subject: query.subject,
            tenantId,
          },
        },
        kind: 'COMPLETE_BOUNDARY_SET',
        query,
        version: 1,
      });
      return set.kind === 'COMPLETE_BOUNDARY_SET' ? Effect.succeed(set) : Effect.fail(dependencyFailure());
    },
    candidates: (query) => {
      ordinaryQueries.push(query);
      reads += 1;
      const variantId = query.target.kind === 'CATALOG_SELECTION' ? query.target.selection.variantRef.resourceId : '';
      const rows = fixture.candidates[variantId] ?? [];
      return Effect.succeed(
        Schema.decodeUnknownSync(Schema.toType(AssortmentCompleteOrdinaryCandidateSetV1Schema))({
          candidates: rows,
          completeness: {
            evidence: {
              ...ASSORTMENT_ORDINARY_CANDIDATE_SET,
              proof: proof(`ordinary-${proofOf(reads)}`),
              state: 'COMPLETE',
            },
            scope: {
              commercialScope: { channelRef, sellingLegalEntityRef },
              decisionPurpose: 'PURCHASE',
              kind: 'ORDINARY_CANDIDATES',
              operationTime: query.operationTime,
              subject: query.subject,
              target: query.target,
              tenantId,
            },
          },
          factCurrentness: rows.flatMap((row) =>
            [row.bindingRef, row.ruleRevision.sourceRef].map((factRef) => ({
              factRef,
              proof: proof(`fact-${factRef.resourceId}`),
              state: 'CURRENT' as const,
            })),
          ),
          kind: 'COMPLETE_ORDINARY_CANDIDATE_SET',
          query,
          version: 1,
        }),
      );
    },
  });
  const ownerEvidence: AssortmentOwnerEvidencePort = {
    ...makeUnavailableAssortmentOwnerEvidencePort(),
    resolveCatalogSelection: ({ selection }) => Effect.succeed(catalogStates(selection)),
    resolveCategoryClassification: () => Effect.fail(dependencyFailure()),
    resolveGuestPurchaseContext: () =>
      subject.kind === 'GUEST_PURCHASE_CONTEXT' ? Effect.succeed(subject) : Effect.fail(dependencyFailure()),
    resolveSetComposition: () =>
      Effect.succeed(
        Schema.decodeUnknownSync(AssortmentSetCompositionResolutionSchema)({
          composition: setComposition(),
          source: {
            evidenceRef: catalogRef('catalog.set-composition-evidence', 'evidence-composition-r1'),
            ownerModuleId: 'catalog.owner',
            sourceRevision: compositionRevision('composition-r1'),
          },
        }),
      ),
    resolveSubject: () => Effect.succeed(subject),
    resolveTrustedCommerceContext: () => Effect.succeed(trustedContext(fixture.legalEntityId)),
    verifyFactCurrentness: () => Effect.fail(dependencyFailure()),
    verifySetCompleteness: () => Effect.fail(dependencyFailure()),
  };
  if (fixture.memberships !== false) {
    Object.assign(ownerEvidence, membershipPort());
  }
  Object.assign(ownerEvidence, fixture.ownerEvidence);
  const environment = Context.make(AssortmentOwnerEvidence, ownerEvidence).pipe(
    Context.add(AssortmentPurchaseDecisionSets, sets),
  );
  const persisted: Parameters<AssortmentDecisionEvidenceStore['persist']>[0][] = [];
  const evidenceStore: AssortmentDecisionEvidenceStore = {
    persist: (input) => {
      persisted.push(input);
      return Effect.succeed(
        Schema.decodeUnknownSync(AssortmentConsumerDecisionEvidenceReferenceSchema)({
          evidenceRef: {
            moduleId: 'commerce.assortment',
            resourceId: `${String(persisted.length).padStart(8, '0')}-0000-4000-8000-000000000000`,
            resourceType: 'commerce.assortment.decision-evidence',
            tenantId,
          },
          ownerModuleId: 'commerce.assortment',
        }),
      );
    },
  };
  const evaluation = makeAssortmentDecisionEvaluation({
    evidenceStore,
    source: makeAssortmentPurchaseDecisionSource(environment),
  });
  const scope = { correlationId: 'correlation-1', legalEntityId: sellerId, principalId: 'principal-1', tenantId };
  const evaluate = (
    constituentSelection: ReturnType<typeof atomic>,
    withComposition?: ReturnType<typeof setComposition>,
  ) => {
    const base = {
      constituent: { catalogSelection: constituentSelection, role: 'TOP_LEVEL' },
      decisionPurpose: 'PURCHASE',
      subject,
      trustedContextRef,
    } as const;
    const request = withComposition === undefined ? base : { ...base, setComposition: withComposition };
    return evaluation.evaluatePurchase(
      Schema.decodeUnknownSync(AssortmentPurchaseEvaluationRequestSchema)(request),
      scope,
    );
  };
  return { boundaryQueries, environment, evaluate, ordinaryQueries, persisted };
};

const otherGroupRef = ref(
  'commerce.customer-context',
  'commerce.customer-context.customer-group',
  '30000000-0000-4000-8000-000000000002',
);
const otherGroupAudience: Audience = { groupRef: otherGroupRef, kind: 'COMMERCE_CUSTOMER_GROUP' };

const allow = (variantId: string, audience: Audience = sharedAudience) => candidate(variantId, 'ALLOW', audience);

it.effect('decides PURCHASE for a Guest, a Retail Customer and a Counterparty Buyer from their own rules', () =>
  Effect.gen(function* threePaths() {
    const variant = 'variant-1';
    const guest = harness({ candidates: { [variant]: [allow(variant)] } }, guestSubject);
    expect((yield* guest.evaluate(atomic(variant))).decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
    expect(guest.boundaryQueries).toHaveLength(0);

    const retail = harness({ candidates: { [variant]: [candidate(variant, 'ALLOW', groupAudience)] } }, retailSubject);
    const retailResult = yield* retail.evaluate(atomic(variant));
    expect(retailResult.decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
    expect(retailResult.consumerEvidence?.subject).toEqual(retailSubject);
    expect(retail.boundaryQueries.length).toBeGreaterThan(0);

    const counterparty = harness(
      {
        candidates: {
          [variant]: [allow(variant, counterpartyAudience)],
        },
      },
      counterpartySubject,
    );
    expect((yield* counterparty.evaluate(atomic(variant))).decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
  }),
);

it.effect('keeps a known denial apart from not being able to decide', () =>
  Effect.gen(function* denialVersusUnknown() {
    const variant = 'variant-1';
    const denied = harness({ candidates: { [variant]: [candidate(variant, 'DENY')] } }, guestSubject);
    expect((yield* denied.evaluate(atomic(variant))).decision).toEqual({
      outcome: 'INELIGIBLE',
      retryable: false,
      safeReasonCode: 'RULE_DENIED',
    });

    // No rule at all is Missing Configuration: nothing is purchasable, nothing is denied, nothing is recorded.
    const missing = harness({ candidates: {} }, guestSubject);
    expect((yield* missing.evaluate(atomic(variant))).decision).toEqual({
      outcome: 'INDETERMINATE',
      retryable: false,
      safeReasonCode: 'MISSING_CONFIGURATION',
    });
    expect(missing.persisted).toHaveLength(0);

    const conflicting = harness(
      { candidates: { [variant]: [candidate(variant, 'ALLOW'), candidate(variant, 'DENY')] } },
      guestSubject,
    );
    expect((yield* conflicting.evaluate(atomic(variant))).decision).toEqual({
      outcome: 'INDETERMINATE',
      retryable: false,
      safeReasonCode: 'CONFIGURATION_CONFLICT',
    });
    expect(conflicting.persisted).toHaveLength(0);
  }),
);

it.effect('answers INDETERMINATE, never ELIGIBLE, when a required owner cannot answer', () =>
  Effect.gen(function* outage() {
    const variant = 'variant-1';
    const group = candidate(variant, 'ALLOW', groupAudience);
    const down = harness({ candidates: { [variant]: [group] }, ownerEvidence: membershipPort(true) }, retailSubject);
    expect((yield* down.evaluate(atomic(variant))).decision).toEqual({
      outcome: 'INDETERMINATE',
      retryable: true,
      safeReasonCode: 'DEPENDENCY_UNAVAILABLE',
    });
    expect(down.persisted).toHaveLength(0);

    // The Membership set changed between reading it and verifying it: the attempt is discarded, then exhausted.
    const stale = harness(
      { candidates: { [variant]: [group] }, ownerEvidence: membershipPort(false, true) },
      retailSubject,
    );
    expect((yield* stale.evaluate(atomic(variant))).decision).toEqual({
      outcome: 'INDETERMINATE',
      retryable: false,
      safeReasonCode: 'RETRY_EXHAUSTED',
    });
    expect(stale.persisted).toHaveLength(0);

    // The Candidate set changed under the attempt on every read.
    const moving = harness(
      { candidates: { [variant]: [allow(variant)] }, proofOf: (read) => `proof-${read}` },
      guestSubject,
    );
    expect((yield* moving.evaluate(atomic(variant))).decision).toEqual({
      outcome: 'INDETERMINATE',
      retryable: false,
      safeReasonCode: 'RETRY_EXHAUSTED',
    });
  }),
);

// OPEN (#1952): this proves only that a subject whose owner states something other than the asked one is refused. It does
// not prove the caller is entitled to act as the subject; that needs the #703 port to carry the authenticated principal.
it.effect('rejects a subject whose owner states another one, and a trusted context of another seller', () =>
  Effect.gen(function* foreign() {
    const variant = 'variant-1';
    const otherProfile = subjectOf({
      kind: 'IDENTIFIED',
      subject: {
        kind: 'RETAIL_CUSTOMER_PROFILE',
        profileRef: ref(
          'commerce.customer-context',
          'commerce.customer-context.retail-customer-profile',
          '20000000-0000-4000-8000-0000000000ff',
        ),
      },
    });
    const foreignSubject = harness(
      {
        candidates: { [variant]: [allow(variant)] },
        ownerEvidence: { resolveSubject: () => Effect.succeed(otherProfile) },
      },
      retailSubject,
    );
    expect((yield* foreignSubject.evaluate(atomic(variant))).decision).toMatchObject({ outcome: 'INDETERMINATE' });
    expect(foreignSubject.persisted).toHaveLength(0);

    const otherSeller = harness(
      { candidates: { [variant]: [allow(variant)] }, legalEntityId: otherSellerId },
      guestSubject,
    );
    expect((yield* otherSeller.evaluate(atomic(variant))).decision).toMatchObject({ outcome: 'INDETERMINATE' });
    expect(otherSeller.persisted).toHaveLength(0);
  }),
);

it.effect('does not let a rule of another selection decide this one', () =>
  Effect.gen(function* otherSelection() {
    const harnessForOther = harness({ candidates: { 'variant-1': [allow('variant-2')] } }, guestSubject);
    // The reader would not select it; even offered, the VARIANT selector does not match the exact selection.
    expect((yield* harnessForOther.evaluate(atomic('variant-1'))).decision).toMatchObject({
      outcome: 'INDETERMINATE',
      safeReasonCode: 'MISSING_CONFIGURATION',
    });
  }),
);

const boundaryOf = (admitted: string, id: string) => ({
  admissionSet: [{ kind: 'VARIANT', variantRef: catalogRef('catalog.variant', admitted) }],
  boundaryRef: ref('commerce.assortment', 'commerce.assortment.closed-assortment-boundary', id),
  commercialScope: { channelRef, sellingLegalEntityRef },
  decisionPurpose: 'PURCHASE',
  effectiveFrom: DateTime.makeUnsafe('2026-01-01T00:00:00.000Z'),
  subject: counterpartyPurchasing,
});

it.effect('excludes an admitted-set miss through the Closed Assortment Boundary of an identified subject', () =>
  Effect.gen(function* boundary() {
    const variant = 'variant-1';
    const excluded = harness(
      {
        boundaries: [boundaryOf('other-variant', 'boundary-1')],
        candidates: { [variant]: [allow(variant)] },
      },
      counterpartySubject,
    );
    const result = yield* excluded.evaluate(atomic(variant));
    expect(result.decision).toEqual({ outcome: 'INELIGIBLE', retryable: false, safeReasonCode: 'BOUNDARY_EXCLUDED' });
    // Only the Boundary decided: no Candidate was read for it.
    expect(excluded.ordinaryQueries).toHaveLength(0);

    const admitted = harness(
      { boundaries: [boundaryOf(variant, 'boundary-1')], candidates: { [variant]: [allow(variant)] } },
      counterpartySubject,
    );
    expect((yield* admitted.evaluate(atomic(variant))).decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
  }),
);

it.effect('composes a Set from the Set itself and every required component in one context', () =>
  Effect.gen(function* composed() {
    const setVariant = 'set-variant';
    const allEligible = harness(
      {
        candidates: {
          'component-a': [allow('component-a')],
          'component-b': [allow('component-b')],
          [setVariant]: [allow(setVariant)],
        },
      },
      guestSubject,
    );
    const eligible = yield* allEligible.evaluate(setSelection(), setComposition());
    expect(eligible.decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
    expect(eligible.consumerEvidence?.evaluatedConstituents).toHaveLength(3);
    // Every constituent was asked in the very same subject and context.
    expect(new Set(allEligible.ordinaryQueries.map((query) => JSON.stringify(query.subject))).size).toBe(1);
    expect(new Set(allEligible.ordinaryQueries.map((query) => DateTime.toEpochMillis(query.operationTime))).size).toBe(
      1,
    );

    const componentDenied = harness(
      {
        candidates: {
          'component-a': [allow('component-a')],
          'component-b': [candidate('component-b', 'DENY')],
          [setVariant]: [allow(setVariant)],
        },
      },
      guestSubject,
    );
    const denied = yield* componentDenied.evaluate(setSelection(), setComposition());
    expect(denied.decision).toMatchObject({ outcome: 'INELIGIBLE' });
    const deniedConstituents = denied.consumerEvidence?.evaluatedConstituents ?? [];
    expect(deniedConstituents.some((item) => item.outcome === 'INELIGIBLE')).toBe(true);
    // Nothing is fabricated for a constituent the owner did not evaluate.
    expect(deniedConstituents.length).toBeLessThanOrEqual(3);

    const setDenied = harness(
      {
        candidates: {
          'component-a': [allow('component-a')],
          'component-b': [allow('component-b')],
          [setVariant]: [candidate(setVariant, 'DENY')],
        },
      },
      guestSubject,
    );
    expect((yield* setDenied.evaluate(setSelection(), setComposition())).decision).toMatchObject({
      outcome: 'INELIGIBLE',
    });

    // A refused component decides the Set INELIGIBLE even when a sibling the owner evaluated before it is undecided.
    const refusedAfterUndecided = harness(
      {
        candidates: { 'component-b': [candidate('component-b', 'DENY')], [setVariant]: [allow(setVariant)] },
      },
      guestSubject,
    );
    const refused = yield* refusedAfterUndecided.evaluate(setSelection(), setComposition());
    expect(refused.decision).toMatchObject({ outcome: 'INELIGIBLE' });
    expect(refused.consumerEvidence?.composedOutcome).toBe('INELIGIBLE');
    expect(refused.consumerEvidence?.evaluatedConstituents.some((item) => item.outcome === 'INELIGIBLE')).toBe(true);

    const topUndecided = harness({ candidates: { 'component-a': [candidate('component-a', 'DENY')] } }, guestSubject);
    const undecidedTop = yield* topUndecided.evaluate(setSelection(), setComposition());
    expect(undecidedTop.decision).toMatchObject({ outcome: 'INELIGIBLE' });

    const componentUnknown = harness(
      {
        candidates: { 'component-a': [allow('component-a')], [setVariant]: [allow(setVariant)] },
      },
      guestSubject,
    );
    const unknown = yield* componentUnknown.evaluate(setSelection(), setComposition());
    expect(unknown.decision).toMatchObject({ outcome: 'INDETERMINATE' });
    expect(unknown.consumerEvidence).toBeUndefined();
    expect(componentUnknown.persisted).toHaveLength(0);
  }),
);

it.effect('does not accept a Set composition other than the one its owner pins', () =>
  Effect.gen(function* otherComposition() {
    const setVariant = 'set-variant';
    const source = harness(
      {
        candidates: {
          'component-a': [allow('component-a')],
          'component-b': [allow('component-b')],
          [setVariant]: [allow(setVariant)],
        },
      },
      guestSubject,
    );
    // The caller presents revision 2, the owner's pinned composition is revision 1.
    const stale = yield* source.evaluate(setSelection('composition-r2'), setComposition('composition-r2'));
    expect(stale.decision).toMatchObject({ outcome: 'INDETERMINATE' });
    expect(source.persisted).toHaveLength(0);
  }),
);

it.effect('stays fail-closed while the owners that issue the context and the subject cannot be asked', () =>
  Effect.gen(function* failClosed() {
    const variant = 'variant-1';
    const unasked = harness(
      {
        candidates: { [variant]: [allow(variant)] },
        ownerEvidence: makeUnavailableAssortmentOwnerEvidencePort(),
      },
      retailSubject,
    );
    expect((yield* unasked.evaluate(atomic(variant))).decision).toEqual({
      outcome: 'INDETERMINATE',
      retryable: true,
      safeReasonCode: 'DEPENDENCY_UNAVAILABLE',
    });
    // not even a Candidate set was read, and nothing was recorded
    expect(unasked.ordinaryQueries).toHaveLength(0);
    expect(unasked.persisted).toHaveLength(0);
  }),
);

it.effect('keeps the membership proof when a group rule was possible but did not match', () =>
  Effect.gen(function* unmatchedGroupRule() {
    const variant = 'variant-1';
    // SHARED ALLOW plus DENY for a group the customer is not in: ELIGIBLE, and the customer's memberships are proven.
    const rules = { [variant]: [allow(variant), candidate(variant, 'DENY', otherGroupAudience)] };
    const settled = harness({ candidates: rules }, retailSubject);
    const result = yield* settled.evaluate(atomic(variant));
    expect(result.decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
    const recorded = JSON.stringify(settled.persisted);
    expect(recorded).toContain(AssortmentCommerceMembershipPredicate);

    // The membership set changed before publication: the proof is re-asked, so the attempt is discarded.
    const changing = harness({ candidates: rules, ownerEvidence: membershipPort(false, true) }, retailSubject);
    expect((yield* changing.evaluate(atomic(variant))).decision).toEqual({
      outcome: 'INDETERMINATE',
      retryable: false,
      safeReasonCode: 'RETRY_EXHAUSTED',
    });
    expect(changing.persisted).toHaveLength(0);
  }),
);

it.effect('decides only the Selection Catalog confirms: no other Product rules, no Set as atomic', () =>
  Effect.gen(function* confirmedSelection() {
    const otherProduct = catalogRef('catalog.product', 'product-2');
    const catalogSays = (stated: ReturnType<typeof atomic>) => ({
      resolveCatalogSelection: () => Effect.succeed(catalogStates(stated)),
    });

    // Variant V belongs to product-1 (denied there); it is offered as {product-2, V} whose product has no rule.
    const variant = 'variant-1';
    const pairedElsewhere = yield* Schema.decodeUnknownEffect(AssortmentCatalogSelectionSchema)({
      configuration: { kind: 'NONE' },
      productRef: otherProduct,
      variantKind: 'ATOMIC',
      variantRef: catalogRef('catalog.variant', variant),
    });
    const wrongProduct = harness(
      { candidates: { [variant]: [allow(variant)] }, ownerEvidence: catalogSays(atomic(variant)) },
      guestSubject,
    );
    expect((yield* wrongProduct.evaluate(pairedElsewhere)).decision).toMatchObject({ outcome: 'INDETERMINATE' });
    expect(wrongProduct.persisted).toHaveLength(0);
    expect(wrongProduct.ordinaryQueries).toHaveLength(0);

    // A Set variant offered as ATOMIC would skip its components; Catalog states it is a Set.
    const setAsAtomic = yield* Schema.decodeUnknownEffect(AssortmentCatalogSelectionSchema)({
      configuration: { kind: 'NONE' },
      productRef,
      variantKind: 'ATOMIC',
      variantRef: catalogRef('catalog.variant', 'set-variant'),
    });
    const bypass = harness(
      { candidates: { 'set-variant': [allow('set-variant')] }, ownerEvidence: catalogSays(setSelection()) },
      guestSubject,
    );
    expect((yield* bypass.evaluate(setAsAtomic)).decision).toMatchObject({ outcome: 'INDETERMINATE' });
    expect(bypass.persisted).toHaveLength(0);

    // Catalog cannot be asked: nothing is decided.
    const down = harness(
      {
        candidates: { [variant]: [allow(variant)] },
        ownerEvidence: { resolveCatalogSelection: () => Effect.fail(dependencyFailure()) },
      },
      guestSubject,
    );
    expect((yield* down.evaluate(atomic(variant))).decision).toMatchObject({
      outcome: 'INDETERMINATE',
      safeReasonCode: 'DEPENDENCY_UNAVAILABLE',
    });
  }),
);

/** The decision a harness persisted, as the stored evidence a later verification reads back. */
const storedOf = (source: ReturnType<typeof harness>) => {
  const [input] = source.persisted;
  if (input === undefined || input.decision.outcome === 'INDETERMINATE' || input.decision.evidence === undefined) {
    throw new Error('the harness persisted no authoritative decision');
  }
  return { evidence: input.decision.evidence, outcome: input.decision.outcome, request: input.request };
};

it.effect('verifies an issued PURCHASE evidence by re-asking its own proofs, without a quantity or a context', () =>
  Effect.gen(function* verification() {
    const variant = 'variant-1';
    const rules = { [variant]: [allow(variant)] };
    const issued = harness({ candidates: rules }, guestSubject);
    yield* issued.evaluate(atomic(variant));
    const stored = storedOf(issued);

    const current = yield* verifyPurchaseDecisionEvidence('evidence-1', stored).pipe(
      Effect.provideContext(issued.environment),
    );
    expect(current).toMatchObject({
      currentness: 'CURRENT',
      evidenceRef: 'evidence-1',
      outcome: 'ELIGIBLE',
      purpose: 'PURCHASE',
      subject: { guestEvidenceRef: 'guest-1', kind: 'GUEST' },
    });
    expect(current.sourceRevisionRefs.length).toBeGreaterThan(0);
    expect(Object.keys(current)).not.toContain('quantity');

    // A rule set that changed after issuing (another proof of the same set) makes the evidence STALE.
    const changed = harness({ candidates: rules, proofOf: () => 'proof-changed' }, guestSubject);
    const stale = yield* verifyPurchaseDecisionEvidence('evidence-1', stored).pipe(
      Effect.provideContext(changed.environment),
    );
    expect(stale.currentness).toBe('STALE');

    // The Catalog cannot confirm the Selection: no answer at all, never CURRENT.
    const unconfirmed = harness(
      { candidates: rules, ownerEvidence: makeUnavailableAssortmentOwnerEvidencePort() },
      guestSubject,
    );
    const failure = yield* verifyPurchaseDecisionEvidence('evidence-1', stored).pipe(
      Effect.provideContext(unconfirmed.environment),
      Effect.flip,
    );
    expect(failure).toMatchObject({ code: 'DEPENDENCY_FAILURE' });
  }),
);

it.effect('verifies a Retail decision: its membership proof is asked of Customer Context and a change is STALE', () =>
  Effect.gen(function* retailVerification() {
    const variant = 'variant-1';
    const rules = { [variant]: [allow(variant), candidate(variant, 'DENY', otherGroupAudience)] };
    const issued = harness({ candidates: rules }, retailSubject);
    yield* issued.evaluate(atomic(variant));
    const stored = storedOf(issued);
    const current = yield* verifyPurchaseDecisionEvidence('evidence-2', stored).pipe(
      Effect.provideContext(issued.environment),
    );
    expect(current).toMatchObject({ currentness: 'CURRENT', subject: { kind: 'RETAIL_PROFILE' } });

    const moved = harness({ candidates: rules, ownerEvidence: membershipPort(false, true) }, retailSubject);
    const stale = yield* verifyPurchaseDecisionEvidence('evidence-2', stored).pipe(
      Effect.provideContext(moved.environment),
    );
    expect(stale.currentness).toBe('STALE');
  }),
);
