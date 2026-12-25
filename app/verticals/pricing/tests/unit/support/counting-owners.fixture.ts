import type { PricingPurposeEquivalenceRequest } from '@app/catalog/api/pricing-purpose-equivalence';
import type { PricingPurposeEquivalenceQuestion } from '@app/catalog-selection-contracts/pricing-purpose-equivalence';
import type { QuantityBasisCompatibilityRequest } from '@app/catalog/api/quantity-basis-compatibility';
import {
  CustomerPriceGroupResolutionResponseSchema,
  customerPriceGroupResolutionPredicateRef,
} from '@app/commerce-customer-context/api/customer-price-group-resolution';
import type { CustomerPriceGroupResolutionRequest } from '@app/commerce-customer-context/api/customer-price-group-resolution';
import {
  PricingPurchaseContextVerificationEvidenceSchema,
  PricingPurchaseContextVerificationResponseSchema,
} from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import type {
  PricingPurchaseContextVerificationEvidence,
  PricingPurchaseContextVerificationRequest,
} from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import {
  PricingCurrentMarketEvidenceRequestSchema,
  PricingCurrentMarketEvidenceResponseSchema,
} from '@app/commerce-market-catalog/api/pricing-current-market-evidence';
import type { PricingCurrentMarketEvidenceRequest } from '@app/commerce-market-catalog/api/pricing-current-market-evidence';
import { ONTOS_SHELL_CONTRIBUTION_ABI, makeActiveApplicationCompositionService } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { PricingMaterialEvidenceFenceSource } from '@app/pricing-contracts/domain/material-evidence';
import type { PriceGroupAssignmentResolution } from '@app/pricing-contracts/domain/price-group-interpretation';
import type { PricingDecision } from '@app/pricing-contracts/pricing-decision';
import type { PricingQuantityBasisAssessment } from '@app/pricing-contracts/domain/quantity-unit-package-basis';
import { DateTime, Effect, Redacted, Schema } from 'effect';
import { assert } from 'effect-rstest';

import type { PricingOwnerMaterialEvidenceFenceGateway } from '../../../src/integrations/material-evidence-owner-final-fence.ts';
import type { OwnerGatewayConnectionInput } from '../../../src/integrations/owner-gateway-connection.ts';
import type { PricingMaterialEvidenceFenceExpectation } from '../../../src/services/material-evidence-final-validation.service.ts';

type NoConversion = Extract<PricingQuantityBasisAssessment, { readonly outcome: 'NO_CONVERSION_REQUIRED' }>['evidence'];

/** Customer Context's evidence that a signed-in customer may make this purchase. */
export const verifiedPurchaseContext = (
  { commercialScope, operationTime, purchasingContext, tenantId }: PricingDecision,
  actorPrincipalId: string,
) =>
  Schema.decodeUnknownEffect(PricingPurchaseContextVerificationEvidenceSchema)({
    currentness: {
      evaluatedAt: operationTime,
      observedAt: operationTime,
      validFrom: operationTime,
      validTo: null,
    },
    ownerRef: purchasingContext.contextRef,
    ownerRevisionRef: purchasingContext.contextRevision,
    subjectAuthority: {
      actorPrincipalId,
      kind: 'PROFILE',
      partyAuthorityRef: 'party-authority:owner-calls',
      partyAuthorityRevisionRef: 'party-authority-revision:owner-calls',
      subject: purchasingContext.subject,
      subjectAuthorityRef: 'subject-authority:owner-calls',
      subjectAuthorityRevisionRef: 'subject-authority-revision:owner-calls',
    },
    verificationRef: 'purchase-context-verification:owner-calls',
    verifiedScope: {
      channelId: commercialScope.channelId,
      legalEntityId: commercialScope.sellingLegalEntityId,
      marketId: commercialScope.marketId,
      tenantId,
    },
  });

const validThrough = '2026-10-01T00:00:00.000Z';
export const instantNow = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const priceGroupCall = 'price-group';
const purchaseContextCall = 'purchase-context';
export const OwnerCallSchema = Schema.Literals([
  'equivalence',
  'market',
  priceGroupCall,
  purchaseContextCall,
  'quantity',
]);
export type OwnerCall = typeof OwnerCallSchema.Type;

const answerEquivalence = (request: PricingPurposeEquivalenceQuestion, observedAt: string) => {
  const [member] = request.members;
  assert(member !== undefined);
  const { handoff: supplied, occurrenceId } = member;
  // The owner assesses the same selection again, now.
  const handoff = {
    ...supplied,
    completeness: { ...supplied.completeness, observedAt },
    evidence: {
      ...supplied.evidence,
      assessedAt: observedAt,
      membership: { ...supplied.evidence.membership, observedAt },
    },
  };
  const { effectiveAt } = request;
  const generation = 'catalog:owner-calls:generation';
  const predicateRef = `catalog:owner-calls:equivalence:${occurrenceId}`;
  const target = {
    quantityBasis: handoff.quantityBasis,
    requestedQuantity: handoff.quantity.requested,
    selection: handoff.selection,
  };
  return {
    assessments: [
      { handoff, role: 'ANCHOR' },
      { handoff, occurrenceId, role: 'MEMBER' },
    ],
    currentness: { effectiveAt, observedAt, status: 'CURRENT', validThrough },
    currentnessEvidence: {
      effectiveAt,
      generation,
      observedAt,
      predicateRef,
      revalidatedAt: observedAt,
      validThrough,
      verificationMode: 'OWNER_CURRENT_QUANTITY_REVALIDATED',
    },
    evidence: {
      anchorSelection: handoff.selection,
      assessmentId: `catalog:owner-calls:assessment:${occurrenceId}`,
      effectiveAt,
      members: [{ occurrenceId, selection: handoff.selection }],
      observedAt,
      ownerModuleId: 'commerce.catalog',
      ownerRevision: 'catalog:owner-calls:revision',
      purpose: 'PRICING',
      status: 'CONFIRMED',
      validThrough,
    },
    generation,
    outcome: 'CATALOG_EQUIVALENCE_CONFIRMED',
    verificationReceipt: {
      generation,
      issuedAt: observedAt,
      ownerModuleId: 'commerce.catalog',
      ownerRevision: 'catalog:owner-calls:revision',
      predicate: { anchor: target, effectiveAt, members: [{ ...target, occurrenceId }], purpose: 'PRICING' },
      predicateRef,
      verificationRef: `catalog:owner-calls:verification:${occurrenceId}`,
    },
  };
};

/**
 * Owners that answer their published contracts at the instant they are asked and count what they are asked.
 * `pace` runs after a call is counted and before it is answered, so a test decides when an owner answers.
 */
export const countingOwners = (
  {
    compatibility,
    purchaseContextEvidence,
    resolution,
  }: {
    /** The owner's answer for one line that needs no conversion. */
    readonly compatibility: NoConversion;
    readonly purchaseContextEvidence: PricingPurchaseContextVerificationEvidence;
    readonly resolution: PriceGroupAssignmentResolution;
  },
  pace: (call: OwnerCall) => Effect.Effect<void> = () => Effect.void,
) => {
  const calls: OwnerCall[] = [];
  const ask = (call: OwnerCall) => {
    calls.push(call);
    return pace(call).pipe(Effect.andThen(instantNow));
  };
  let credentials = 0;
  const acquire = (_input: OwnerGatewayConnectionInput) =>
    Effect.yieldNow.pipe(
      Effect.map(() => {
        credentials += 1;
        return { baseUrl: new URL('https://owner.example.test/'), credential: Redacted.make(`grant-${credentials}`) };
      }),
    );
  const equivalence = ({ questions }: PricingPurposeEquivalenceRequest) =>
    ask('equivalence').pipe(
      Effect.map((observedAt) => ({ answers: questions.map((question) => answerEquivalence(question, observedAt)) })),
    );
  const quantity = ({ questions }: QuantityBasisCompatibilityRequest) =>
    ask('quantity').pipe(
      Effect.map((observedAt) => ({
        answers: questions.map(({ effectiveAt, handoff }) => ({
          ...compatibility,
          completeness: { ...handoff.completeness, observedAt },
          currentness: { ...compatibility.currentness, observedAt },
          currentnessEvidence: {
            ...compatibility.currentnessEvidence,
            effectiveAt,
            observedAt,
            revalidatedAt: observedAt,
          },
          effectiveAt,
          observedAt,
          verificationReceipt: {
            ...compatibility.verificationReceipt,
            issuedAt: observedAt,
            predicate: { ...compatibility.verificationReceipt.predicate, effectiveAt },
          },
        })),
      })),
    );
  const market = (request: PricingCurrentMarketEvidenceRequest) =>
    Effect.gen(function* answerMarket() {
      const observedAt = yield* ask('market');
      const encoded = yield* Schema.encodeEffect(PricingCurrentMarketEvidenceRequestSchema)(request);
      const { channel, marketRef, sellingLegalEntityRef } = encoded.commercialScope;
      const answer = {
        market: {
          channels: [channel],
          definitionRevisionRef: {
            ...marketRef,
            resourceId: 'market-definition:owner-calls',
            resourceType: 'commerce.market-catalog.market-definition-revision',
          },
          effectivePeriod: { startsAt: encoded.effectiveAt },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode: 'CZ',
          marketRef,
          purpose: 'Owner call accounting',
          revision: 1,
          sellingLegalEntityRef,
          supportedLocales: ['cs-CZ'],
        },
        outcome: 'PRICING_MARKET_SOURCE_PRESENT',
        receipt: {
          authority: {
            generation: 1,
            observedAt,
            ownerRootRef: 'market-root:owner-calls',
            ownerSetRevisionRef: 'market-set:owner-calls',
            predicateRef: 'market-predicate:owner-calls',
            verificationRef: 'market-proof:owner-calls',
          },
          currentFacts: [
            {
              effectivePeriod: { startsAt: encoded.effectiveAt },
              factRef: marketRef.resourceId,
              factRevisionRef: 'market-definition:owner-calls',
              verificationRef: 'market-fact:owner-calls',
            },
          ],
          state: 'PRESENT',
        },
        request: encoded,
      };
      const response = yield* Schema.decodeUnknownEffect(PricingCurrentMarketEvidenceResponseSchema)(
        encoded.verifyThrough === undefined ? answer : { ...answer, verifiedThrough: encoded.verifyThrough },
      );
      return yield* Schema.encodeEffect(PricingCurrentMarketEvidenceResponseSchema)(response);
    }).pipe(Effect.orDie);
  const priceGroup = (request: CustomerPriceGroupResolutionRequest) =>
    Effect.gen(function* answerPriceGroup() {
      const observedAt = yield* ask(priceGroupCall);
      const generation = 'price-group:owner-calls:generation';
      const predicateRef = customerPriceGroupResolutionPredicateRef(request.profile, request.effectiveAt);
      return yield* Schema.decodeUnknownEffect(CustomerPriceGroupResolutionResponseSchema)({
        completenessEvidence: {
          observedAt,
          ownerRevision: generation,
          scope: { kind: 'EXACT_PREDICATE', predicateRef },
        },
        currentnessEvidence: {
          evaluatedAt: request.effectiveAt,
          generation,
          observedAt,
          ownerRevision: generation,
          predicateRef,
          revalidatedAt: observedAt,
          verificationMode: 'OWNER_CURRENT_SET_REVALIDATED',
        },
        effectiveAt: request.effectiveAt,
        generation,
        observedAt,
        profile: request.profile,
        resolution,
        verificationReceipt: {
          generation,
          issuedAt: observedAt,
          ownerModuleId: 'commerce.customer-context',
          ownerRevision: generation,
          predicateRef,
          verificationRef: 'price-group:owner-calls:verification',
        },
      });
    }).pipe(Effect.orDie);
  const purchaseContextAnswer = (request: PricingPurchaseContextVerificationRequest, observedAt: string) =>
    Schema.decodeUnknownSync(PricingPurchaseContextVerificationResponseSchema)({
      evidence: {
        ...purchaseContextEvidence,
        currentness: { ...purchaseContextEvidence.currentness, evaluatedAt: request.operationTime, observedAt },
      },
      outcome: 'PURCHASE_CONTEXT_VERIFIED',
      request,
    });
  const purchaseContext = (request: PricingPurchaseContextVerificationRequest) =>
    ask(purchaseContextCall).pipe(Effect.map((observedAt) => purchaseContextAnswer(request, observedAt)));
  return {
    acquire,
    /** Counts and paces one question a test answers itself; gives the instant of the answer. */
    ask,
    /** What was asked since the last count, by question, and the credentials it took. */
    asked: () => {
      const counted = {
        credentials,
        equivalence: calls.filter((call) => call === 'equivalence').length,
        market: calls.filter((call) => call === 'market').length,
        priceGroup: calls.filter((call) => call === priceGroupCall).length,
        purchaseContext: calls.filter((call) => call === purchaseContextCall).length,
        quantity: calls.filter((call) => call === 'quantity').length,
      };
      calls.length = 0;
      credentials = 0;
      return counted;
    },
    equivalence,
    market,
    priceGroup,
    purchaseContext,
    purchaseContextAnswer,
    quantity,
  };
};
export type Owners = ReturnType<typeof countingOwners>;

const shell = { appId: 'shell-super-app', buildMarker: 'shell-build-1' } as const;
/** The active composition of this Read; Promotion is not installed in it. */
export const composition = makePublishedApplicationCompositionSnapshotFixture({
  contractInputs: [],
  publishedShellRuntime: {
    document: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({
      contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
      coreCapabilities: [],
      deployment: shell,
      schemaVersion: '2',
    }),
    receiverDeployment: shell,
  },
  validityMs: 60_000,
});
export type Composition = Effect.Success<typeof composition>;

/** The live evidence reader of one Read over these owners. */
export const evidenceBinding = (snapshot: Composition, scope: OperationalScope, legalEntityId: string) => ({
  compositionRevision: snapshot.composition.revision,
  legalEntityId,
  requestCorrelation: scope.correlationId,
  scope,
  tenantId: scope.tenantId,
});

export const evidenceOwners = (owners: Owners, snapshot: Composition) => ({
  applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
  catalog: { acquire: owners.acquire, execute: owners.equivalence, executeCompatibility: owners.quantity },
  customerContext: { acquire: owners.acquire, execute: owners.priceGroup },
  market: { acquire: owners.acquire, execute: owners.market },
  promotionReplay: () => () => Effect.die('Promotion is not installed'),
});

export const noOwner: PricingOwnerMaterialEvidenceFenceGateway = {
  confirmObservedGenerationsThrough: ({ through }) => Effect.succeed({ confirmations: [], verifiedThrough: through }),
  verifyOpaqueProofsAgainstCurrentState: () =>
    instantNow.pipe(Effect.map((completedAt) => ({ completedAt, observations: [] }))),
};

export const expectationOf = (
  source: PricingMaterialEvidenceFenceSource,
): PricingMaterialEvidenceFenceExpectation[] => {
  if (!('sourceEvidence' in source)) {
    return [];
  }
  const { sourceEvidence } = source;
  const { completeness, request } = sourceEvidence;
  return [
    {
      currentFacts:
        'currentFacts' in sourceEvidence
          ? sourceEvidence.currentFacts.map(({ factRef, factRevisionRef, verification }) => ({
              factRef,
              factRevisionRef,
              verificationRef: verification.verificationRef,
            }))
          : [],
      evidenceObservedAt: completeness.temporal.observedAt,
      evidenceVerificationRef: completeness.verification.verificationRef,
      family: request.family,
      ownerModuleId: request.ownerScope.ownerModuleId,
      ownerRootRef: request.ownerScope.ownerRootRef,
      ownerSetRevisionRef: completeness.ownerSetRevisionRef,
      predicateRef: request.ownerScope.predicateRef,
      tenantId: request.ownerScope.tenantId,
    },
  ];
};
