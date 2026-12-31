import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { Schema } from 'effect';
import { PriceIdentityKeySchema } from '../domain/price-definition.ts';
import { PricingInstantSchema } from '../apis/current-supported-currencies.ts';

const common = {
  /** When Pricing's Current answer changes; an instant that has passed means now. A scheduled price names its start. */
  currentAt: Schema.NonEmptyArray(PricingInstantSchema),
  tenantId: ProductRefSchema.fields.tenantId,
};

/**
 * The price without a Price Group changed: it was defined, revised, scheduled or retired. It names what to read again
 * and never an amount. An import records what it changes at once itself, so its prices are announced only for the
 * instants they change later. The price of a Price Group is not announced: every reader asks Pricing for it.
 */
export const OutboxPayloadSchema = Schema.Union([
  Schema.TaggedStruct('PRODUCT', {
    ...common,
    /** How many prices of the product changed. */
    prices: Schema.Int.check(Schema.isGreaterThan(0)),
    productRef: ProductRefSchema,
    sellingLegalEntityId: PriceIdentityKeySchema.fields.commercialScope.fields.sellingLegalEntityId,
  }).check(
    Schema.makeFilter(({ productRef, tenantId }) =>
      productRef.tenantId === tenantId ? undefined : 'A changed price must belong to a product of its Tenant',
    ),
  ),
  /** A change of the supported currencies decides for every price of the Tenant whether it can be read. */
  Schema.TaggedStruct('EVERY_PRODUCT', common),
]);
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.pricing.base-prices-changed.v1' as const;
export const outboxProducerModuleKey = 'commerce.pricing' as const;
