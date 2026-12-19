import { Effect, Option, Schema } from 'effect';
import type { DateTime } from 'effect';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyPriceBatch, SymmyPriceFacts } from '../../shared/domain/symmy-price-batch.ts';
import type { SymmyRequestTenant } from '../../shared/domain/symmy-price-list-batch.ts';
import { buildSymmyPriceItems, priceContextOf, reviseOperation } from './symmy-price-list-plan.ts';
import type { Digest } from './symmy-price-list-plan.ts';

export interface SymmyPriceBatchPlanInput<Failure> {
  readonly batch: SymmyPriceBatch;
  readonly digest: Digest<Failure>;
  /** What the owners held about the list and its stock cards when the request arrived. */
  readonly facts: SymmyPriceFacts;
  readonly idempotencyKey: string;
  /** The selling legal entity of every price. It comes from the route scope, never from the body. */
  readonly legalEntityId: string | undefined;
  /** The instant of the first admission. A replay never reaches this builder, it reads the saved plan. */
  readonly receivedAt: DateTime.Utc;
  readonly template: SymmyFixtureExecutionPlan;
  readonly tenantId: SymmyRequestTenant;
}

/**
 * Maps the public price batch to one internal plan: one item per price of the named list, defined or revised by
 * what the list already holds. A list the facts do not hold, or a route that cannot price, yields no plan.
 */
export const buildSymmyPriceBatchPlan = Effect.fn('SymmyPriceBatchPlan.build')(function* buildSymmyPriceBatchPlan<
  Failure,
>(input: SymmyPriceBatchPlanInput<Failure>): Effect.fn.Return<Option.Option<SymmyFixtureExecutionPlan>, Failure> {
  const { batch, facts, legalEntityId, receivedAt, template, tenantId } = input;
  const list = facts.lists.find(
    ({ code, priceGroupRef }) => code === batch.priceListCode && priceGroupRef.tenantId === tenantId,
  );
  if (list === undefined) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  const items = yield* buildSymmyPriceItems({
    ...input,
    contexts: {
      define: priceContextOf(template, legalEntityId),
      revise: priceContextOf(template, legalEntityId, reviseOperation),
    },
    importedAt: receivedAt,
    itemKeyPrefix: 'price-',
    listCode: batch.priceListCode,
    rows: batch.prices,
    target: { priceGroupRef: list.priceGroupRef },
  });
  return items.pipe(
    Option.flatMap((planned) => Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items: planned })),
  );
});
