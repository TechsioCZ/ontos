import { StorefrontPurchaseEligibilityAnswerSchema } from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import type { StorefrontPurchaseEligibilityAnswer } from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import { AvailabilitySetRequestSchema } from '@app/availability-contracts/current-availability-values';
import { SelectionStockMeaningAnswerSchema } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type { SelectionStockMeaningAnswer } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import { purchasingContextResolutionOperation } from '@app/commerce-customer-context-contracts/purchasing-context-resolution';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { CatalogToStockBindingAnswerSchema } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import { CurrentRelevantStockPositionSetAnswerSchema } from '@app/inventory/api/current-relevant-stock-position-set';
import { CurrentStockEvidenceForAvailabilityAnswerSchema } from '@app/inventory/api/current-stock-evidence-for-availability';
import { StockSharingEligibilityAnswerSchema } from '@app/inventory/api/stock-sharing-eligibility-resolution';
import { ConfigProvider, DateTime, Effect, Option, Schema } from 'effect';

import { availabilityOwnerPorts } from '../../src/api/availability-owner-ports.ts';
import { currentAvailabilitySetCalls } from '../../src/api/current-availability-set.read.ts';
import { ok } from '../../src/services/availability-owner-set-call.ts';
import { availabilitySetService } from '../../src/services/availability-set.service.ts';
import { configuration, operationTime, position, subject, tenantId, unitRef } from './availability-decision.ts';

/*
 * The real set read, its ports and services over scripted owners. Every Variant has its own binding, Stock Item and
 * Position, so an answer handed to another Variant is refused by the evidence checks and cannot pass unnoticed.
 */

export type OwnerCall = keyof typeof currentAvailabilitySetCalls;

/** One owner call: which owner, the how-manieth call of it, and the Variants it covers. */
export interface OwnerAsked {
  readonly call: OwnerCall;
  readonly count: number;
  readonly variants: readonly number[];
}

export interface VariantFacts {
  /** What Catalog says of the Variant; STATED when left out. */
  readonly meaning?: SelectionStockMeaningAnswer['outcome'];
  /** Undefined while Inventory binds no Stock Item to the Variant. */
  readonly onHand: string | undefined;
  /** What Assortment decides about the Variant; ELIGIBLE when left out. */
  readonly purchase?: StorefrontPurchaseEligibilityAnswer['outcome'];
  /** Inventory knows the Stock Item and proves it holds no Position anywhere, as of goods only ordered on demand. */
  readonly unstocked?: true;
}

export interface SetWorld {
  /** Runs when an owner begins to read; its facts are those of that moment. */
  readonly beforeAnswer?: (asked: OwnerAsked) => Effect.Effect<void>;
  readonly factsOf: (variant: number) => VariantFacts;
  /** Replaces an owner's answer, for refusals and outages. */
  readonly refuse?: (asked: OwnerAsked) => Option.Option<CallOutcome<never>>;
  /** The whole quantity each item asks stock to cover; one unit when left out. */
  readonly requiredAmount?: string;
}

const seller = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const marketId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const id = (kind: number, variant: number) =>
  `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(variant).padStart(12, '0')}`;
const variantOf = ({ resourceId }: { readonly resourceId: string }) => Number(resourceId.slice(-12));
const ofNone = (): readonly number[] => [];
const ofSelection = ({
  selection,
}: {
  readonly selection: { readonly variantRef: { readonly resourceId: string } };
}) => [variantOf(selection.variantRef)];
const inventoryRef = (resourceType: string, kind: number, variant: number) => ({
  moduleId: 'commerce.inventory',
  resourceId: id(kind, variant),
  resourceType: `commerce.inventory.${resourceType}`,
  tenantId,
});
const meaningOf = (variant: number) => ({ id: `meaning-${variant}`, kind: 'PRODUCT_VARIANT' as const });
const selectionOf = (variant: number) => ({
  productRef: { ...subject.selection.productRef, resourceId: id(1, variant) },
  variantRef: { ...subject.selection.variantRef, resourceId: id(2, variant) },
});
const stockItemOf = (variant: number) => ({
  ...position.stockItem,
  exactSelectionMeaning: meaningOf(variant),
  stockItemRef: inventoryRef('stock-item', 3, variant),
});
const bindingRefOf = (variant: number) => inventoryRef('catalog-to-stock-binding', 4, variant);
const positionRefOf = (variant: number) => inventoryRef('stock-position', 5, variant);

const { contextVerification } = subject.purchasingContext;
const verifiedContext = Schema.decodeUnknownSync(purchasingContextResolutionOperation.response)({
  ...contextVerification,
  evidence: {
    ...contextVerification.evidence,
    verifiedScope: { channelId: 'B2C', legalEntityId: seller, marketId, tenantId },
  },
  request: {
    ...contextVerification.request,
    purchasingContext: {
      ...contextVerification.request.purchasingContext,
      channelId: 'B2C',
      marketId,
      sellingLegalEntityId: seller,
    },
  },
});

const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    authContextRef: 'session:test',
    authMethod: 'session',
    legalEntityId: seller,
    principalId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    tenantId,
    trustedStorefrontId: 'shop',
  }),
  correlationId: 'availability-set-calls',
};

const evidenceOf = (variant: number, amount: string) => {
  const onHand = { ...position.position.onHand, _tag: 'CURRENT', quantity: { amount, unitRef } };
  const stockItem = stockItemOf(variant);
  return Schema.decodeUnknownSync(Schema.toType(CurrentStockEvidenceForAvailabilityAnswerSchema))({
    evidence: {
      ...position,
      binding: {
        ...position.binding,
        bindingRef: bindingRefOf(variant),
        catalogSelection: selectionOf(variant),
        exactSelectionMeaning: meaningOf(variant),
        stockItemRef: stockItem.stockItemRef,
      },
      position: {
        ...position.position,
        onHand,
        ref: positionRefOf(variant),
        scope: { ...position.position.scope, stockItemRef: stockItem.stockItemRef },
      },
      sourceEvidence: { ...position.sourceEvidence, onHand },
      stockItem,
    },
    outcome: 'EVIDENCE',
  });
};

export const setOf = (variants: readonly number[], requiredAmount?: string) =>
  Schema.decodeUnknownSync(AvailabilitySetRequestSchema)({
    contextResolutionRef: contextVerification.request.purchasingContext.contextRef,
    items: variants.map((variant) => {
      const item = { selection: selectionOf(variant), unitRef };
      return requiredAmount === undefined ? item : { ...item, requiredAmount };
    }),
  });

const outcomeOf = <Input, Answer>(
  refused: Option.Option<CallOutcome<never>>,
  input: Input,
  answer: (input: Input) => Answer,
): CallOutcome<Answer> => (Option.isSome(refused) ? refused.value : ok(answer(input)));

/** Answers the set and tells which owner was called, in order, and what each call asked. */
export const answerSet = Effect.fnUntraced(
  function* answerSet(
    variants: readonly number[],
    { beforeAnswer = () => Effect.void, factsOf, refuse = () => Option.none(), requiredAmount }: SetWorld,
  ) {
    const counts = new Map<OwnerCall, number>();
    const answering =
      <Input, Answer>(
        call: OwnerCall,
        covered: (input: Input) => readonly number[],
        answer: (input: Input) => Answer,
      ) =>
      (input: Input): Effect.Effect<CallOutcome<Answer>> => {
        const count = (counts.get(call) ?? 0) + 1;
        counts.set(call, count);
        const asked = { call, count, variants: covered(input) };
        return beforeAnswer(asked).pipe(Effect.map(() => outcomeOf(refuse(asked), input, answer)));
      };
    const standIn = makeExecutionStandIn(currentAvailabilitySetCalls, {
      answers: {
        assortment: answering(
          'assortment',
          ({ items }) => items.flatMap(ofSelection),
          ({ items }) => ({
            answers: items.flatMap(ofSelection).map((variant) => {
              const { purchase = 'ELIGIBLE' } = factsOf(variant);
              return Schema.decodeUnknownSync(StorefrontPurchaseEligibilityAnswerSchema)(
                purchase === 'ELIGIBLE' || purchase === 'INELIGIBLE'
                  ? {
                      decidedAt: operationTime,
                      decisionEvidenceId: id(9, variant),
                      outcome: purchase,
                      sourceRevisionRefs: [`commerce.assortment.rule-revision:${variant}`],
                    }
                  : { outcome: purchase },
              );
            }),
          }),
        ),
        backendConfiguration: answering('backendConfiguration', ofNone, () => ({ configuration })),
        binding: answering(
          'binding',
          ({ demands }) => demands.map(({ catalogSelection }) => variantOf(catalogSelection.variantRef)),
          ({ customerConfigurationId, demands }) => ({
            answers: demands.map((demand) => {
              const variant = variantOf(demand.catalogSelection.variantRef);
              return Schema.decodeUnknownSync(Schema.toType(CatalogToStockBindingAnswerSchema))(
                factsOf(variant).onHand === undefined
                  ? { outcome: 'NOT_FOUND' }
                  : {
                      outcome: 'RESOLVED',
                      resolution: { ...demand, bindingRef: bindingRefOf(variant), stockItem: stockItemOf(variant) },
                    },
              );
            }),
            customerConfigurationId,
          }),
        ),
        positionSet: answering(
          'positionSet',
          ({ questions }) => questions.map((question) => variantOf(question.scope.stockItemRef)),
          ({ questions }) => ({
            answers: questions.map(({ previousCompleteness, scope: { stockItemRef } }) =>
              Schema.decodeUnknownSync(CurrentRelevantStockPositionSetAnswerSchema)({
                completeness: {
                  observedAt: operationTime,
                  ownerRevision: `set-${variantOf(stockItemRef)}`,
                  scope: {
                    declaredScopeRef: `declared-${variantOf(stockItemRef)}`,
                    kind: 'SAFELY_BROADER_SCOPE',
                    predicateRef: `predicate-${variantOf(stockItemRef)}`,
                  },
                },
                outcome: 'COMPLETE',
                positionRefs:
                  factsOf(variantOf(stockItemRef)).unstocked === true ? [] : [positionRefOf(variantOf(stockItemRef))],
                previousProof: previousCompleteness === undefined ? 'NOT_REQUESTED' : 'CURRENT',
                sharingEligibility: 'NOT_EVALUATED',
                verificationRule: 'OWNER_REVALIDATION_REQUIRED_AT_EACH_USE',
              }),
            ),
          }),
        ),
        purchasingContext: answering('purchasingContext', ofNone, () => verifiedContext),
        selectionMeaning: answering(
          'selectionMeaning',
          ({ items }) => items.flatMap(ofSelection),
          ({ items }) => ({
            answers: items.flatMap(ofSelection).map((variant) => {
              const { meaning = 'STATED' } = factsOf(variant);
              return Schema.decodeUnknownSync(SelectionStockMeaningAnswerSchema)(
                meaning === 'STATED'
                  ? {
                      assessedAt: operationTime,
                      exactSelectionMeaning: meaningOf(variant),
                      outcome: 'STATED',
                      sourceRevisionRefs: [`commerce.catalog.variant:${variant}@1`],
                    }
                  : { outcome: meaning },
              );
            }),
          }),
        ),
        sharing: answering(
          'sharing',
          ({ scopes }) => scopes.map(({ positionRef }) => variantOf(positionRef)),
          ({ scopes }) => ({
            answers: scopes.map(({ positionRef }) =>
              Schema.decodeUnknownSync(Schema.toType(StockSharingEligibilityAnswerSchema))({
                decision: {
                  applicableRelationRefs: [inventoryRef('stock-sharing-eligibility', 6, variantOf(positionRef))],
                  contextEvidenceRef: contextVerification.evidence.verificationRef,
                  outcome: 'ELIGIBLE',
                  positionRef,
                  rule: 'POSITIVE_CURRENT_RELATION_UNION',
                },
                outcome: 'ELIGIBLE',
              }),
            ),
          }),
        ),
        stockEvidence: answering(
          'stockEvidence',
          ({ positionRefs }) => positionRefs.map(variantOf),
          ({ positionRefs }) => ({
            answers: positionRefs.map((ref) => evidenceOf(variantOf(ref), factsOf(variantOf(ref)).onHand ?? '0')),
          }),
        ),
      },
      operationAt: DateTime.makeUnsafe(operationTime),
      services: () => ({}),
    });
    const { ports, purchasingContext, rounds } = yield* availabilityOwnerPorts({ call: standIn.call, scope });
    const response = yield* availabilitySetService(
      setOf(variants, requiredAmount),
      { purchasingContext, rounds },
      scope,
    ).pipe(Effect.provideContext(ports));
    return { calls: Object.fromEntries(counts), response };
  },
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown({
      ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS: JSON.stringify([{ customerConfigurationId: 'customer', tenantId }]),
    }),
  ),
);
