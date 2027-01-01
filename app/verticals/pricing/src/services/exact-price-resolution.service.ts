import type { ReadServiceFactory } from '@app/core-runtime';
import type { CurrentSupportedCurrenciesSuccess } from '@app/pricing-contracts/current-supported-currencies';
import type {
  ExactPriceLookupRequest,
  ExactPriceLookupResult,
  ExactPriceOwnerLookupResult,
} from '@app/pricing-contracts/domain/exact-price-lookup';
import {
  ExactPriceLookupRequestSchema,
  ExactPriceLookupUnverifiableSchema,
} from '@app/pricing-contracts/domain/exact-price-lookup';
import type {
  ExactPriceResolution,
  ExactPriceResolutionInput,
} from '@app/pricing-contracts/domain/exact-price-resolution';
import type {
  PriceGroupFallbackResolution,
  PriceGroupFallbackResolutionInput,
} from '@app/pricing-contracts/domain/price-group-fallback';
import type { PriceGroupInterpretationBasis } from '@app/pricing-contracts/domain/price-group-interpretation';
import { Context, DateTime, Effect, Match, Option, Predicate, Schema } from 'effect';

import { currencySupportPersistenceForScope } from '../persistence/currency-support-persistence.ts';
import type { CurrencySupportPersistence, StoredCurrencySupport } from '../persistence/currency-support-persistence.ts';
import { pricePersistenceForScope } from './price-persistence.service.ts';
import type { PricePersistenceUnavailable } from './price-persistence.service.ts';
import { classifyExactPriceOwnerLookup } from './exact-price-conflict.service.ts';
import { makePriceGroupFallbackResolver } from './price-group-fallback.service.ts';

export interface ExactPriceResolutionTrustedContext {
  readonly legalEntityId: string;
  readonly tenantId: string;
  readonly trustedOperationAt: DateTime.Utc;
}

export interface ExactPriceResolutionDependencies {
  readonly loadCurrencySupport: CurrencySupportPersistence['loadCurrent'];
  readonly lookupExact: (
    request: ExactPriceLookupRequest,
  ) => Effect.Effect<ExactPriceLookupResult | ExactPriceOwnerLookupResult, PricePersistenceUnavailable>;
}

export interface ExactPriceResolutionService {
  readonly resolve: (
    input: ExactPriceResolutionInput,
    trusted: ExactPriceResolutionTrustedContext,
  ) => Effect.Effect<ExactPriceResolution>;
}

export class ExactPriceResolver extends Context.Service<ExactPriceResolver, ExactPriceResolutionService>()(
  '@app/pricing/services/exact-price-resolution.service/ExactPriceResolver',
) {}

const PreliminaryLookupFailureSchema = Schema.Literals([
  'CURRENTNESS_UNVERIFIABLE',
  'OWNER_STATE_UNAVAILABLE',
  'PRICE_KEY_MISMATCH',
]);
type PreliminaryLookupFailure = typeof PreliminaryLookupFailureSchema.Type;

const basisOf = (input: PriceGroupFallbackResolutionInput): PriceGroupInterpretationBasis =>
  Match.value(input).pipe(
    Match.tag('GUEST', ({ basis }) => basis),
    Match.tag('ASSIGNED', ({ interpretation }) => interpretation.basis),
    Match.tag('BLOCKED', ({ interpretation }) => interpretation.basis),
    Match.tag('OWNER_NONE', ({ interpretation }) => interpretation.basis),
    Match.exhaustive,
  );

const sameRef = (
  left: {
    readonly moduleId: string;
    readonly resourceId: string;
    readonly resourceType: string;
    readonly tenantId: string;
  },
  right: {
    readonly moduleId: string;
    readonly resourceId: string;
    readonly resourceType: string;
    readonly tenantId: string;
  },
): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

const sameCurrencySet = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length &&
  [...left].toSorted().every((currency, index) => currency === [...right].toSorted()[index]);

const exactRequestEquivalence = Schema.toEquivalence(ExactPriceLookupRequestSchema);

const currencySupportMatchesFreshOwnerState = (
  claimed: CurrentSupportedCurrenciesSuccess,
  fresh: StoredCurrencySupport,
): boolean =>
  fresh.currentnessEvidence.evaluationMode === 'CURRENT_WITH_REVALIDATION' &&
  fresh.currentnessEvidence.revalidatedAt !== undefined &&
  claimed.generation === fresh.generation &&
  claimed.pricingRevision === fresh.pricingRevision &&
  claimed.scheduleRevision === fresh.scheduleRevision &&
  claimed.effectivePeriod.effectiveFrom === fresh.effectivePeriod.effectiveFrom &&
  claimed.effectivePeriod.effectiveTo === fresh.effectivePeriod.effectiveTo &&
  claimed.nextApplicabilityBoundary === fresh.nextApplicabilityBoundary &&
  sameCurrencySet(claimed.supportedCurrencies, fresh.supportedCurrencies) &&
  sameRef(claimed.supportRootRef, fresh.supportRootRef) &&
  sameRef(claimed.supportRevisionRef, fresh.supportRevisionRef) &&
  sameRef(claimed.currentnessEvidence.supportRootRef, fresh.currentnessEvidence.supportRootRef) &&
  sameRef(claimed.currentnessEvidence.supportRevisionRef, fresh.currentnessEvidence.supportRevisionRef) &&
  claimed.currentnessEvidence.scheduleRevision === fresh.currentnessEvidence.scheduleRevision;

const trustedInstant = (trusted: ExactPriceResolutionTrustedContext): string =>
  DateTime.formatIso(trusted.trustedOperationAt);

/**
 * The assigned group is usable at the instant when its assignment is current then and the Price Group Catalog proved
 * compatibility for exactly that instant. The Catalog verifies on its own clock, so its proof is taken at or after the
 * instant it binds, never before it.
 */
const sourceIsUsableAt = (input: PriceGroupFallbackResolutionInput): boolean =>
  Match.value(input).pipe(
    Match.tag('ASSIGNED', ({ effectiveAt, interpretation }) => {
      const { assignmentResolution, compatibilityEvidence } = interpretation;
      return (
        assignmentResolution.effectiveFrom <= effectiveAt &&
        (assignmentResolution.effectiveTo === null || effectiveAt < assignmentResolution.effectiveTo) &&
        compatibilityEvidence.trustedOperationAt === effectiveAt &&
        effectiveAt <= compatibilityEvidence.verifiedAt
      );
    }),
    Match.orElse(() => true),
  );

const preliminaryFailure = (
  input: ExactPriceResolutionInput,
  trusted: ExactPriceResolutionTrustedContext,
): PreliminaryLookupFailure | undefined => {
  const basis = basisOf(input.resolutionInput);
  if (
    basis.catalogSelection.productRef.tenantId !== trusted.tenantId ||
    basis.commercialScope.sellingLegalEntityId !== trusted.legalEntityId
  ) {
    return 'PRICE_KEY_MISMATCH';
  }
  const effectiveAt = trustedInstant(trusted);
  if (effectiveAt !== input.resolutionInput.effectiveAt || !sourceIsUsableAt(input.resolutionInput)) {
    return 'CURRENTNESS_UNVERIFIABLE';
  }
  return undefined;
};

const terminalLookup = (request: ExactPriceLookupRequest, reason: PreliminaryLookupFailure): ExactPriceLookupResult => {
  if (reason === 'PRICE_KEY_MISMATCH') {
    return { _tag: 'INVALID', reason, request };
  }
  if (reason === 'OWNER_STATE_UNAVAILABLE') {
    return { _tag: 'UNAVAILABLE', reason, request };
  }
  return { _tag: 'UNVERIFIABLE', reason, request };
};

interface OwnerAnswer {
  readonly request: ExactPriceLookupRequest;
  readonly result: ExactPriceLookupResult | ExactPriceOwnerLookupResult;
}

/** The classified lookup is decoded already; only its binding to the question asked is left to prove. */
const classifiedLookup = ({ request, result }: OwnerAnswer): ExactPriceLookupResult => {
  const { lookup } = classifyExactPriceOwnerLookup(request, result);
  return exactRequestEquivalence(lookup.request, request)
    ? lookup
    : { _tag: 'UNVERIFIABLE', reason: 'EXACT_KEY_BINDING_UNVERIFIABLE', request };
};

const decodeRefusal = Schema.decodeUnknownOption(ExactPriceLookupUnverifiableSchema, { onExcessProperty: 'error' });

/** The resolver refuses an answer without a reason; classifying the answer it refused gives that reason. */
const explainedRefusal = (
  path: PriceGroupFallbackResolution,
  answer: OwnerAnswer | null,
): PriceGroupFallbackResolution =>
  answer === null || !Predicate.isTagged(path, 'INDETERMINATE') || path.lookup !== undefined
    ? path
    : Option.match(decodeRefusal(classifiedLookup(answer)), {
        onNone: () => path,
        onSome: (lookup) => ({
          _tag: 'INDETERMINATE',
          lookup,
          reason: path.reason,
          resolutionInput: path.resolutionInput,
        }),
      });

const wrapResolution = (
  currencySupport: CurrentSupportedCurrenciesSuccess,
  path: PriceGroupFallbackResolution,
): ExactPriceResolution =>
  Match.value(path).pipe(
    Match.tag('CONFIGURATION_ERROR', () => ({
      _tag: 'PRICING_CONFIGURATION_ERROR' as const,
      currencySupport,
      path,
    })),
    Match.tag('CONFLICT', () => ({ _tag: 'PRICING_CONFLICT' as const, currencySupport, path })),
    Match.tag('GROUP_PRICE', () => ({ _tag: 'PRICE_FOUND' as const, currencySupport, path })),
    Match.tag('INDETERMINATE', () => ({ _tag: 'PRICING_INDETERMINATE' as const, currencySupport, path })),
    Match.tag('NO_APPLICABLE_PRICE', () => ({ _tag: 'NO_APPLICABLE_PRICE' as const, currencySupport, path })),
    Match.tag('NO_GROUP_AFTER_PROVEN_GROUP_ABSENCE', () => ({
      _tag: 'PRICE_FOUND' as const,
      currencySupport,
      path,
    })),
    Match.tag('NO_GROUP_GUEST', () => ({ _tag: 'PRICE_FOUND' as const, currencySupport, path })),
    Match.tag('NO_GROUP_NONE', () => ({ _tag: 'PRICE_FOUND' as const, currencySupport, path })),
    Match.exhaustive,
  );

export const makeExactPriceResolutionService = (
  dependencies: ExactPriceResolutionDependencies,
): ExactPriceResolutionService => ({
  resolve: Effect.fn('ExactPriceResolution.resolve')(function* resolve(input, trusted) {
    const preliminary = preliminaryFailure(input, trusted);
    const isBlocked = Match.value(input.resolutionInput).pipe(
      Match.tag('BLOCKED', () => true),
      Match.orElse(() => false),
    );
    if (isBlocked) {
      const path = yield* makePriceGroupFallbackResolver({
        lookup: () => Effect.die('Blocked Price Group input must not perform an exact Price lookup'),
      }).resolve(input.resolutionInput);
      return wrapResolution(input.currencySupport, path);
    }

    let supportFailure = preliminary;
    if (supportFailure === undefined) {
      const support = yield* dependencies
        .loadCurrencySupport({
          effectiveAt: input.resolutionInput.effectiveAt,
          tenantId: trusted.tenantId,
        })
        .pipe(
          Effect.match({
            onFailure: (failure) => ({ failure, kind: 'UNAVAILABLE' as const }),
            onSuccess: (outcome) => ({ kind: 'OUTCOME' as const, outcome }),
          }),
        );
      supportFailure =
        support.kind === 'UNAVAILABLE'
          ? 'OWNER_STATE_UNAVAILABLE'
          : Match.value(support.outcome).pipe(
              Match.tags({
                absent: () => 'CURRENTNESS_UNVERIFIABLE' as const,
                conflict: () => 'CURRENTNESS_UNVERIFIABLE' as const,
                current: ({ current }) =>
                  currencySupportMatchesFreshOwnerState(input.currencySupport, current)
                    ? undefined
                    : ('CURRENTNESS_UNVERIFIABLE' as const),
                gap: () => 'CURRENTNESS_UNVERIFIABLE' as const,
              }),
              Match.exhaustive,
            );
    }

    // The resolver validates and binds every answer itself, so an ordinary one reaches it as the owner gave it.
    let ordinary: OwnerAnswer | null = null;
    const resolver = makePriceGroupFallbackResolver({
      lookup: (request) => {
        if (supportFailure !== undefined) {
          return Effect.succeed(terminalLookup(request, supportFailure));
        }
        return dependencies.lookupExact(request).pipe(
          Effect.map((result) => {
            if (Predicate.isTagged(result, 'EXACT_PRICE_CONFLICT_DIAGNOSTIC')) {
              ordinary = null;
              return classifiedLookup({ request, result });
            }
            ordinary = { request, result };
            return result;
          }),
          Effect.catchTag('PricePersistenceUnavailable', () =>
            Effect.succeed({ _tag: 'UNAVAILABLE', reason: 'EXACT_LOOKUP_UNAVAILABLE', request } as const),
          ),
        );
      },
    });
    const path = yield* resolver.resolve(input.resolutionInput);
    return wrapResolution(input.currencySupport, explainedRefusal(path, ordinary));
  }),
});

/** Owner-local governed-read composition; Core retains transaction and trusted-scope ownership. */
export const exactPriceResolutionServiceForScope: ReadServiceFactory<ExactPriceResolutionService> = (
  transaction,
  scope,
  compositionRevision,
) =>
  Effect.all(
    {
      currencySupport: currencySupportPersistenceForScope(transaction, scope, compositionRevision),
      price: pricePersistenceForScope(transaction, scope),
    },
    { concurrency: 2 },
  ).pipe(
    Effect.map(({ currencySupport, price }) =>
      makeExactPriceResolutionService({
        loadCurrencySupport: currencySupport.loadCurrent,
        lookupExact: price.exactLookup,
      }),
    ),
  );
