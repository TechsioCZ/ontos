import type { OperationalScope } from '@app/core-runtime';
import type { PricingPurposeEquivalenceRequest } from '@app/catalog/api/pricing-purpose-equivalence';
import type {
  PricingPurposeEquivalenceAnswer,
  PricingPurposeEquivalenceQuestion,
} from '@app/catalog-selection-contracts/pricing-purpose-equivalence';
import {
  PricingPurposeEquivalenceAnswerSchema,
  PricingPurposeEquivalenceQuestionSchema,
} from '@app/catalog-selection-contracts/pricing-purpose-equivalence';
import { executePricingPurposeEquivalenceWithAuthorization } from '@app/catalog/api/pricing-purpose-equivalence-client';
import { CatalogQuantityBasisSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { CatalogQuantityHandoffReady } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { CatalogResourceRefSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { CatalogSelectionBasisListSchema } from '@app/catalog-selection-contracts/catalog-selection-evidence';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type {
  CatalogPricingPurposeEquivalenceResolution,
  QuantityTierAggregationAttempt,
} from '@app/pricing-contracts/domain/quantity-tier-aggregation';
import { CatalogPricingPurposeEquivalenceResolutionSchema } from '@app/pricing-contracts/domain/quantity-tier-aggregation';
import { PricingCommercialScopeSchema } from '@app/pricing-contracts/domain/pricing-commercial-scope';
import { Context, DateTime, Duration, Effect, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { PricingCatalogSelectionUnavailable } from '../../shared/domain/pricing-catalog-selection-unavailable.ts';
import { acquireOwnerGatewayConnection } from './owner-gateway-connection.ts';
import type { OwnerGatewayConnectionAcquire } from './owner-gateway-connection.ts';
import { catalogAnswers } from './shared-owner-read.ts';

type ClientEffect = ReturnType<typeof executePricingPurposeEquivalenceWithAuthorization>;
type ClientFailure = ClientEffect extends Effect.Effect<unknown, infer Failure, unknown> ? Failure : never;
type Executor = (
  payload: PricingPurposeEquivalenceRequest,
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: { readonly baseUrl: URL; readonly compositionRevision: string },
) => Effect.Effect<unknown, ClientFailure>;

export interface CatalogPricingPurposeEquivalencePort {
  readonly resolve: (
    attempt: QuantityTierAggregationAttempt,
  ) => Effect.Effect<CatalogPricingPurposeEquivalenceResolution, PricingCatalogSelectionUnavailable>;
}

class CatalogPricingPurposeEquivalenceService extends Context.Service<
  CatalogPricingPurposeEquivalenceService,
  CatalogPricingPurposeEquivalencePort
>()('@app/pricing/integrations/catalog-pricing-purpose-equivalence/CatalogPricingPurposeEquivalenceService') {}

const executeAuthorized: Executor = (payload, credential, requestCorrelation, options) =>
  executePricingPurposeEquivalenceWithAuthorization(payload, Redacted.value(credential), requestCorrelation, options);

const unavailable = (reason: string, cause?: unknown): PricingCatalogSelectionUnavailable => {
  const failure = new PricingCatalogSelectionUnavailable({
    code: 'pricing_catalog_selection_unavailable',
    reason,
    retryable: true,
  });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
};

/** A lease Catalog states for a meaning with no scheduled end lasts 5 to 10 minutes. */
const MAX_DISPLAY_PRICE_LEASE_MILLIS = Duration.toMillis(Duration.minutes(10));

const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const sameCommercialScope = Schema.toEquivalence(PricingCommercialScopeSchema);
const sameQuantityBasis = Schema.toEquivalence(CatalogQuantityBasisSchema);
const sameSelectionBasis = Schema.toEquivalence(CatalogSelectionBasisListSchema);
const sameResourceRef = Schema.toEquivalence(CatalogResourceRefSchema);
const resourceRefKey = (resourceRef: {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}): string => [resourceRef.moduleId, resourceRef.resourceType, resourceRef.resourceId, resourceRef.tenantId].join('|');
const revisionKey = (revision: {
  readonly resourceRef: Parameters<typeof resourceRefKey>[0];
  readonly revision: number;
  readonly revisionId?: string;
}): string => `${resourceRefKey(revision.resourceRef)}|${revision.revision}|${revision.revisionId ?? ''}`;
const packageContentKey = (handoff: CatalogQuantityHandoffReady): string => {
  const content = handoff.packageContent;
  return content === undefined
    ? 'none'
    : `${content.amount}|${resourceRefKey(content.unitRef)}|${content.path.map(revisionKey).join('/')}`;
};
const packageRevisionKey = (handoff: CatalogQuantityHandoffReady): string => {
  const revision = handoff.packageRevision;
  if (revision === undefined) {
    return 'none';
  }
  return [
    revisionKey(revision.reference),
    revision.amount,
    resourceRefKey(revision.unitRef),
    resourceRefKey(revision.form.productRef),
    resourceRefKey(revision.form.variantRef),
    revision.configurationKey ?? '',
    revision.setComposition === undefined ? '' : revisionKey(revision.setComposition),
    revision.lower === undefined ? '' : `${revision.lower.count}:${revisionKey(revision.lower.revision)}`,
  ].join('|');
};
const sameOwnerMetadata = (supplied: CatalogQuantityHandoffReady, current: CatalogQuantityHandoffReady): boolean =>
  supplied.completeness.ownerRevision === supplied.ownerRevision &&
  current.completeness.ownerRevision === current.ownerRevision &&
  supplied.completeness.scope.kind === current.completeness.scope.kind &&
  supplied.completeness.scope.predicateRef === current.completeness.scope.predicateRef;

const semanticHandoffMatches = (supplied: CatalogQuantityHandoffReady, current: CatalogQuantityHandoffReady): boolean =>
  sameSelection(supplied.selection, current.selection) &&
  sameSelection(supplied.evidence.selection, current.evidence.selection) &&
  sameOwnerMetadata(supplied, current) &&
  supplied.equivalentSelectionKey === current.equivalentSelectionKey &&
  supplied.hierarchyRevision === current.hierarchyRevision &&
  supplied.divisible === current.divisible &&
  supplied.quantity.requested === current.quantity.requested &&
  supplied.quantity.resulting === current.quantity.resulting &&
  supplied.quantity.changed === current.quantity.changed &&
  supplied.quantity.notice === current.quantity.notice &&
  supplied.quantity.rounding === current.quantity.rounding &&
  supplied.quantity.step === current.quantity.step &&
  supplied.quantity.targetId === current.quantity.targetId &&
  supplied.quantity.unitId === current.quantity.unitId &&
  supplied.quantity.unitRuleRevision === current.quantity.unitRuleRevision &&
  sameResourceRef(supplied.unitRef, current.unitRef) &&
  sameQuantityBasis(supplied.quantityBasis, current.quantityBasis) &&
  sameSelectionBasis(supplied.evidence.basis, current.evidence.basis) &&
  packageContentKey(supplied) === packageContentKey(current) &&
  packageRevisionKey(supplied) === packageRevisionKey(current);

const requestFor = (attempt: QuantityTierAggregationAttempt) => ({
  anchorSelection:
    attempt.participants[0]?.exactPrice.price.definition.identityKey.catalogSelection ??
    attempt.participants[0]?.line.catalog.selection,
  effectiveAt: attempt.evaluatedAt,
  members: attempt.participants.map(({ line }) => ({
    handoff: line.catalog,
    occurrenceId: line.occurrenceId,
  })),
});

const observedResponseBinds = (
  response: Exclude<PricingPurposeEquivalenceAnswer, { readonly outcome: 'CATALOG_EQUIVALENCE_UNAVAILABLE' }>,
  request: PricingPurposeEquivalenceQuestion,
): boolean => {
  const expectedStatus = {
    CATALOG_EQUIVALENCE_CONFIRMED: 'CURRENT',
    CATALOG_EQUIVALENCE_CONFLICT: 'CONFLICT',
    CATALOG_EQUIVALENCE_NON_EQUIVALENT: 'CURRENT',
    CATALOG_EQUIVALENCE_STALE: 'STALE',
    CATALOG_EQUIVALENCE_UNVERIFIABLE: 'UNVERIFIABLE',
  } as const;
  if (
    response.currentness.effectiveAt !== request.effectiveAt ||
    response.currentness.status !== expectedStatus[response.outcome] ||
    response.assessments.length > request.members.length + 1
  ) {
    return false;
  }
  if (response.assessments.length === 0) {
    return response.outcome === 'CATALOG_EQUIVALENCE_STALE' || response.outcome === 'CATALOG_EQUIVALENCE_UNVERIFIABLE';
  }
  const [anchor, ...members] = response.assessments;
  if (
    anchor === undefined ||
    anchor.role !== 'ANCHOR' ||
    !sameSelection(anchor.handoff.selection, request.anchorSelection)
  ) {
    return false;
  }
  const membersBind = members.every((assessment, index) => {
    const requested = request.members[index];
    return (
      assessment.role === 'MEMBER' &&
      requested !== undefined &&
      assessment.occurrenceId === requested.occurrenceId &&
      sameSelection(assessment.handoff.selection, requested.handoff.selection)
    );
  });
  return (
    membersBind &&
    (response.outcome === 'CATALOG_EQUIVALENCE_STALE' ||
      response.outcome === 'CATALOG_EQUIVALENCE_UNVERIFIABLE' ||
      response.assessments.length === request.members.length + 1)
  );
};

const confirmedResponseBinds = (
  response: Extract<PricingPurposeEquivalenceAnswer, { readonly outcome: 'CATALOG_EQUIVALENCE_CONFIRMED' }>,
  request: PricingPurposeEquivalenceQuestion,
): boolean => {
  if (
    response.currentness.status !== 'CURRENT' ||
    response.evidence.effectiveAt !== request.effectiveAt ||
    response.currentness.observedAt !== response.evidence.observedAt ||
    response.currentness.validThrough !== response.evidence.validThrough ||
    !sameSelection(response.evidence.anchorSelection, request.anchorSelection) ||
    response.evidence.members.length !== request.members.length
  ) {
    return false;
  }
  const assessments = response.assessments.filter(
    (assessment): assessment is Extract<(typeof response.assessments)[number], { readonly role: 'MEMBER' }> =>
      assessment.role === 'MEMBER',
  );
  const observedAt = response.assessments
    .map(({ handoff }) => handoff.evidence.assessedAt)
    .toSorted()
    .at(-1);
  const boundaries = response.assessments.map(
    ({ handoff }) => handoff.evidence.validUntil ?? handoff.completeness.nextApplicabilityBoundary,
  );
  const stated = boundaries.filter((boundary): boundary is string => boundary !== undefined).toSorted();
  const validThrough = stated.length === boundaries.length ? stated.at(0) : undefined;
  if (observedAt !== response.currentness.observedAt) {
    return false;
  }
  if (validThrough === undefined) {
    // A selection with no boundary of its own is stated a short lease by Catalog (ADR-0036), which is not a boundary
    // its handoff carries: it must be a future end within the lease, and never later than a boundary any line states.
    const lease = response.currentness.validThrough;
    if (
      observedAt === undefined ||
      lease === undefined ||
      lease <= observedAt ||
      DateTime.toEpochMillis(DateTime.makeUnsafe(lease)) - DateTime.toEpochMillis(DateTime.makeUnsafe(observedAt)) >
        MAX_DISPLAY_PRICE_LEASE_MILLIS ||
      (stated[0] !== undefined && lease > stated[0])
    ) {
      return false;
    }
  } else if (validThrough !== response.currentness.validThrough) {
    return false;
  }
  return response.evidence.members.every((member, index) => {
    const requested = request.members[index];
    const assessment = assessments[index];
    return (
      requested !== undefined &&
      assessment !== undefined &&
      member.occurrenceId === requested.occurrenceId &&
      sameSelection(member.selection, requested.handoff.selection) &&
      semanticHandoffMatches(requested.handoff, assessment.handoff)
    );
  });
};

const projectResolution = (response: PricingPurposeEquivalenceAnswer) => {
  if (response.outcome === 'CATALOG_EQUIVALENCE_CONFIRMED') {
    return { evidence: response.evidence, outcome: 'CATALOG_EQUIVALENCE_CONFIRMED' };
  }
  if (response.outcome === 'CATALOG_EQUIVALENCE_UNAVAILABLE') {
    return { outcome: 'CATALOG_EQUIVALENCE_UNAVAILABLE' };
  }
  return response.evidenceRef === undefined
    ? { outcome: 'CATALOG_EQUIVALENCE_UNVERIFIABLE' as const }
    : { evidenceRef: response.evidenceRef, outcome: 'CATALOG_EQUIVALENCE_UNVERIFIABLE' as const };
};

export const makeCatalogPricingPurposeEquivalencePort = (dependencies: {
  readonly acquire: OwnerGatewayConnectionAcquire;
  readonly context: {
    readonly compositionRevision: string;
    readonly legalEntityId: string;
    readonly requestCorrelation: string;
    readonly scope: OperationalScope;
    readonly tenantId: string;
  };
  readonly execute: Executor;
}): CatalogPricingPurposeEquivalencePort =>
  CatalogPricingPurposeEquivalenceService.of({
    resolve: Effect.fn('CatalogPricingPurposeEquivalencePort.resolve')(function* resolve(attempt) {
      const rawRequest = requestFor(attempt);
      const request = yield* Schema.decodeUnknownEffect(PricingPurposeEquivalenceQuestionSchema)(rawRequest).pipe(
        Effect.mapError((cause) => unavailable('Catalog Pricing-purpose equivalence request is invalid', cause)),
      );
      if (
        attempt.candidate.tenantId !== dependencies.context.tenantId ||
        request.anchorSelection.productRef.tenantId !== dependencies.context.tenantId
      ) {
        return yield* unavailable('Catalog Pricing-purpose equivalence request is outside the trusted Tenant');
      }
      if (attempt.candidate.commercialScope.sellingLegalEntityId !== dependencies.context.legalEntityId) {
        return yield* unavailable('Catalog Pricing-purpose equivalence request is outside the trusted Legal Entity');
      }
      if (
        attempt.participants.some(
          ({ exactPrice }) =>
            exactPrice.price.definition.priceRef.tenantId !== dependencies.context.tenantId ||
            !sameCommercialScope(
              exactPrice.price.definition.identityKey.commercialScope,
              attempt.candidate.commercialScope,
            ),
        )
      ) {
        return yield* unavailable(
          'Catalog Pricing-purpose equivalence Price scope differs from the trusted candidate Market',
        );
      }
      const { baseUrl, credential } = yield* dependencies
        .acquire({
          audience: 'catalog',
          compositionRevision: dependencies.context.compositionRevision,
          legalEntityScope: 'subject',
          requestCorrelation: dependencies.context.requestCorrelation,
          scope: dependencies.context.scope,
        })
        .pipe(Effect.mapError((cause) => unavailable('Catalog Pricing-purpose equivalence is unavailable', cause)));
      // A Quantity Tier group is one question with all its members.
      const questions = [request];
      const [rawResponse] = yield* dependencies
        .execute({ questions }, credential, dependencies.context.requestCorrelation, {
          baseUrl,
          compositionRevision: dependencies.context.compositionRevision,
        })
        .pipe(
          catalogAnswers(questions),
          Effect.mapError((cause) => unavailable('Catalog Pricing-purpose equivalence is unavailable', cause)),
        );
      const response = yield* Schema.decodeUnknownEffect(PricingPurposeEquivalenceAnswerSchema)(rawResponse).pipe(
        Effect.mapError((cause) =>
          unavailable('Catalog returned malformed Pricing-purpose equivalence evidence', cause),
        ),
      );
      if (
        response.currentness.effectiveAt !== request.effectiveAt ||
        (response.outcome !== 'CATALOG_EQUIVALENCE_UNAVAILABLE' && !observedResponseBinds(response, request)) ||
        (response.outcome === 'CATALOG_EQUIVALENCE_CONFIRMED' && !confirmedResponseBinds(response, request))
      ) {
        return yield* unavailable('Catalog Pricing-purpose equivalence evidence does not bind the exact request');
      }
      return yield* Schema.decodeUnknownEffect(CatalogPricingPurposeEquivalenceResolutionSchema)(
        projectResolution(response),
      ).pipe(Effect.mapError((cause) => unavailable('Catalog returned unverifiable Pricing-purpose evidence', cause)));
    }),
  });

export const catalogPricingPurposeEquivalencePortFromEnvironment = Effect.fn(
  'catalogPricingPurposeEquivalencePortFromEnvironment',
)(function* catalogPricingPurposeEquivalencePortFromEnvironment(
  context: {
    readonly compositionRevision: string;
    readonly legalEntityId: string;
    readonly requestCorrelation: string;
    readonly scope: OperationalScope;
    readonly tenantId: string;
  },
  execute: Executor = executeAuthorized,
): Effect.fn.Return<CatalogPricingPurposeEquivalencePort, never, SecureRandom.SecureRandom> {
  const crypto = yield* SecureRandom.SecureRandom;
  return makeCatalogPricingPurposeEquivalencePort({
    acquire: (input) => acquireOwnerGatewayConnection(input, crypto),
    context,
    execute,
  });
});
