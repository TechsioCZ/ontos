import type { CallOutcome } from '@app/core-runtime/sdk';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { CatalogToStockBindingResolutionResponseSchema } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import { CurrentStockEvidenceForAvailabilityResponseSchema } from '@app/inventory/api/current-stock-evidence-for-availability';
import { InventoryBackendConfigurationCurrentResponseSchema } from '@app/inventory/api/inventory-backend-configuration-current';
import { StockSharingEligibilityResolutionResponseSchema } from '@app/inventory/api/stock-sharing-eligibility-resolution';
import type { currentRelevantStockPositionSetOperation } from '@app/inventory/api/current-relevant-stock-position-set';
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { Effect, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { AvailabilityCatalogOwner } from '../../shared/domain/availability-catalog-owner.ts';
import { AvailabilityConsumerOwner } from '../../shared/domain/availability-consumer-owner-port.ts';
import { AvailabilityConsumerRequestSchema } from '../../shared/domain/availability-consumer-contract.ts';
import type { AvailabilityMaterialEvidence } from '../../shared/domain/availability-currentness.ts';
import {
  availabilityConsumerContractService,
  availabilityConsumerCurrentnessLive,
} from '../../src/services/availability-consumer-contract.service.ts';
import { availabilityConsumerOwnerService } from '../../src/services/availability-consumer-owner.service.ts';
import type { AvailabilityInventoryReads } from '../../src/services/availability-inventory-evidence.service.ts';
import { configuration, position } from '../support/availability-decision.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';

/*
 * One Availability decision reads Inventory twice: once to decide and once more, through the retained completeness
 * proof, to verify before the answer is used. A stock change between the two must never leave a positive or negative
 * claim that the later facts do not support (#1805, AVL-01-T06). Inventory is scripted here, so the change lands at an
 * exact point; the real owner service, evaluator and currentness service decide.
 */
const base = makeCurrentnessInput(['3'], '2');
const decidedSubject = base.subject;
const seller = decidedSubject.purchasingContext.contextVerification.request.purchasingContext.sellingLegalEntityId;
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    authContextRef: 'session:test',
    authMethod: 'session',
    legalEntityId: '11111111-2222-4333-8444-555555555555',
    principalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    tenantId: decidedSubject.selection.productRef.tenantId,
  }),
  correlationId: 'availability-concurrent-stock',
};
const request = Schema.decodeUnknownSync(AvailabilityConsumerRequestSchema)({
  contextResolutionRef: decidedSubject.purchasingContext.contextVerification.request.purchasingContext.contextRef,
  quantity: decidedSubject.quantity,
  representedInBundle: false,
  requestedUse: 'INFORMATIONAL',
  selection: decidedSubject.selection,
});
const at = decidedSubject.purchasingContext.contextVerification.request.operationTime;

const ok = <Value>(value: Value): CallOutcome<Value> => ({ _tag: 'Ok', value });
type PositionSetResponse = (typeof currentRelevantStockPositionSetOperation)['response']['Type'];

/** The stock Position Inventory states, with the on-hand quantity as it is at one moment. */
const evidenceWith = (onHandAmount: string, revision: number) => {
  const onHand = {
    ...position.position.onHand,
    evidenceRef: `stock-proof-${revision}`,
    quantity: { amount: onHandAmount, unitRef: decidedSubject.quantity.unitRef },
  };
  return Schema.decodeUnknownSync(Schema.toType(CurrentStockEvidenceForAvailabilityResponseSchema))({
    evidence: {
      ...position,
      position: { ...position.position, onHand, revision },
      sourceEvidence: { ...position.sourceEvidence, onHand },
    },
  });
};
const setCompleteness = Schema.decodeUnknownSync(OwnerVerifiableSetCompletenessEvidenceSchema)({
  observedAt: at,
  ownerRevision: 'set-revision-1',
  scope: { kind: 'EXACT_PREDICATE', predicateRef: 'owner-predicate-1' },
});

type StockMoment =
  | { readonly kind: 'UNCHANGED' }
  | { readonly kind: 'RECOUNTED'; readonly onHand: string }
  | { readonly kind: 'POSITION_ADDED' };

/** What Inventory says of a retained completeness proof: nothing was asked, it still holds, or the set moved. */
const proofOf = (verifying: boolean, setMoved: boolean) => {
  if (!verifying) {
    return 'NOT_REQUESTED' as const;
  }
  return setMoved ? ('INVALIDATED' as const) : ('CURRENT' as const);
};

/**
 * Inventory as one decision sees it. The first read of the position set decides; the read that carries the retained
 * proof is the verification, and `afterDecision` is what Inventory holds by then.
 */
const inventoryReads = (afterDecision: StockMoment, initialOnHand = '3'): AvailabilityInventoryReads => {
  let verifying = false;
  const stock = () =>
    verifying && afterDecision.kind === 'RECOUNTED'
      ? evidenceWith(afterDecision.onHand, 2)
      : evidenceWith(initialOnHand, 1);
  return {
    backendConfiguration: () =>
      Effect.succeed(
        ok(
          Schema.decodeUnknownSync(Schema.toType(InventoryBackendConfigurationCurrentResponseSchema))({
            configuration,
          }),
        ),
      ),
    binding: ({ demand }) =>
      Effect.succeed(
        ok(
          Schema.decodeUnknownSync(Schema.toType(CatalogToStockBindingResolutionResponseSchema))({
            customerConfigurationId: 'customer',
            outcome: 'RESOLVED',
            resolution: {
              bindingRef: position.binding.bindingRef,
              catalogSelection: demand.catalogSelection,
              exactSelectionMeaning: demand.exactSelectionMeaning,
              purchaseDemandOccurrenceId: demand.purchaseDemandOccurrenceId,
              quantity: demand.quantity,
              stockItem: position.stockItem,
              unitRef: demand.unitRef,
            },
          }),
        ),
      ),
    positionSet: (asked) => {
      verifying = asked.previousCompleteness !== undefined;
      const added = verifying && afterDecision.kind === 'POSITION_ADDED';
      const complete: PositionSetResponse = {
        completeness: setCompleteness,
        outcome: 'COMPLETE',
        positionRefs: [position.position.ref],
        previousProof: proofOf(verifying, added),
        sharingEligibility: 'NOT_EVALUATED',
        verificationRule: 'OWNER_REVALIDATION_REQUIRED_AT_EACH_USE',
      };
      return Effect.succeed(ok(complete));
    },
    sharing: ({ scope: { positionRef } }) =>
      Effect.succeed(
        ok(
          Schema.decodeUnknownSync(Schema.toType(StockSharingEligibilityResolutionResponseSchema))({
            decision: {
              applicableRelationRefs: [
                {
                  moduleId: 'commerce.inventory',
                  resourceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
                  resourceType: 'commerce.inventory.stock-sharing-eligibility',
                  tenantId: positionRef.tenantId,
                },
              ],
              contextEvidenceRef: 'verification-1',
              outcome: 'ELIGIBLE',
              positionRef,
              rule: 'POSITIVE_CURRENT_RELATION_UNION',
            },
          }),
        ),
      ),
    stockEvidence: () => Effect.succeed(ok(stock())),
  };
};

const currentEvidence = (owner: AvailabilityMaterialEvidence['owner']): AvailabilityMaterialEvidence => ({
  businessAt: at,
  contractRef: `${owner}-contract`,
  evidenceRef: `${owner}-proof`,
  invalidationConditions: ['OWNER_MATERIAL_CHANGE'],
  observedAt: at,
  owner,
  sourceRevisionRefs: ['R1'],
  validFrom: at,
});

const decideWith = (afterDecision: StockMoment, initialOnHand = '3') => {
  const owner = availabilityConsumerOwnerService({
    assortment: { attest: () => Effect.succeed({ _tag: 'CURRENT', materialEvidence: currentEvidence('ASSORTMENT') }) },
    catalog: {
      attest: () => Effect.succeed({ _tag: 'CURRENT', materialEvidence: currentEvidence('CATALOG') }),
      resolveStockMeaning: () => Effect.succeed(position.stockItem.exactSelectionMeaning),
    } satisfies AvailabilityCatalogOwner,
    customerConfigurationId: Option.some('customer'),
    inventory: inventoryReads(afterDecision, initialOnHand),
    purchasingContext: {
      attest: () =>
        Effect.succeed({ _tag: 'CURRENT', materialEvidence: currentEvidence('COMMERCE_PURCHASING_CONTEXT') }),
      resolve: () => Effect.succeed(decidedSubject.purchasingContext),
    },
    scope: { ...scope, legalEntityId: seller },
  });
  const ports = Layer.succeed(AvailabilityConsumerOwner, owner);
  return availabilityConsumerContractService(request, { ...scope, legalEntityId: seller }).pipe(
    Effect.provide(Layer.mergeAll(ports, availabilityConsumerCurrentnessLive.pipe(Layer.provide(ports)))),
    Effect.map(({ currentDecision }) => currentDecision),
  );
};

it.effect('states AVAILABLE when the stock the decision read is the stock it verified', () =>
  Effect.gen(function* unchanged() {
    expect(yield* decideWith({ kind: 'UNCHANGED' })).toMatchObject({
      currentness: 'OWNER_VERIFIED_CURRENT',
      outcome: 'AVAILABLE',
    });
  }),
);

it.effect(
  'claims neither AVAILABLE nor UNAVAILABLE when stock is recounted between the decision and its verification',
  () =>
    Effect.gen(function* recounted() {
      for (const onHand of ['0', '1', '8']) {
        const decision = yield* decideWith({ kind: 'RECOUNTED', onHand });
        expect(decision, onHand).toMatchObject({
          currentness: 'INDETERMINATE',
          materialEvidence: [],
          outcome: 'INDETERMINATE',
        });
      }
    }),
);

it.effect('claims nothing when a Position is added to the set between the decision and its verification', () =>
  Effect.gen(function* added() {
    expect(yield* decideWith({ kind: 'POSITION_ADDED' })).toMatchObject({
      currentness: 'INDETERMINATE',
      materialEvidence: [],
      outcome: 'INDETERMINATE',
    });
  }),
);

/*
 * The storefront states a negative only for an exact-use decision (`mapAvailabilityDecision`), and it asks for an
 * informational one. So a proven shortage is Availability's UNAVAILABLE and the storefront's INDETERMINATE: the
 * informational authority below is what keeps the two apart (storefront side: `product-availability.test.ts` and the
 * `commerce-storefront-detail-components` case "short").
 */
it.effect(
  'states a proven shortage as UNAVAILABLE with informational authority only, never as an exact-use negative',
  () =>
    Effect.gen(function* shortage() {
      expect(yield* decideWith({ kind: 'UNCHANGED' }, '1')).toMatchObject({
        authority: 'INFORMATIONAL_ONLY',
        currentness: 'OWNER_VERIFIED_CURRENT',
        outcome: 'UNAVAILABLE',
        reasons: ['INSUFFICIENT_REUSABLE_QUANTITY'],
      });
    }),
);
