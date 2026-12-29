import { SelectionStockMeaningAnswerSchema } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { CustomerConfigurationIdSchema } from '@app/inventory/launch-scope';
import { CatalogToStockBindingAnswerSchema } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import {
  CurrentStockEvidenceForAvailabilityAnswerSchema,
  InventoryStockEvidenceForAvailabilitySchema,
} from '@app/inventory/api/current-stock-evidence-for-availability';
import { InventoryBackendConfigurationCurrentResponseSchema } from '@app/inventory-contracts/inventory-backend-configuration-current';
import { StockSharingEligibilityAnswerSchema } from '@app/inventory/api/stock-sharing-eligibility-resolution';
import type { currentRelevantStockPositionSetOperation } from '@app/inventory/api/current-relevant-stock-position-set';
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { Effect, Layer, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { AvailabilityCatalogOwner } from '../../shared/domain/availability-catalog-owner.ts';
import { availabilityCatalogOwnerService } from '../../src/services/availability-catalog-owner.service.ts';
import { AvailabilityConsumerOwner } from '../../shared/domain/availability-consumer-owner-port.ts';
import { AvailabilityConsumerRequestSchema } from '../../shared/domain/availability-consumer-contract.ts';
import type { AvailabilityMaterialEvidence } from '../../shared/domain/availability-currentness.ts';
import { AvailabilitySubjectSchema } from '../../shared/domain/availability-subject.ts';
import {
  availabilityConsumerContractService,
  availabilityConsumerCurrentnessLive,
} from '../../src/services/availability-consumer-contract.service.ts';
import { availabilityConsumerOwnerService } from '../../src/services/availability-consumer-owner.service.ts';
import { availabilityInventoryEvidenceService } from '../../src/services/availability-inventory-evidence.service.ts';
import { openAvailabilitySetRounds } from '../../src/services/availability-set-rounds.ts';
import { inventoryReadsOf } from '../support/availability-inventory-reads.ts';
import type { InventoryItemReads } from '../support/availability-inventory-reads.ts';
import { configuration, position } from '../support/availability-decision.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';

/*
 * One Availability decision reads Inventory twice: once to decide and once more, through the retained completeness
 * proof, to verify before the answer is used. A stock change between the two must never leave a positive or negative
 * claim that the later facts do not support (#1805, AVL-01-T06). Inventory is scripted here, so the change lands at an
 * exact point; the real owner service, evaluator and currentness service decide.
 */
const base = makeCurrentnessInput(['3'], '2');
const seller = '11111111-2222-4333-8444-555555555555';
const { contextVerification } = base.subject.purchasingContext;
const { evidence, request: contextRequest } = contextVerification;
// Exercise the real, shareable Storefront context, not UNVERIFIABLE evidence accepted by a scripted reader.
const decidedSubject = Schema.decodeUnknownSync(AvailabilitySubjectSchema)({
  ...base.subject,
  purchasingContext: {
    contextVerification: {
      ...contextVerification,
      evidence: { ...evidence, verifiedScope: { ...evidence.verifiedScope, channelId: 'B2C', legalEntityId: seller } },
      request: {
        ...contextRequest,
        purchasingContext: { ...contextRequest.purchasingContext, channelId: 'B2C', sellingLegalEntityId: seller },
      },
    },
    dimensions: { ownerRef: evidence.ownerRef, ownerRevisionRef: evidence.ownerRevisionRef, storefrontRef: 'shop' },
  },
});
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    authContextRef: 'session:test',
    authMethod: 'session',
    legalEntityId: seller,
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
type PositionSetAnswer = (typeof currentRelevantStockPositionSetOperation)['response']['Type']['answers'][number];

const otherRef = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const secondPosition = Schema.decodeUnknownSync(InventoryStockEvidenceForAvailabilitySchema.fields.position.fields.ref)(
  {
    ...position.position.ref,
    resourceId: otherRef,
  },
);
const mismatches = [
  'occurrence',
  'quantity',
  'selection',
  'meaning',
  'bindingConfiguration',
  'bindingRef',
  'stockItem',
  'positionRef',
  'positionConfiguration',
  'onHandOwner',
  'sourceAuthority',
  'retiredLocation',
  'historicalPosition',
  'sharingPosition',
  'sharingContext',
  'duplicatePosition',
  'candidateScope',
] as const;
type Mismatch = (typeof mismatches)[number];
/** The stock Position Inventory states, with the on-hand quantity as it is at one moment. */
const evidenceWith = (onHandAmount: string, revision: number, second = false, mismatch?: Mismatch) => {
  const historical = mismatch === 'historicalPosition';
  const onHand = historical
    ? {
        _tag: 'UNKNOWN',
        meaning: 'ON_HAND',
        ownerConfigurationRef: position.position.onHand.ownerConfigurationRef,
        unitRef: decidedSubject.quantity.unitRef,
      }
    : {
        ...position.position.onHand,
        evidenceRef: `stock-proof-${revision}`,
        ownerConfigurationRef:
          mismatch === 'onHandOwner'
            ? { ...position.position.onHand.ownerConfigurationRef, resourceId: otherRef }
            : position.position.onHand.ownerConfigurationRef,
        quantity: { amount: onHandAmount, unitRef: decidedSubject.quantity.unitRef },
      };
  const stockLocationRef = second
    ? { ...position.stockLocation.ref, resourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
    : position.stockLocation.ref;
  return Schema.decodeUnknownSync(Schema.toType(CurrentStockEvidenceForAvailabilityAnswerSchema))({
    evidence: {
      ...position,
      binding:
        mismatch === 'bindingRef'
          ? { ...position.binding, bindingRef: { ...position.binding.bindingRef, resourceId: otherRef } }
          : position.binding,
      position: {
        ...position.position,
        endedAt: historical ? at : null,
        lifecycle: historical ? 'HISTORICAL' : 'CURRENT',
        onHand,
        ref: second && mismatch !== 'positionRef' ? secondPosition : position.position.ref,
        revision,
        scope: {
          ...position.position.scope,
          customerConfigurationId:
            mismatch === 'positionConfiguration' ? 'other' : configuration.customerConfigurationId,
          stockLocationRef,
        },
      },
      sourceEvidence: {
        ...position.sourceEvidence,
        onHand,
        ownerConfiguration:
          mismatch === 'sourceAuthority' ? { ...configuration, configurationId: otherRef } : configuration,
      },
      stockItem: mismatch === 'stockItem' ? { ...position.stockItem, revision: 2 } : position.stockItem,
      stockLocation: {
        ...position.stockLocation,
        lifecycle:
          mismatch === 'retiredLocation'
            ? { _tag: 'RETIRED', reason: 'Location closed', transitionedAt: at }
            : position.stockLocation.lifecycle,
        ref: stockLocationRef,
      },
    },
    outcome: 'EVIDENCE',
  });
};
const setCompleteness = Schema.decodeUnknownSync(OwnerVerifiableSetCompletenessEvidenceSchema)({
  observedAt: at,
  ownerRevision: 'set-revision-1',
  scope: {
    declaredScopeRef: 'inventory-item-unit-backend-current-positions:v1:controlled',
    kind: 'SAFELY_BROADER_SCOPE',
    predicateRef: 'inventory-position-set:v1:controlled',
  },
});

type StockMoment =
  | { readonly kind: 'MIXED'; readonly mismatch: Mismatch }
  | { readonly kind: 'NO_RELATION'; readonly verified: boolean }
  | { readonly kind: 'TWO_POSITIONS' }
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
const inventoryReads = (afterDecision: StockMoment, initialOnHand = '3'): InventoryItemReads => {
  // Repeat the same mixed answer on every read: comparing snapshots alone cannot detect it.
  const mismatch = afterDecision.kind === 'MIXED' ? afterDecision.mismatch : undefined;
  let verifying = false;
  const multiple = afterDecision.kind === 'TWO_POSITIONS' || mismatch !== undefined;
  return {
    backendConfiguration: () =>
      Effect.succeed(
        ok(
          Schema.decodeUnknownSync(Schema.toType(InventoryBackendConfigurationCurrentResponseSchema))({
            configuration,
          }),
        ),
      ),
    binding: ({ customerConfigurationId, demand }) =>
      Effect.succeed(
        ok({
          answer: Schema.decodeUnknownSync(Schema.toType(CatalogToStockBindingAnswerSchema))({
            outcome: 'RESOLVED',
            resolution: {
              bindingRef: position.binding.bindingRef,
              catalogSelection:
                mismatch === 'selection'
                  ? {
                      ...demand.catalogSelection,
                      variantRef: { ...demand.catalogSelection.variantRef, resourceId: otherRef },
                    }
                  : demand.catalogSelection,
              exactSelectionMeaning:
                mismatch === 'meaning'
                  ? { ...demand.exactSelectionMeaning, id: 'other-variant-meaning' }
                  : position.stockItem.exactSelectionMeaning,
              purchaseDemandOccurrenceId:
                mismatch === 'occurrence' ? 'availability:other' : demand.purchaseDemandOccurrenceId,
              quantity: mismatch === 'quantity' ? '4' : demand.quantity,
              stockItem: position.stockItem,
              unitRef: demand.unitRef,
            },
          }),
          customerConfigurationId:
            mismatch === 'bindingConfiguration' ? CustomerConfigurationIdSchema.make('other') : customerConfigurationId,
        }),
      ),
    positionSet: (asked) => {
      verifying = asked.previousCompleteness !== undefined;
      const added = verifying && afterDecision.kind === 'POSITION_ADDED';
      const complete: PositionSetAnswer = {
        completeness:
          mismatch === 'candidateScope'
            ? {
                ...setCompleteness,
                scope: { kind: 'EXACT_PREDICATE', predicateRef: setCompleteness.scope.predicateRef },
              }
            : setCompleteness,
        outcome: 'COMPLETE',
        positionRefs: multiple
          ? [position.position.ref, mismatch === 'duplicatePosition' ? position.position.ref : secondPosition]
          : [position.position.ref],
        previousProof: proofOf(verifying, added),
        sharingEligibility: 'NOT_EVALUATED',
        verificationRule: 'OWNER_REVALIDATION_REQUIRED_AT_EACH_USE',
      };
      return Effect.succeed(ok(complete));
    },
    sharing: ({ scope: { positionRef } }) => {
      if (afterDecision.kind === 'NO_RELATION') {
        return Effect.succeed(
          ok({ outcome: 'NOT_ESTABLISHED' as const, reasonCode: 'NO_APPLICABLE_CURRENT_RELATION' as const }),
        );
      }
      const second = positionRef.resourceId === otherRef;
      return Effect.succeed(
        ok(
          Schema.decodeUnknownSync(Schema.toType(StockSharingEligibilityAnswerSchema))({
            decision: {
              applicableRelationRefs: [
                {
                  moduleId: 'commerce.inventory',
                  resourceId: second ? 'ffffffff-ffff-4fff-8fff-ffffffffffff' : 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
                  resourceType: 'commerce.inventory.stock-sharing-eligibility',
                  tenantId: positionRef.tenantId,
                },
              ],
              contextEvidenceRef:
                second && mismatch === 'sharingContext' ? 'other-verification' : evidence.verificationRef,
              outcome: 'ELIGIBLE',
              positionRef: second && mismatch === 'sharingPosition' ? position.position.ref : positionRef,
              rule: 'POSITIVE_CURRENT_RELATION_UNION',
            },
            outcome: 'ELIGIBLE',
          }),
        ),
      );
    },
    stockEvidence: ({ positionRef }) => {
      if (positionRef.resourceId === otherRef) {
        return Effect.succeed(ok(evidenceWith('0', 1, true, mismatch)));
      }
      const stock =
        verifying && afterDecision.kind === 'RECOUNTED'
          ? evidenceWith(afterDecision.onHand, 2)
          : evidenceWith(initialOnHand, 1);
      return Effect.succeed(ok(stock));
    },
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

const meaningA = position.stockItem.exactSelectionMeaning;
const alternateId = 'alternate-variant-meaning';
const catalogReplies = (secondId: string = meaningA.id) => {
  const answers: string[] = [];
  const catalog = availabilityCatalogOwnerService(() => {
    const exactSelectionMeaning = answers.length % 2 === 0 ? meaningA : { ...meaningA, id: secondId };
    answers.push(exactSelectionMeaning.id);
    return Effect.succeed(
      ok(
        Schema.decodeUnknownSync(SelectionStockMeaningAnswerSchema.members[0])({
          assessedAt: at,
          exactSelectionMeaning,
          outcome: 'STATED',
          sourceRevisionRefs: ['commerce.catalog.variant:variant-1@5'],
        }),
      ),
    );
  });
  return { answers, catalog };
};

const decideWith = (
  afterDecision: StockMoment,
  initialOnHand = '3',
  catalog: AvailabilityCatalogOwner = catalogReplies().catalog,
) => {
  const inventory = inventoryReadsOf(inventoryReads(afterDecision, initialOnHand));
  const owner = availabilityConsumerOwnerService({
    assortment: { attest: () => Effect.succeed({ _tag: 'CURRENT', materialEvidence: currentEvidence('ASSORTMENT') }) },
    catalog,
    customerConfigurationId: Option.some('customer'),
    inventoryEvidence: (question) => availabilityInventoryEvidenceService(inventory, question),
    purchasingContext: {
      attest: () =>
        Effect.succeed({ _tag: 'CURRENT', materialEvidence: currentEvidence('COMMERCE_PURCHASING_CONTEXT') }),
      resolve: () =>
        Effect.succeed(
          afterDecision.kind === 'NO_RELATION' && !afterDecision.verified
            ? { contextVerification: decidedSubject.purchasingContext.contextVerification }
            : decidedSubject.purchasingContext,
        ),
    },
    scope: { ...scope, legalEntityId: seller },
    sideBySide: openAvailabilitySetRounds().sideBySide,
  });
  return Effect.gen(function* decide() {
    const ports = yield* Layer.build(
      availabilityConsumerCurrentnessLive.pipe(Layer.provideMerge(Layer.succeed(AvailabilityConsumerOwner, owner))),
    );
    const result = yield* availabilityConsumerContractService(request, { ...scope, legalEntityId: seller }).pipe(
      Effect.provideContext(ports),
    );
    return result.currentDecision;
  });
};

it.effect('states AVAILABLE when the stock the decision read is the stock it verified', () =>
  Effect.gen(function* unchanged() {
    const { answers, catalog } = catalogReplies();
    expect(yield* decideWith({ kind: 'UNCHANGED' }, '3', catalog)).toMatchObject({
      currentness: 'OWNER_VERIFIED_CURRENT',
      outcome: 'AVAILABLE',
    });
    expect(answers).toEqual([meaningA.id, meaningA.id]);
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
      const { answers, catalog } = catalogReplies();
      expect(yield* decideWith({ kind: 'UNCHANGED' }, '1', catalog)).toMatchObject({
        authority: 'INFORMATIONAL_ONLY',
        currentness: 'OWNER_VERIFIED_CURRENT',
        outcome: 'UNAVAILABLE',
        reasons: ['INSUFFICIENT_REUSABLE_QUANTITY'],
      });
      expect(answers).toEqual([meaningA.id, meaningA.id]);
    }),
);

it.effect('rejects a changed Catalog meaning on both attempts even when revisions and Inventory stay fixed', () =>
  Effect.gen(function* alternatingMeaning() {
    for (const onHand of ['3', '1']) {
      const { answers, catalog } = catalogReplies(alternateId);
      expect(yield* decideWith({ kind: 'UNCHANGED' }, onHand, catalog), onHand).toMatchObject({
        currentness: 'INDETERMINATE',
        materialEvidence: [],
        outcome: 'INDETERMINATE',
      });
      expect(answers).toEqual([meaningA.id, alternateId, meaningA.id, alternateId]);
    }
  }),
);

it.effect('rejects Catalog evidence identifying a different meaning than the attestation', () =>
  Effect.gen(function* incoherentEvidence() {
    const { catalog } = catalogReplies();
    const incoherent: AvailabilityCatalogOwner = {
      ...catalog,
      attest: (question) =>
        catalog
          .attest(question)
          .pipe(
            Effect.map((answer) =>
              Predicate.isTagged(answer, 'CURRENT')
                ? { ...answer, materialEvidence: { ...answer.materialEvidence, evidenceRef: alternateId } }
                : answer,
            ),
          ),
    };
    expect(yield* decideWith({ kind: 'UNCHANGED' }, '3', incoherent)).toMatchObject({
      currentness: 'INDETERMINATE',
      materialEvidence: [],
      outcome: 'INDETERMINATE',
    });
  }),
);

it.effect('requires a verified sharing context even for a negative relation answer', () =>
  Effect.gen(function* sharingDenial() {
    expect(yield* decideWith({ kind: 'NO_RELATION', verified: true })).toMatchObject({
      currentness: 'OWNER_VERIFIED_CURRENT',
      outcome: 'UNAVAILABLE',
      reasons: ['INSUFFICIENT_REUSABLE_QUANTITY'],
    });
    expect(yield* decideWith({ kind: 'NO_RELATION', verified: false })).toMatchObject({
      currentness: 'INDETERMINATE',
      materialEvidence: [],
      outcome: 'INDETERMINATE',
    });
  }),
);

it.effect('retains a verified positive and shortage when the second Position is a current zero', () =>
  Effect.gen(function* multiplePositions() {
    for (const [amount, outcome] of [
      ['3', 'AVAILABLE'],
      ['1', 'UNAVAILABLE'],
    ] as const) {
      expect(yield* decideWith({ kind: 'TWO_POSITIONS' }, amount)).toMatchObject({
        currentness: 'OWNER_VERIFIED_CURRENT',
        outcome,
      });
    }
  }),
);

for (const mismatch of mismatches) {
  it.effect(`makes no stock claim when Inventory consistently answers with a different ${mismatch}`, () =>
    Effect.gen(function* mixedSnapshot() {
      for (const onHand of ['3', '1']) {
        const decision = yield* decideWith({ kind: 'MIXED', mismatch }, onHand);
        expect(decision, onHand).toMatchObject({
          currentness: 'INDETERMINATE',
          materialEvidence: [],
          outcome: 'INDETERMINATE',
          quantity: request.quantity,
          selection: request.selection,
        });
        const published = JSON.stringify(decision);
        for (const fact of [
          otherRef,
          'availability:other',
          'other-variant-meaning',
          'stock-proof-1',
          position.binding.bindingRef.resourceId,
          position.stockItem.stockItemRef.resourceId,
          position.position.ref.resourceId,
        ]) {
          expect(published).not.toContain(fact);
        }
      }
    }),
  );
}
