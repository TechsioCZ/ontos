import { copyDigest, akrosCopyDestination } from './akros-playground-copy.mts';
import { MarketCurrencySchema, MarketIdSchema } from '@app/merchandise-storefront-contracts/market-offers';

import { ActionRuntime, ReadRuntime } from '@app/core-runtime';
import { ActionAuthority } from '@app/core-runtime/actions/runtime-wiring';
import { OperationalScopeResolver } from '@app/core-runtime/operations/context';
import { currentSupportedCurrenciesRead } from '../../verticals/pricing/src/api/current-supported-currencies.read.ts';
import { setSupportedCurrenciesAction } from '../../verticals/pricing/src/actions/set-supported-currencies.action.ts';
import type { AgentOperatorSession } from './agent-operator-session.mts';
import { randomUUID } from 'node:crypto';
import { Console, DateTime, Effect, Predicate, Result, Schema } from 'effect';
import {
  CurrentSupportedCurrenciesRequestSchema,
  CurrentSupportedCurrenciesSuccessSchema,
  CurrentSupportedCurrenciesUnavailableSchema,
  PricingCurrencyCodeSetSchema,
} from '../../packages/pricing-contracts/src/apis/current-supported-currencies.ts';
import {
  SetSupportedCurrenciesV2PayloadSchema,
  SetSupportedCurrenciesV2ResultSchema,
} from '../../packages/pricing-contracts/src/domain/currency-support.ts';

const akros = akrosCopyDestination.tenantId;
const decodeRead = Schema.decodeUnknownEffect(
  Schema.Union([CurrentSupportedCurrenciesSuccessSchema, CurrentSupportedCurrenciesUnavailableSchema]),
);

export interface AkrosPricingInput {
  /** Active market IDs verified against the owner catalog and storefront associations by boot. */
  readonly activeMarketIds: readonly string[];
  readonly mode: 'apply' | 'dry-run' | 'verify';
  readonly operator: AgentOperatorSession;
  readonly settings: readonly { currency: string; marketId: string }[];
}
const fail = (message: string) => Effect.fail(new Error(message));
const resolveInput = ({ activeMarketIds, operator, settings }: AkrosPricingInput) =>
  Effect.gen(function* resolveSettings() {
    const { principal } = operator;
    if (principal.tenantId !== akros || principal.authMethod !== 'session' || principal.legalEntityId !== undefined) {
      return yield* fail('Expected tenant-only AKROS operator session');
    }
    const active = new Set<string>(yield* Schema.decodeUnknownEffect(Schema.Array(MarketIdSchema))(activeMarketIds));
    const markets = settings.filter((m) => active.has(m.marketId));
    if (
      !active.size ||
      active.size !== activeMarketIds.length ||
      markets.length !== active.size ||
      new Set(markets.map((m) => m.marketId)).size !== active.size
    ) {
      return yield* fail('Expected exactly one setting per verified active market');
    }
    const currencies = yield* Schema.decodeUnknownEffect(Schema.Array(MarketCurrencySchema))(
      markets.map((m) => m.currency),
    );
    const required = yield* Schema.decodeUnknownEffect(PricingCurrencyCodeSetSchema)(
      [...new Set(currencies)].toSorted(),
    );
    const resolver = yield* OperationalScopeResolver;
    const scope = yield* resolver.resolve({ correlationId: randomUUID(), legalEntityScope: 'forbidden', principal });
    if (
      scope.tenantId !== akros ||
      scope.legalEntityId !== undefined ||
      scope.authMethod !== 'session' ||
      scope.principalId !== principal.principalId ||
      scope.authBindingId !== principal.authBindingId
    ) {
      return yield* fail('AKROS session binding changed');
    }
    return { principal, required, scope };
  });
export const ensureAkrosPricingSupport = (options: AkrosPricingInput) =>
  Effect.gen(function* ensureSupport() {
    const { mode } = options;
    const { principal, required, scope } = yield* resolveInput(options);
    const { tenantId } = scope;
    const reads = yield* ReadRuntime;
    const observe = Effect.gen(function* observeSupport() {
      const effectiveAt = DateTime.formatIso(yield* DateTime.now);
      const input = yield* Schema.decodeUnknownEffect(CurrentSupportedCurrenciesRequestSchema)({
        effectiveAt,
        tenantId,
      });
      const raw = yield* reads.runRead({
        input,
        principal,
        registration: currentSupportedCurrenciesRead,
        transport: { correlationId: randomUUID() },
      });
      const result = yield* decodeRead(raw);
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
    const before = yield* observe;
    const supportedCurrencies = [...new Set([...(before?.supportedCurrencies ?? []), ...required])].toSorted();
    if (supportedCurrencies.length > 8) {
      return yield* fail('AKROS Pricing supports at most 8 merged currencies');
    }
    if (before && supportedCurrencies.length === before.supportedCurrencies.length) {
      return before;
    }
    if (mode === 'verify') {
      return yield* fail('Missing Pricing currency support');
    }
    if (mode === 'dry-run') {
      yield* Console.log({ required, supportedCurrencies });
      return before;
    }
    const { actionKey } = setSupportedCurrenciesAction.descriptor;
    const decisions = yield* (yield* ActionAuthority).checkActionAuthorities({ actionKeys: [actionKey], scope });
    if (decisions.length !== 1 || decisions[0]?.actionKey !== actionKey || decisions[0].execute !== 'allowed') {
      return yield* fail('Direct commerce.pricing.currency-support.set run permission required');
    }
    const payload = yield* Schema.decodeUnknownEffect(SetSupportedCurrenciesV2PayloadSchema)({
      intendedEffectivePeriod: {
        effectiveFrom: before?.observedAt ?? DateTime.formatIso(yield* DateTime.now),
        effectiveTo: null,
      },
      reason: 'Enable configured active AKROS market currencies',
      schemaVersion: '2',
      supportedCurrencies,
      ...(before
        ? {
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
          }
        : { expectedState: { state: 'ABSENT' }, intent: 'ESTABLISH_CURRENT' }),
    });
    const key = copyDigest([
      tenantId,
      actionKey,
      before?.supportRootRef.resourceId ?? null,
      before?.scheduleRevision ?? null,
      supportedCurrencies,
    ]);
    return yield* Effect.gen(function* dispatchAndVerify() {
      const actions = yield* ActionRuntime;
      // Result-only execution cannot park proposals. Retry against the same owner generation, never a new clock key.
      const outcome = yield* Effect.result(
        actions.runAction({
          payload,
          principal,
          registration: setSupportedCurrenciesAction,
          successContract: 'result',
          transport: { correlationId: randomUUID(), idempotencyKey: key },
        }),
      );
      const raw: unknown = Result.isSuccess(outcome) ? outcome.success : undefined;
      if (Predicate.isTagged(raw, 'ActionProposalAccepted')) {
        return yield* fail('Pricing proposal pending; operator review required');
      }
      const after = yield* observe;
      if (
        !after ||
        after.effectivePeriod.effectiveFrom !== payload.intendedEffectivePeriod.effectiveFrom ||
        after.effectivePeriod.effectiveTo !== payload.intendedEffectivePeriod.effectiveTo ||
        (before && before.supportRootRef.resourceId !== after.supportRootRef.resourceId) ||
        !supportedCurrencies.every((code) => after.supportedCurrencies.includes(code))
      ) {
        return yield* fail('Pricing did not verify the committed AKROS currency support; operator review required');
      }
      if (Result.isSuccess(outcome)) {
        const receipt = yield* Schema.decodeUnknownEffect(SetSupportedCurrenciesV2ResultSchema)(raw);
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
  });
