import type { executeCurrentSupportedCurrenciesWithAuthorization } from '@app/pricing-contracts/current-supported-currencies/client';
import type { executeSetSupportedCurrenciesWithAuthorization } from '@app/pricing/api/client';
import { digest } from './digest.ts';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import { CurrencyRequest } from '@app/commerce-market-catalog/currency-save';

import { Data, DateTime, Effect, Schema } from 'effect';
import {
  CurrentSupportedCurrenciesSuccessSchema,
  CurrentSupportedCurrenciesUnavailableSchema,
  PricingCurrencyCodeSetSchema,
} from '@app/pricing-contracts/current-supported-currencies';
import {
  SetSupportedCurrenciesV2PayloadSchema,
  SetSupportedCurrenciesV2ResultSchema,
} from '@app/pricing-contracts/domain/currency-support';

const { currency: MarketCurrencySchema, marketId: MarketIdSchema } = CurrencyRequest.fields.command.fields;
const akros = currencyTarget.tenantId;
const decodeRead = Schema.decodeUnknownEffect(
  Schema.Union([CurrentSupportedCurrenciesSuccessSchema, CurrentSupportedCurrenciesUnavailableSchema]),
);

class PricingConflict extends Data.TaggedError('PricingConflict')<{ readonly message: string }> {}
const fail = (message: string) => Effect.fail(new PricingConflict({ message }));
export const requiredCurrencies = Effect.fn('PricingPlan.requiredCurrencies')(function* requiredCurrencies(
  activeMarketIds: readonly string[],
  settings: readonly { currency: string; marketId: string }[],
) {
  const active = new Set<string>(yield* Schema.decodeUnknownEffect(Schema.Array(MarketIdSchema))(activeMarketIds));
  const markets = settings.filter((m) => active.has(m.marketId));
  if (
    active.size === 0 ||
    active.size !== activeMarketIds.length ||
    markets.length !== active.size ||
    new Set(markets.map((m) => m.marketId)).size !== active.size
  ) {
    return yield* fail('Expected exactly one setting per verified active market');
  }
  const currencies = yield* Schema.decodeUnknownEffect(Schema.Array(MarketCurrencySchema))(
    markets.map((m) => m.currency),
  );
  return yield* Schema.decodeUnknownEffect(PricingCurrencyCodeSetSchema)([...new Set(currencies)].toSorted());
});
export const pricingObservation = Effect.fn('PricingPlan.pricingObservation')(function* pricingObservation(
  response: Effect.Success<ReturnType<typeof executeCurrentSupportedCurrenciesWithAuthorization>>,
  effectiveAt: string,
) {
  const tenantId = akros;
  const result = yield* decodeRead(response);
  if (result.outcome === 'SUPPORTED_CURRENCIES_UNAVAILABLE') {
    if (result.code === 'pricing_currency_support_not_initialized') {
      return null;
    }
    return yield* fail('Pricing currency support unavailable, not absent');
  }
  if (
    result.tenantId !== tenantId ||
    result.effectiveAt !== effectiveAt ||
    result.currentnessEvidence.evaluationMode !== 'CURRENT_WITH_REVALIDATION' ||
    (result.nextApplicabilityBoundary !== undefined &&
      result.currentnessEvidence.revalidatedAt >= result.nextApplicabilityBoundary)
  ) {
    return yield* fail('Pricing evidence is not current for AKROS');
  }
  // The current read cannot present future revisions for operator acknowledgement.
  if (result.effectivePeriod.effectiveTo !== null || result.nextApplicabilityBoundary !== undefined) {
    return yield* fail('Scheduled Pricing changes require operator review');
  }
  return result;
});
type Before = Effect.Success<ReturnType<typeof pricingObservation>>;
type RequiredCurrencies = Effect.Success<ReturnType<typeof requiredCurrencies>>;
export interface PricingPlan {
  key: string;
  payload: typeof SetSupportedCurrenciesV2PayloadSchema.Type;
  supportedCurrencies: RequiredCurrencies[number][];
}
type PricingPlanError = PricingConflict | Schema.SchemaError | Effect.Error<ReturnType<typeof digest>>;
export const mergedCurrencies = (enabled: readonly string[], required: readonly string[]) => {
  const merged = [...new Set([...enabled, ...required])].toSorted();
  return merged.length > 8 ? undefined : merged;
};
export const pricingPlan = Effect.fn('PricingPlan.pricingPlan')(function* pricingPlan(
  before: Before,
  required: RequiredCurrencies,
  actionKey: string,
): Effect.fn.Return<PricingPlan | null, PricingPlanError> {
  const tenantId = akros;
  const supportedCurrencies = mergedCurrencies(before?.supportedCurrencies ?? [], required);
  if (supportedCurrencies === undefined) {
    return yield* fail('AKROS Pricing supports at most 8 merged currencies');
  }
  if (before !== null && supportedCurrencies.length === before.supportedCurrencies.length) {
    return null;
  }
  const payload = yield* Schema.decodeUnknownEffect(SetSupportedCurrenciesV2PayloadSchema)({
    intendedEffectivePeriod: {
      effectiveFrom: before?.observedAt ?? DateTime.formatIso(yield* DateTime.now),
      effectiveTo: null,
    },
    reason: 'Enable configured active AKROS market currencies',
    schemaVersion: '2',
    supportedCurrencies,
    ...(before === null
      ? { expectedState: { state: 'ABSENT' }, intent: 'ESTABLISH_CURRENT' }
      : {
          expectedState: {
            current: {
              effectivePeriod: before.effectivePeriod,
              generation: before.generation,
              supportedCurrencies: before.supportedCurrencies,
              supportRevisionRef: before.supportRevisionRef,
            },
            future: [],
            observedAt: before.observedAt,
            scheduleRevision: before.scheduleRevision,
            state: 'PRESENT',
            supportRootRef: before.supportRootRef,
          },
          intent: 'VALUE_ONLY_CURRENT',
        }),
  });
  const key = yield* digest([
    tenantId,
    actionKey,
    before?.supportRootRef.resourceId ?? null,
    before?.scheduleRevision ?? null,
    supportedCurrencies,
  ]);
  return { key, payload, supportedCurrencies };
});
export const verifyPricing = Effect.fn('PricingPlan.verifyPricing')(function* verifyPricing(
  before: Before,
  after: Before,
  plan: PricingPlan,
  result: Effect.Success<ReturnType<typeof executeSetSupportedCurrenciesWithAuthorization>> | undefined,
  hasReceipt: boolean,
) {
  const tenantId = akros;
  const { payload, supportedCurrencies } = plan;
  const observed = new Set(after?.supportedCurrencies);
  if (
    after === null ||
    after.effectivePeriod.effectiveFrom !== payload.intendedEffectivePeriod.effectiveFrom ||
    after.effectivePeriod.effectiveTo !== payload.intendedEffectivePeriod.effectiveTo ||
    (before !== null && before.supportRootRef.resourceId !== after.supportRootRef.resourceId) ||
    !supportedCurrencies.every((code) => observed.has(code))
  ) {
    return yield* fail('Pricing did not verify the committed AKROS currency support; operator review required');
  }
  if (hasReceipt) {
    const receipt = yield* Schema.decodeUnknownEffect(SetSupportedCurrenciesV2ResultSchema)(result);
    if (
      receipt.supportRootRef.tenantId !== tenantId ||
      receipt.supportRootRef.resourceId !== after.supportRootRef.resourceId ||
      receipt.scheduleRevision !== after.scheduleRevision ||
      receipt.current.supportRevisionRef.resourceId !== after.supportRevisionRef.resourceId ||
      receipt.current.effectivePeriod.effectiveFrom !== after.effectivePeriod.effectiveFrom ||
      receipt.current.effectivePeriod.effectiveTo !== after.effectivePeriod.effectiveTo ||
      !Schema.toEquivalence(PricingCurrencyCodeSetSchema)(
        receipt.current.supportedCurrencies,
        after.supportedCurrencies,
      )
    ) {
      return yield* fail('Pricing receipt does not match verified state');
    }
  }

  return after;
});
