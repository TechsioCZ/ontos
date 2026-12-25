import type { OperationalScope } from '@app/core-runtime';
import type { QuantityBasisCompatibilityRequest } from '@app/catalog/api/quantity-basis-compatibility';
import type { QuantityBasisCompatibilityQuestion } from '@app/catalog-selection-contracts/quantity-basis-compatibility';
import { QuantityBasisCompatibilityQuestionSchema } from '@app/catalog-selection-contracts/quantity-basis-compatibility';
import { QuantityBasisCompatibilityAnswerSchema } from '@app/catalog/api/quantity-basis-compatibility';
import { executeQuantityBasisCompatibilityWithAuthorization } from '@app/catalog/api/quantity-basis-compatibility-client';
import { CatalogQuantityBasisSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { priceDecimalValuesEqual } from '@app/pricing-contracts/domain/price-definition';
import { PricingCatalogQuantityBasisDecisionSchema } from '@app/pricing-contracts/domain/quantity-unit-package-basis';
import type { PricingCatalogQuantityBasisDecision } from '@app/pricing-contracts/domain/quantity-unit-package-basis';
import { Context, DateTime, Effect, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { PricingCatalogSelectionUnavailable } from '../../shared/domain/pricing-catalog-selection-unavailable.ts';
import { acquireOwnerGatewayConnection } from './owner-gateway-connection.ts';
import type { OwnerGatewayConnectionAcquire } from './owner-gateway-connection.ts';
import { catalogAnswers, openCatalogQuantityRead } from './shared-owner-read.ts';

type QuantityBasisCompatibilityClientEffect = ReturnType<typeof executeQuantityBasisCompatibilityWithAuthorization>;
type QuantityBasisCompatibilityClientFailure =
  QuantityBasisCompatibilityClientEffect extends Effect.Effect<unknown, infer Failure, unknown> ? Failure : never;
type QuantityBasisCompatibilityExecutor = (
  payload: QuantityBasisCompatibilityRequest,
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: { readonly baseUrl: URL; readonly compositionRevision: string },
) => Effect.Effect<unknown, QuantityBasisCompatibilityClientFailure>;

export interface CatalogQuantityBasisCompatibilityPort {
  readonly assess: (
    request: QuantityBasisCompatibilityQuestion,
  ) => Effect.Effect<PricingCatalogQuantityBasisDecision, PricingCatalogSelectionUnavailable>;
}

class CatalogQuantityBasisCompatibilityService extends Context.Service<
  CatalogQuantityBasisCompatibilityService,
  CatalogQuantityBasisCompatibilityPort
>()('@app/pricing/integrations/catalog-quantity-basis-compatibility/CatalogQuantityBasisCompatibilityService') {}

const executeAuthorizedCompatibility: QuantityBasisCompatibilityExecutor = (
  payload,
  credential,
  requestCorrelation,
  options,
) =>
  executeQuantityBasisCompatibilityWithAuthorization(payload, Redacted.value(credential), requestCorrelation, options);

const unavailable = (reason: string, cause?: unknown): PricingCatalogSelectionUnavailable => {
  const failure = new PricingCatalogSelectionUnavailable({
    code: 'pricing_catalog_selection_unavailable',
    reason,
    retryable: true,
  });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
};

const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const sameBasis = Schema.toEquivalence(CatalogQuantityBasisSchema);
const instantAtOrAfter = (later: string, earlier: string): boolean =>
  DateTime.Order(DateTime.makeUnsafe(later), DateTime.makeUnsafe(earlier)) >= 0;
const instantBefore = (earlier: string, later: string): boolean =>
  DateTime.Order(DateTime.makeUnsafe(earlier), DateTime.makeUnsafe(later)) < 0;

const sameEndpoint = (
  left: { readonly quantity: string; readonly quantityBasis: typeof CatalogQuantityBasisSchema.Type },
  right: { readonly quantity: string; readonly quantityBasis: typeof CatalogQuantityBasisSchema.Type },
): boolean =>
  priceDecimalValuesEqual(left.quantity, right.quantity) && sameBasis(left.quantityBasis, right.quantityBasis);

const ownerEvidenceBindsRequest = (
  decision: Exclude<PricingCatalogQuantityBasisDecision, { readonly outcome: 'UNAVAILABLE' }>,
  request: QuantityBasisCompatibilityQuestion,
): boolean => {
  if (!('selection' in decision)) {
    return decision.effectiveAt === request.effectiveAt;
  }
  return (
    sameSelection(decision.selection, request.handoff.selection) &&
    decision.effectiveAt === request.effectiveAt &&
    decision.requestedOwnerRevision === request.handoff.ownerRevision &&
    instantAtOrAfter(decision.observedAt, decision.effectiveAt) &&
    decision.completeness.observedAt === decision.observedAt &&
    decision.completeness.ownerRevision === decision.ownerRevision
  );
};

const successBindsRequest = (
  decision: Extract<
    PricingCatalogQuantityBasisDecision,
    { readonly outcome: 'COMPATIBLE_CONVERSION' | 'NO_CONVERSION_REQUIRED' }
  >,
  request: QuantityBasisCompatibilityQuestion,
): boolean => {
  const expectedTier = request.tier;
  const decidedTier = decision.endpoints.tier;
  return (
    ownerEvidenceBindsRequest(decision, request) &&
    decision.hierarchyRevision === request.handoff.hierarchyRevision &&
    decision.equivalentSelectionKey === request.handoff.equivalentSelectionKey &&
    sameEndpoint(decision.endpoints.requested, {
      quantity: request.handoff.quantity.requested,
      quantityBasis: request.handoff.quantityBasis,
    }) &&
    sameEndpoint(decision.endpoints.purchase, {
      quantity: request.handoff.quantity.resulting,
      quantityBasis: request.handoff.quantityBasis,
    }) &&
    sameEndpoint(decision.endpoints.price, request.price) &&
    (expectedTier === undefined
      ? decidedTier === undefined
      : decidedTier !== undefined && sameEndpoint(decidedTier, expectedTier))
  );
};

/** Create one per Read: the lines and purchases it evaluates together put their questions in one Catalog call. */
export const makeCatalogQuantityBasisCompatibilityPort = (dependencies: {
  readonly acquire: OwnerGatewayConnectionAcquire;
  readonly context: {
    readonly compositionRevision: string;
    readonly legalEntityId: string;
    readonly requestCorrelation: string;
    readonly scope: OperationalScope;
    readonly tenantId: string;
  };
  readonly execute: QuantityBasisCompatibilityExecutor;
}): CatalogQuantityBasisCompatibilityPort => {
  const ask = openCatalogQuantityRead();
  return CatalogQuantityBasisCompatibilityService.of({
    assess: Effect.fn('CatalogQuantityBasisCompatibilityPort.assess')(function* assess(request) {
      const payload = yield* Schema.decodeEffect(QuantityBasisCompatibilityQuestionSchema)(request).pipe(
        Effect.mapError((cause) => unavailable('Catalog Quantity-basis request is invalid', cause)),
      );
      if (payload.handoff.selection.productRef.tenantId !== dependencies.context.tenantId) {
        return yield* unavailable('Catalog Quantity-basis request is outside the trusted Tenant');
      }
      const { compositionRevision, requestCorrelation, scope } = dependencies.context;
      const ownerResponse = yield* ask(
        { compositionRevision, correlation: requestCorrelation, payload, phase: 'ATTEMPT', scope },
        dependencies
          .acquire({
            audience: 'catalog',
            compositionRevision,
            legalEntityScope: 'subject',
            requestCorrelation,
            scope,
          })
          .pipe(Effect.mapError((cause) => unavailable('Catalog Quantity-basis compatibility is unavailable', cause))),
        ({ baseUrl, credential }, questions) =>
          dependencies.execute({ questions }, credential, requestCorrelation, { baseUrl, compositionRevision }).pipe(
            catalogAnswers(questions),
            Effect.mapError((cause) => unavailable('Catalog Quantity-basis compatibility is unavailable', cause)),
          ),
      );
      const decodedOwner = yield* Schema.decodeUnknownEffect(QuantityBasisCompatibilityAnswerSchema, {
        onExcessProperty: 'error',
      })(ownerResponse).pipe(
        Effect.mapError((cause) => unavailable('Catalog returned malformed Quantity-basis evidence', cause)),
      );
      if (decodedOwner.outcome === 'UNAVAILABLE') {
        if (decodedOwner.effectiveAt !== payload.effectiveAt) {
          return yield* unavailable('Catalog Quantity-basis unavailability does not bind the exact request');
        }
        return decodedOwner;
      }
      const decision = yield* Schema.decodeEffect(PricingCatalogQuantityBasisDecisionSchema)(decodedOwner).pipe(
        Effect.mapError((cause) => unavailable('Catalog returned unverifiable Quantity-basis evidence', cause)),
      );
      if (decision.outcome === 'UNAVAILABLE') {
        return yield* unavailable('Catalog returned an incoherent Quantity-basis unavailability');
      }
      if (!('selection' in decision)) {
        return decision.effectiveAt === payload.effectiveAt
          ? decision
          : yield* unavailable('Catalog Quantity-basis failure does not bind the exact request');
      }
      if (
        !ownerEvidenceBindsRequest(decision, payload) ||
        decision.currentness.status !== 'CURRENT' ||
        decision.currentness.observedAt !== decision.observedAt ||
        decision.currentness.ownerRevision !== decision.ownerRevision ||
        decision.currentness.validUntil !== decision.completeness.nextApplicabilityBoundary ||
        (decision.currentness.validUntil !== undefined &&
          !instantBefore(decision.observedAt, decision.currentness.validUntil))
      ) {
        return yield* unavailable('Catalog Quantity-basis evidence does not bind the trusted Current handoff');
      }
      if (
        (decision.outcome === 'NO_CONVERSION_REQUIRED' || decision.outcome === 'COMPATIBLE_CONVERSION') &&
        !successBindsRequest(decision, payload)
      ) {
        return yield* unavailable('Catalog Quantity-basis success does not bind the exact request');
      }
      return decision;
    }),
  });
};

export const catalogQuantityBasisCompatibilityPortFromEnvironment = Effect.fn(
  'catalogQuantityBasisCompatibilityPortFromEnvironment',
)(function* catalogQuantityBasisCompatibilityPortFromEnvironment(
  context: {
    readonly compositionRevision: string;
    readonly legalEntityId: string;
    readonly requestCorrelation: string;
    readonly scope: OperationalScope;
    readonly tenantId: string;
  },
  execute: QuantityBasisCompatibilityExecutor = executeAuthorizedCompatibility,
): Effect.fn.Return<CatalogQuantityBasisCompatibilityPort, never, SecureRandom.SecureRandom> {
  const crypto = yield* SecureRandom.SecureRandom;
  return makeCatalogQuantityBasisCompatibilityPort({
    acquire: (input) => acquireOwnerGatewayConnection(input, crypto),
    context,
    execute,
  });
});
