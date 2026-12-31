import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvoker } from '@app/core-runtime';
import type { OutboxPayload } from '@app/pricing/outbox/commerce-pricing-base-prices-changed-v1';
import { Schema } from 'effect';

const recordPriceChange = defineScopedRoutine({
  name: 'record_symmy_price_change',
  ownerModuleKey: 'integration.symmy',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ recorded: Schema.Int }),
  routineKey: 'symmy-shop-copies.record-price-change',
  schema: 'symmy_integration',
});

/**
 * Makes what Pricing changed due for its copy into the shop of the invoker's company, from the instant it becomes
 * Current, once for each integration that copies its products there: which of them holds the product, Catalog tells the
 * copy. A company that copies nothing into the shop, or whose price it is not, records nothing. Taken twice, it is
 * copied twice.
 */
export const recordSymmyPriceChange = (invoker: ScopedRoutineInvoker, change: OutboxPayload) =>
  invoker.invoke(recordPriceChange, [change]);
