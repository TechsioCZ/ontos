import { akrosCopyDestination } from './akros-playground-copy.mts';
import { ActionRuntime, ReadRuntime } from '@app/core-runtime';
import { ActionAuthority } from '@app/core-runtime/actions/runtime-wiring';
import { OperationalScopeResolver } from '@app/core-runtime/operations/context';
import { currentSupportedCurrenciesRead } from '../../verticals/pricing/src/api/current-supported-currencies.read.ts';
import { setSupportedCurrenciesAction } from '../../verticals/pricing/src/actions/set-supported-currencies.action.ts';
import type { AgentOperatorSession } from './agent-operator-session.mts';
import { randomUUID } from 'node:crypto';
import { Console, DateTime, Effect, Predicate, Result, Schema } from 'effect';
import { CurrentSupportedCurrenciesRequestSchema } from '../../packages/pricing-contracts/src/apis/current-supported-currencies.ts';
import {
  requiredCurrencies,
  pricingObservation,
  pricingPlan,
  verifyPricing,
} from '../../apps/shell-super-app/api/market-currency/pricing-plan.ts';

const akros = akrosCopyDestination.tenantId;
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
    const required = yield* requiredCurrencies(activeMarketIds, settings);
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
      return yield* pricingObservation(raw, effectiveAt);
    });
    const before = yield* observe;
    const { actionKey } = setSupportedCurrenciesAction.descriptor;
    const plan = yield* pricingPlan(before, required, actionKey);
    if (!plan) {
      return before;
    }
    const { key, payload, supportedCurrencies } = plan;
    if (mode === 'verify') {
      return yield* fail('Missing Pricing currency support');
    }
    if (mode === 'dry-run') {
      yield* Console.log({ required, supportedCurrencies });
      return before;
    }
    const decisions = yield* (yield* ActionAuthority).checkActionAuthorities({ actionKeys: [actionKey], scope });
    if (decisions.length !== 1 || decisions[0]?.actionKey !== actionKey || decisions[0].execute !== 'allowed') {
      return yield* fail('Direct commerce.pricing.currency-support.set run permission required');
    }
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
      const raw = Result.isSuccess(outcome) ? outcome.success : undefined;
      if (Predicate.isTagged(raw, 'ActionProposalAccepted')) {
        return yield* fail('Pricing proposal pending; operator review required');
      }
      const after = yield* observe;
      return yield* verifyPricing(before, after, plan, raw, Result.isSuccess(outcome));
    });
  });
