import { PublicationDisclosureResponseSchema } from '@app/assortment-contracts/publication-disclosure';
import type { PublicationDisclosureResponse } from '@app/assortment-contracts/publication-disclosure';
import {
  PublicationAvailabilityRequestSchema,
  PublicationAvailabilityResponseSchema,
} from '@app/availability-contracts/publication-availability';
import { CatalogPublicationSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import type { CatalogPublicationSourceResponse } from '@app/catalog-selection-contracts/catalog-publication-source';
import { ResolveCommerceMarketResponseSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { OperationalScope } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { CatalogToStockBindingAnswerSchema } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import { CurrentRelevantStockPositionSetAnswerSchema } from '@app/inventory/api/current-relevant-stock-position-set';
import { CurrentStockEvidenceForAvailabilityAnswerSchema } from '@app/inventory/api/current-stock-evidence-for-availability';
import { CustomerConfigurationIdSchema } from '@app/inventory/launch-scope';
import { StockSharingEligibilityAnswerSchema } from '@app/inventory/api/stock-sharing-eligibility-resolution';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { DateTime, Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  admitsStorefront,
  publicationAvailabilityCalls,
  runPublicationAvailability,
} from '../../src/api/publication-availability.read.ts';
import { publicationAvailabilityService } from '../../src/services/publication-availability.service.ts';
import type { PublicationAvailabilityExecution } from '../../src/services/publication-availability.service.ts';
import { inventoryReadsOf } from '../support/availability-inventory-reads.ts';
import type { InventoryItemReads } from '../support/availability-inventory-reads.ts';
import { configuration, position, subject, tenantId, unitRef } from '../support/availability-decision.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * Whether anyone may get one public offer now (#1722, #1731, #1745): the Market, Catalog, Assortment and Inventory
 * facts it rests on, and that nothing an owner cannot say becomes a statement about stock.
 */

const seller = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const marketId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const at = '2026-10-05T12:00:00.000Z';
const boundary = '2026-10-06T00:00:00.000Z';
const productId = subject.selection.productRef.resourceId;
const variantId = subject.selection.variantRef.resourceId;

const sessionScope: OperationalScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    authContextRef: 'session:test',
    authMethod: 'session',
    legalEntityId: seller,
    principalId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    tenantId,
  }),
  correlationId: 'publication-availability-test',
};

const requestInput = {
  channel: 'B2C',
  marketId,
  quantity: { amount: '2', unit: 'ks' },
  selection: { productId, variantId },
  storefrontAppId: 'shop-cz',
  storefrontApplicationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
};
const request = Schema.decodeUnknownSync(PublicationAvailabilityRequestSchema)(requestInput);

const ok = <Value>(value: Value): CallOutcome<Value> => ({ _tag: 'Ok', value });
const unavailable = { _tag: 'Unavailable' as const, reason: 'down', retryable: true };

const marketRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.market-catalog',
  resourceId,
  resourceType,
  tenantId,
});
const resolvedMarket = Schema.decodeUnknownSync(ResolveCommerceMarketResponseSchema)({
  associationRevision: 1,
  completenessEvidence: {
    observedAt: at,
    ownerRevision: 'markets:1',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: 'market-resolution' },
  },
  effectiveAt: at,
  evaluatedAt: at,
  marketDefinitionRevisionRef: marketRef('commerce.market-catalog.market-definition-revision', 'definition-1'),
  outcome: 'MARKET_RESOLVED',
  selectedTuple: {
    associationRef: marketRef('commerce.market-catalog.storefront-association', 'association-1'),
    associationRevision: 1,
    channel: 'B2C',
    marketDefinitionRevisionRef: marketRef('commerce.market-catalog.market-definition-revision', 'definition-1'),
    marketRef: marketRef('commerce.market-catalog.market', marketId),
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: seller,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    supportedLocales: ['cs'],
  },
  selectionSource: 'EXPLICIT',
});

const catalogState = {
  basis: { discoveryEpoch: '7', discoveryIncarnation: tenantId, publicationEpoch: '9', tenantId },
  observedAt: '2026-10-05T12:00:00.000000Z',
};
interface StatedMeaning {
  readonly exactSelectionMeaning?: {
    readonly id: string;
    readonly kind: 'PACKAGE_OPTION' | 'PRODUCT_VARIANT';
    readonly packageContent?: { readonly packageDefinitionId: string; readonly revision: number };
  };
}
const stated = {
  // The Catalog states the exact meaning the inventory fixture binds the Variant under.
  exactSelectionMeaning: { id: 'variant-meaning', kind: 'PRODUCT_VARIANT' as const },
};
const quantified = (meaning: StatedMeaning) =>
  Schema.decodeUnknownSync(CatalogPublicationSourceResponseSchema)({
    ...catalogState,
    ...meaning,
    kind: 'quantified',
    quantityBasis: {
      divisible: false,
      packageDefinitionId: seller,
      step: '1',
      unitId: unitRef.resourceId,
      unitRuleRevision: 1,
    },
    selection: { productId, quantity: { amount: '1', unit: 'ks' }, variantId },
  });

const purchase = (outcome: 'ELIGIBLE' | 'INDETERMINATE' | 'NOT_ELIGIBLE') =>
  Schema.decodeUnknownSync(PublicationDisclosureResponseSchema)({
    kind: 'purchase',
    observedAt: at,
    outcome,
    position: { generation: seller, tenantId, validUntil: boundary },
    productId,
    variantId,
  });

const positionSet = Schema.decodeUnknownSync(CurrentRelevantStockPositionSetAnswerSchema)({
  completeness: {
    observedAt: at,
    ownerRevision: 'set-1',
    scope: {
      declaredScopeRef: 'inventory-item-unit-backend-current-positions:v1:controlled',
      kind: 'SAFELY_BROADER_SCOPE',
      predicateRef: 'positions',
    },
  },
  outcome: 'COMPLETE',
  positionRefs: [position.position.ref],
  previousProof: 'NOT_REQUESTED',
  sharingEligibility: 'NOT_EVALUATED',
  verificationRule: 'OWNER_REVALIDATION_REQUIRED_AT_EACH_USE',
});

const shared = Schema.decodeUnknownSync(StockSharingEligibilityAnswerSchema)({
  decision: {
    applicableRelationRefs: [
      {
        moduleId: 'commerce.inventory',
        resourceId: seller,
        resourceType: 'commerce.inventory.stock-sharing-eligibility',
        tenantId,
      },
    ],
    contextEvidenceRef: 'commerce.market-catalog.storefront-association:association-1:r1',
    outcome: 'ELIGIBLE',
    positionRef: position.position.ref,
    rule: 'POSITIVE_CURRENT_RELATION_UNION',
  },
  outcome: 'ELIGIBLE',
});

const stocked = (
  amount: string,
  meaning: { readonly id: string; readonly kind: 'PACKAGE_OPTION' | 'PRODUCT_VARIANT' } = stated.exactSelectionMeaning,
): InventoryItemReads => {
  const onHand = { ...position.position.onHand, quantity: { amount, unitRef } };
  // The evidence binds the exact Selection Inventory was asked to hold.
  let held: unknown = position.binding.catalogSelection;
  return {
    backendConfiguration: () => Effect.succeed(ok({ configuration })),
    binding: ({ customerConfigurationId, demand }) => {
      held = demand.catalogSelection;
      return Effect.succeed(
        ok({
          answer: Schema.decodeUnknownSync(Schema.toType(CatalogToStockBindingAnswerSchema))({
            outcome: 'RESOLVED',
            resolution: {
              bindingRef: position.binding.bindingRef,
              catalogSelection: demand.catalogSelection,
              exactSelectionMeaning: demand.exactSelectionMeaning,
              purchaseDemandOccurrenceId: demand.purchaseDemandOccurrenceId,
              quantity: demand.quantity,
              stockItem: {
                ...position.stockItem,
                exactSelectionMeaning: { ...position.stockItem.exactSelectionMeaning, ...meaning },
              },
              unitRef,
            },
          }),
          customerConfigurationId,
        }),
      );
    },
    positionSet: () => Effect.succeed(ok(positionSet)),
    sharing: () => Effect.succeed(ok(shared)),
    stockEvidence: () =>
      Effect.succeed(
        ok(
          Schema.decodeUnknownSync(Schema.toType(CurrentStockEvidenceForAvailabilityAnswerSchema))({
            evidence: {
              ...position,
              binding: {
                ...position.binding,
                catalogSelection: held,
                exactSelectionMeaning: { ...position.binding.exactSelectionMeaning, ...meaning },
              },
              position: { ...position.position, onHand },
              sourceEvidence: { ...position.sourceEvidence, onHand },
              stockItem: {
                ...position.stockItem,
                exactSelectionMeaning: { ...position.stockItem.exactSelectionMeaning, ...meaning },
              },
            },
            outcome: 'EVIDENCE',
          }),
        ),
      ),
  };
};

interface World {
  readonly catalog?: CatalogPublicationSourceResponse;
  readonly market?: CallOutcome<typeof resolvedMarket>;
  readonly purchase?: PublicationDisclosureResponse;
}

const execution = ({
  catalog = quantified(stated),
  market = ok(resolvedMarket),
  purchase: answer = purchase('ELIGIBLE'),
}: World = {}): PublicationAvailabilityExecution => ({
  catalog: () => Effect.succeed(ok(catalog)),
  customerConfigurationId: Option.some(Schema.decodeUnknownSync(CustomerConfigurationIdSchema)('customer')),
  disclosure: () => Effect.succeed(ok(answer)),
  inventory: inventoryReadsOf(stocked('5')),
  market: () => Effect.succeed(market),
  scope: sessionScope,
});

const answerOf = (world: PublicationAvailabilityExecution) =>
  publicationAvailabilityService(request, world).pipe(
    Effect.map((response) => {
      Schema.encodeSync(PublicationAvailabilityResponseSchema)(response);
      return response;
    }),
  );

const conclusion = (world: PublicationAvailabilityExecution) =>
  answerOf(world).pipe(Effect.map(({ outcome, reason }) => ({ outcome, reason })));

interface Publication {
  readonly channels?: readonly string[];
  readonly storefrontApplicationId?: string;
}

/** The Registry's Current application of the asked request, publishing its B2B Channel unless told otherwise. */
const registered = ({ channels = ['B2B'], storefrontApplicationId = request.storefrontApplicationId }: Publication) =>
  Schema.decodeUnknownSync(CurrentStorefrontApplicationResponseSchema)({
    allowedChannels: ['B2B', 'B2C'],
    allowedOrigins: [],
    effectiveAt: at,
    effectiveInterval: { effectiveFrom: at },
    lifecycle: 'ACTIVE',
    observedAt: at,
    outcome: 'CURRENT',
    ownerRevision: 'storefront-application:revision',
    publicPublicationChannels: channels,
    requestedChannel: 'B2B',
    storefrontAppId: 'shop-cz',
    storefrontApplicationId,
    tenantId,
  });

/** The scope Core builds for a call another module relays. */
const relayed = (appId: string, scope: OperationalScope = sessionScope) =>
  trustVerifiedGatewayPrincipalContext(scope, 'a'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: sessionScope.principalId,
  });

/** Whether the read admits the scope, and which owners it asks when the first one does not answer. */
const askedFrom = Effect.fnUntraced(function* askedFrom(scope: OperationalScope) {
  const standIn = makeExecutionStandIn(publicationAvailabilityCalls, {
    answers: { market: () => Effect.succeed(unavailable) },
    operationAt: DateTime.makeUnsafe(at),
    services: () => ({}),
  });
  const result = yield* runPublicationAvailability(request, { call: standIn.call, scope }).pipe(Effect.result);
  return {
    admitted: Result.isSuccess(result),
    calls: standIn.steps.flatMap((step) => (step.kind === 'call' ? [step.name] : [])),
  };
});

describe('Publication availability', () => {
  it.effect('leaves an offer out only on an owner statement that nobody may get it', () =>
    Effect.gen(function* verify() {
      expect(
        yield* conclusion(
          execution({ market: ok({ outcome: 'MARKET_NOT_ACTIVE', reason: 'The Market is not active' }) }),
        ),
      ).toEqual({ outcome: 'NOT_OFFERED', reason: 'NOT_SERVED' });
      for (const [kind, reason] of [
        ['not_found', 'NOT_FOUND'],
        ['not_sellable', 'NOT_SELLABLE'],
      ] as const) {
        const catalog = yield* Schema.decodeUnknownEffect(CatalogPublicationSourceResponseSchema)({
          ...catalogState,
          kind,
        });
        expect(yield* conclusion(execution({ catalog }))).toEqual({ outcome: 'NOT_OFFERED', reason });
      }
      const refused = yield* answerOf(execution({ purchase: purchase('NOT_ELIGIBLE') }));
      expect(refused).toMatchObject({ outcome: 'NOT_OFFERED', reason: 'NOT_ELIGIBLE' });
      expect(refused.validUntil).toEqual(DateTime.makeUnsafe(boundary));
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('states nothing about stock when an owner states nothing', () =>
    Effect.gen(function* verify() {
      const cases: readonly (readonly [PublicationAvailabilityExecution, string])[] = [
        [execution({ market: unavailable }), 'OWNER_UNAVAILABLE'],
        [execution({ catalog: quantified({}) }), 'SELECTION_MEANING_NOT_STATED'],
        [execution({ purchase: purchase('INDETERMINATE') }), 'OWNER_INDETERMINATE'],
        [{ ...execution(), disclosure: () => Effect.succeed(unavailable) }, 'OWNER_UNAVAILABLE'],
        [{ ...execution(), customerConfigurationId: Option.none() }, 'OWNER_UNAVAILABLE'],
        [
          {
            ...execution(),
            inventory: inventoryReadsOf({ ...stocked('5'), backendConfiguration: () => Effect.succeed(unavailable) }),
          },
          'OWNER_UNAVAILABLE',
        ],
      ];
      for (const [world, reason] of cases) {
        const answer = yield* answerOf(world);
        expect(answer).toMatchObject({ outcome: 'INDETERMINATE', reason });
        expect(answer.validUntil).toBeUndefined();
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers from the stock Inventory shares into the publication context, and no longer than owners say', () =>
    Effect.gen(function* verify() {
      const covered = yield* answerOf(execution());
      expect(covered).toMatchObject({ outcome: 'AVAILABLE', reason: 'STOCK_COVERS_QUANTITY' });
      expect(covered.validUntil).toEqual(DateTime.makeUnsafe(boundary));
      expect(yield* conclusion({ ...execution(), inventory: inventoryReadsOf(stocked('1')) })).toEqual({
        outcome: 'UNAVAILABLE',
        reason: 'STOCK_INSUFFICIENT',
      });
      const contexts: unknown[] = [];
      expect(
        yield* conclusion({
          ...execution(),
          inventory: inventoryReadsOf({
            ...stocked('5'),
            // Only Inventory's "no applicable relation" proves that a Position is not shared into this context.
            sharing: ({ commerceContextEvidence }) => {
              contexts.push(commerceContextEvidence);
              return Effect.succeed(
                ok({ outcome: 'NOT_ESTABLISHED' as const, reasonCode: 'NO_APPLICABLE_CURRENT_RELATION' as const }),
              );
            },
          }),
        }),
      ).toEqual({ outcome: 'UNAVAILABLE', reason: 'STOCK_INSUFFICIENT' });
      expect(contexts).toEqual([
        expect.objectContaining({ channel: 'B2C', status: 'CURRENT_OWNER_VERIFIED', tenantId }),
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('states coverage of the whole asked amount, with the stock that proves it', () =>
    Effect.gen(function* verify() {
      const cases = [
        ['5', { available: { amount: '5', unitRef }, coverage: 'COVERED', outcome: 'AVAILABLE' }],
        ['1', { available: { amount: '1', unitRef }, coverage: 'INSUFFICIENT', outcome: 'UNAVAILABLE' }],
        ['0', { available: { amount: '0', unitRef }, coverage: 'SOLD_OUT', outcome: 'UNAVAILABLE' }],
      ] as const;
      for (const [onHand, expected] of cases) {
        const answer = yield* answerOf({ ...execution(), inventory: inventoryReadsOf(stocked(onHand)) });
        expect(answer).toMatchObject({ ...expected, requiredAmount: '2' });
      }
      const unverifiable = yield* answerOf(execution({ market: unavailable }));
      expect(unverifiable).toMatchObject({ coverage: 'UNVERIFIABLE', outcome: 'INDETERMINATE', requiredAmount: '2' });
      expect(unverifiable).not.toHaveProperty('available');
      // Whatever the stock, an offer nobody may get has no coverage.
      expect(yield* answerOf(execution({ purchase: purchase('NOT_ELIGIBLE') }))).not.toHaveProperty('coverage');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers the staff member Merchandise relays, and no other subject or relay', () =>
    Effect.gen(function* verify() {
      // Its own rights answer: the Market is the first owner asked, and the Registry is not asked again.
      expect(yield* askedFrom(relayed('merchandise'))).toEqual({ admitted: true, calls: ['market'] });
      for (const refused of [
        relayed('commerce-search'),
        relayed('merchandise', { ...sessionScope, authMethod: 'api_key', trustedStorefrontId: 'shop-cz' }),
      ]) {
        expect(yield* askedFrom(refused)).toEqual({ admitted: false, calls: [] });
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('asks no owner for a person or a key no admitted module relays', () =>
    Effect.gen(function* verify() {
      const callers = [
        sessionScope,
        { ...sessionScope, authMethod: 'api_key' as const, trustedStorefrontId: 'shop-cz' },
        { ...sessionScope, authMethod: 'system' as const },
      ];
      for (const scope of callers) {
        const result = yield* runPublicationAvailability(request, {
          call: () => Effect.die('A refused caller reaches no owner'),
          scope,
        }).pipe(Effect.result);
        expect(Result.isFailure(result) && Schema.is(ReadPermissionDenied)(result.failure)).toBe(true);
      }
    }),
  );

  it.effect('answers the storefront edge only about the Current application that publishes the asked Channel', () =>
    Effect.gen(function* verify() {
      const edge = trustVerifiedGatewayPrincipalContext(
        { ...sessionScope, trustedStorefrontId: 'shop-cz' },
        'a'.repeat(64),
        undefined,
        { appId: 'commerce-storefront-api', buildMarker: 'test-build', principalId: sessionScope.principalId },
      );
      const question = yield* Schema.decodeUnknownEffect(PublicationAvailabilityRequestSchema)({
        ...requestInput,
        channel: 'B2B',
      });
      const admission = (scope: OperationalScope, publication: Publication = {}) =>
        Effect.gen(function* run() {
          let registryAsked = 0;
          const admitted = yield* admitsStorefront(question, scope, () => {
            registryAsked += 1;
            return Effect.succeed(ok(registered(publication)));
          });
          return { admitted, registryAsked };
        });
      for (const publication of [{ channels: [] }, { channels: ['B2C'] }, { storefrontApplicationId: seller }]) {
        expect(yield* admission(edge, publication)).toEqual({ admitted: false, registryAsked: 1 });
      }
      // The Registry is not even asked about a storefront the edge did not verify.
      expect(yield* admission({ ...sessionScope, trustedStorefrontId: 'shop-cz' })).toEqual({
        admitted: false,
        registryAsked: 0,
      });
      expect(yield* admission(edge)).toEqual({ admitted: true, registryAsked: 1 });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('asks every owner about a pack as that exact pack and content, never as its pieces', () =>
    Effect.gen(function* verify() {
      const packageDefinitionId = seller;
      const meaning = { id: 'catalog-package-option:pack-revision', kind: 'PACKAGE_OPTION' as const };
      const catalog = quantified({
        exactSelectionMeaning: { ...meaning, packageContent: { packageDefinitionId, revision: 3 } },
      });
      const inventory = stocked('5', meaning);
      const asked: unknown[] = [];
      const demanded: Parameters<typeof inventory.binding>[0]['demand'][] = [];
      const answer = yield* answerOf({
        ...execution({ catalog }),
        disclosure: (question) => {
          asked.push(question);
          return Effect.succeed(
            ok(
              Schema.decodeUnknownSync(PublicationDisclosureResponseSchema)({
                ...Schema.encodeSync(PublicationDisclosureResponseSchema)(purchase('ELIGIBLE')),
                packageOptionId: packageDefinitionId,
              }),
            ),
          );
        },
        inventory: inventoryReadsOf({
          ...inventory,
          binding: (question) => {
            demanded.push(question.demand);
            return inventory.binding(question);
          },
        }),
      });
      expect(answer).toMatchObject({ outcome: 'AVAILABLE', reason: 'STOCK_COVERS_QUANTITY' });
      expect(asked).toEqual([expect.objectContaining({ packageOptionId: packageDefinitionId })]);
      const packageRef = expect.objectContaining({ resourceId: packageDefinitionId });
      expect(demanded).toEqual([
        expect.objectContaining({
          catalogSelection: expect.objectContaining({
            packageOption: { contentRevision: { resourceRef: packageRef, revision: 3 }, optionRef: packageRef },
          }),
          exactSelectionMeaning: meaning,
        }),
      ]);
      // A disclosure that answers about the Variant on its own says nothing about the pack.
      expect(yield* conclusion(execution({ catalog }))).toMatchObject({ outcome: 'INDETERMINATE' });
      expect(yield* conclusion(execution({ catalog: quantified({ exactSelectionMeaning: meaning }) }))).toEqual({
        outcome: 'INDETERMINATE',
        reason: 'SELECTION_MEANING_NOT_STATED',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it('asks about a quantity above zero only', () => {
    const decode = Schema.decodeUnknownOption(PublicationAvailabilityRequestSchema);
    const encoded = Schema.encodeSync(PublicationAvailabilityRequestSchema)(request);
    const accepted = (amount: string) => Option.isSome(decode({ ...encoded, quantity: { amount, unit: 'ks' } }));
    expect(['1', '0.5', '12.00'].map(accepted)).toEqual([true, true, true]);
    expect(['0', '0.000', '-1', '1e3', 'many', ''].map(accepted)).toEqual([false, false, false, false, false, false]);
  });
});
