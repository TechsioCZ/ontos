import {
  CurrentMarketCatalogApi,
  currentMarketCatalogOperation,
} from '@app/commerce-market-catalog/api/current-market-catalog';
import type { CurrentMarketCatalogResponse } from '@app/commerce-market-catalog/api/current-market-catalog';
import {
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayScopeAssertion,
  requireModuleOperation,
  trustedNow,
} from '@app/core-runtime';
import type { ActionServicePreparationContext } from '@app/core-runtime';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import {
  CurrentStorefrontApplicationRequestSchema,
  currentStorefrontApplicationOperation,
} from '@app/storefront-registry-contracts/current-storefront-application';
import type { CurrentStorefrontApplicationResponse } from '@app/storefront-registry-contracts/current-storefront-application';
import { executeCurrentStorefrontApplicationWithAuthorization } from '@app/storefront-registry-contracts/current-storefront-application/client';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import {
  StockSharingEligibilityRejected,
  StockSharingEligibilitySubjectSchema,
} from '../../shared/domain/stock-sharing-eligibility.ts';
import type {
  StockSharingCommerceScopeValidator,
  StockSharingEligibilityScope,
  StockSharingEligibilitySubject,
} from '../../shared/domain/stock-sharing-eligibility.ts';
import { StockSharingEligibilityUnavailable } from '../../shared/domain/stock-sharing-eligibility-unavailable.ts';
import type { StockPositionPersistence } from '../persistence/stock-position-repository.ts';

const operations = ['establish', 'change'] as const;
type Operation = (typeof operations)[number];
const requirement = (operation: Operation, owner: 'market' | 'storefront') =>
  `commerce.inventory.requirement.${operation}-sharing-${owner}`;
export const stockSharingOwnerRequirements = operations.flatMap((operation) => {
  const entrypointKey = `commerce.inventory.${operation}-stock-sharing-eligibility`;
  const callers = [{ kind: 'person' as const, legalEntityScope: 'subject' as const }];
  return [
    {
      callers,
      condition: 'commerce.inventory.condition.sharing-seller-channel',
      entrypointKey,
      evidence: ['commerce.market-catalog.market-catalog.read'],
      key: requirement(operation, 'market'),
      provider: currentMarketCatalogOperation.provider,
    },
    {
      callers,
      condition: 'commerce.inventory.condition.sharing-restricted-storefront',
      entrypointKey,
      evidence: ['commerce.storefront-registry.storefront-application.read-current'],
      key: requirement(operation, 'storefront'),
      provider: currentStorefrontApplicationOperation.provider,
    },
  ];
});

export const sharingUnavailable = (cause?: unknown) =>
  Object.defineProperty(
    new StockSharingEligibilityUnavailable({
      code: 'stock_sharing_eligibility_unavailable',
      reason: 'Stock Sharing Eligibility persistence or owner validation is temporarily unavailable',
    }),
    'cause',
    { value: cause },
  );

const notCurrent = () =>
  new StockSharingEligibilityRejected({
    code: 'stock_sharing_eligibility_rejected',
    reason: 'COMMERCE_SCOPE_NOT_CURRENT',
  });

interface Selection {
  readonly effectiveAt: Parameters<StockSharingCommerceScopeValidator['validateCurrent']>[2];
  readonly positionRef: StockSharingEligibilityScope['positionRef'];
  readonly subject: StockSharingEligibilitySubject;
}

const sameSubject = Schema.toEquivalence(StockSharingEligibilitySubjectSchema);
const applies = (period: CurrentMarketCatalogResponse['markets'][number]['effectivePeriod'], at: string) =>
  DateTime.formatIso(period.startsAt) <= at && (period.endsAt === undefined || DateTime.formatIso(period.endsAt) > at);

/** A wildcard still needs an active Market for this seller and Channel. An app restriction also needs its association. */
const marketApplies = (catalog: CurrentMarketCatalogResponse, subject: StockSharingEligibilitySubject, at: string) => {
  const { channel, commerceMarketRef, sellingLegalEntityRef, storefrontRef } = subject;
  const { resourceId, tenantId } = sellingLegalEntityRef;
  return catalog.markets.some(
    (market) =>
      market.sellingLegalEntityRef.tenantId === tenantId &&
      market.sellingLegalEntityRef.resourceId === resourceId &&
      market.lifecycle === 'ACTIVE' &&
      market.channels.includes(channel) &&
      applies(market.effectivePeriod, at) &&
      (commerceMarketRef === undefined || market.marketRef.resourceId === commerceMarketRef.resourceId) &&
      (storefrontRef === undefined ||
        catalog.associations.some(
          (association) =>
            association.marketRef.tenantId === tenantId &&
            association.marketRef.resourceId === market.marketRef.resourceId &&
            association.marketDefinitionRevisionRef.resourceId === market.definitionRevisionRef.resourceId &&
            association.sellingLegalEntityRef.resourceId === resourceId &&
            association.channel === channel &&
            association.storefrontRef.appId === storefrontRef.appId &&
            applies(association.effectivePeriod, at),
        )),
  );
};

const registryApplies = (registry: CurrentStorefrontApplicationResponse, at: string) =>
  registry.outcome === 'CURRENT' &&
  registry.effectiveInterval.effectiveFrom <= at &&
  (registry.effectiveInterval.effectiveTo === undefined || registry.effectiveInterval.effectiveTo > at) &&
  (registry.nextApplicabilityBoundary === undefined || registry.nextApplicabilityBoundary > at);

const matchesRegistry = (
  registry: CurrentStorefrontApplicationResponse | undefined,
  subject: StockSharingEligibilitySubject,
  instant: string,
) => {
  const { channel, sellingLegalEntityRef, storefrontRef } = subject;
  if (storefrontRef === undefined) {
    return registry === undefined;
  }
  return (
    registry !== undefined &&
    registry.tenantId === sellingLegalEntityRef.tenantId &&
    String(registry.storefrontAppId) === storefrontRef.appId &&
    registry.requestedChannel === channel &&
    registry.effectiveAt === instant &&
    registry.outcome !== 'STALE' &&
    registry.outcome !== 'UNAVAILABLE' &&
    registry.outcome !== 'UNVERIFIABLE'
  );
};

// Same maximum age as Market's own association preflight; an earlier owner boundary always wins.
const preparedEvidenceLifetimeMs = 30_000;

/** Only local reads may run in validateCurrent. The owner responses belong to this invocation, not the process. */
export const preparedStockSharingCommerceValidator = (
  selection: Selection,
  observation: {
    readonly actionInvocationId: string;
    readonly at: DateTime.Utc;
    readonly catalog: CurrentMarketCatalogResponse;
    readonly registry?: CurrentStorefrontApplicationResponse;
  },
  positions: Pick<StockPositionPersistence, 'read'>,
): StockSharingCommerceScopeValidator => ({
  validateCurrent: Effect.fn('StockSharingCommerceScopeValidatorService.validateCurrent')(function* validateCurrent(
    scope: StockSharingEligibilityScope,
    subject: StockSharingEligibilitySubject,
    effectiveAt: string,
  ) {
    const { actionInvocationId, at, catalog, registry } = observation;
    const { resourceId, tenantId } = selection.subject.sellingLegalEntityRef;
    const instant = DateTime.formatIso(at);
    const now = yield* trustedNow.pipe(Effect.mapError(sharingUnavailable));
    const age = DateTime.toEpochMillis(now) - DateTime.toEpochMillis(at);
    const completeness = catalog.completenessEvidence;
    if (
      age < 0 ||
      age >= preparedEvidenceLifetimeMs ||
      !sameSubject(subject, selection.subject) ||
      effectiveAt !== selection.effectiveAt ||
      scope.positionRef.resourceId !== selection.positionRef.resourceId ||
      scope.positionRef.tenantId !== tenantId ||
      completeness.scope.kind !== 'EXACT_PREDICATE' ||
      completeness.scope.predicateRef !== `commerce.market-catalog.current:v1:${tenantId}:${resourceId}:${instant}` ||
      DateTime.Order(completeness.observedAt, catalog.observedAt) !== 0 ||
      DateTime.Order(catalog.observedAt, at) < 0
    ) {
      return yield* sharingUnavailable();
    }
    if (!matchesRegistry(registry, subject, instant)) {
      return yield* sharingUnavailable();
    }
    for (const time of [instant, effectiveAt, DateTime.formatIso(now)]) {
      if (!marketApplies(catalog, subject, time) || (registry !== undefined && !registryApplies(registry, time))) {
        return yield* notCurrent();
      }
    }
    // Inventory reads the selected backend together with the Position, including on Change where the payload has no scope.
    const position = yield* positions.read(scope.positionRef).pipe(Effect.mapError(sharingUnavailable));
    if (
      Option.isNone(position) ||
      position.value.lifecycle !== 'CURRENT' ||
      position.value.scope.customerConfigurationId !== scope.customerConfigurationId ||
      position.value.onHand.ownerConfigurationRef.resourceId !== scope.ownerConfigurationRef.resourceId
    ) {
      return yield* new StockSharingEligibilityRejected({
        code: 'stock_sharing_eligibility_rejected',
        reason: 'POSITION_SCOPE_MISMATCH',
      });
    }
    return {
      evidenceRef: `commerce.inventory.stock-sharing:${actionInvocationId}`,
      observedAt: DateTime.formatIso(catalog.observedAt),
      verification: 'OWNER_VERIFIED_CURRENT' as const,
    };
  }),
});

/** Core has already required an active company of this Tenant. Relay only that verified company and person. */
export const observeStockSharingCommerceScope = Effect.fn('StockSharingCommerceScopeValidatorService.observe')(
  function* observe(operation: Operation, selection: Selection, context: ActionServicePreparationContext) {
    const { actionInvocationId, compositionRevision, scope } = context;
    const { channel, sellingLegalEntityRef, storefrontRef } = selection.subject;
    if (
      scope.tenantId !== sellingLegalEntityRef.tenantId ||
      scope.tenantId !== selection.positionRef.tenantId ||
      scope.legalEntityId !== sellingLegalEntityRef.resourceId
    ) {
      return yield* notCurrent();
    }
    if (
      readVerifiedGatewayScopeAssertion(scope)?.audience !== 'inventory' ||
      readVerifiedGatewayCompositionRevision(scope) !== compositionRevision
    ) {
      return yield* sharingUnavailable();
    }
    const crypto = yield* SecureRandom.SecureRandom;
    const delegate = Effect.fnUntraced(function* delegate(owner: 'market' | 'storefront', audience: string) {
      yield* requireModuleOperation(requirement(operation, owner));
      const admitted = yield* acquireDelegatedGatewayContext(
        {
          audience,
          callingAppId: 'inventory',
          legalEntityScope: 'subject',
          requestCorrelation: scope.correlationId,
          subject: { _tag: 'Assertion', scope },
        },
        crypto,
      );
      if (admitted.compositionRevision !== compositionRevision) {
        return yield* sharingUnavailable();
      }
      return admitted;
    }, Effect.mapError(sharingUnavailable));
    const market = yield* delegate('market', 'commerce-market-catalog');
    const client = yield* makeGovernedEffectBffClient(
      {
        api: CurrentMarketCatalogApi,
        credential: Redacted.make(market.authorization),
        defaultApiPrefix: '/commerce-market-catalog-api',
        requestCorrelation: scope.correlationId,
      },
      { baseUrl: new URL(market.apiBaseUrl), compositionRevision },
    ).pipe(Effect.mapError(sharingUnavailable));
    // Market refuses to observe an instant its own database has not reached.
    const at = yield* trustedNow.pipe(Effect.mapError(sharingUnavailable));
    const catalog = yield* client.currentMarketCatalog
      .execute({ payload: { at } })
      .pipe(Effect.mapError(sharingUnavailable));
    if (storefrontRef === undefined) {
      return { actionInvocationId, at, catalog };
    }
    const request = yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationRequestSchema)({
      effectiveAt: DateTime.formatIso(at),
      requestedChannel: channel,
      storefrontAppId: storefrontRef.appId,
      tenantId: scope.tenantId,
    }).pipe(Effect.mapError(sharingUnavailable));
    const registryOwner = yield* delegate('storefront', 'storefront-registry');
    const registry = yield* executeCurrentStorefrontApplicationWithAuthorization(
      request,
      registryOwner.authorization,
      scope.correlationId,
      { baseUrl: new URL(registryOwner.apiBaseUrl), compositionRevision },
    ).pipe(Effect.mapError(sharingUnavailable));
    return { actionInvocationId, at, catalog, registry };
  },
);
