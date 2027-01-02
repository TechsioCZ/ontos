/**
 * Homepage product sections (#2466): the sales ranking of concrete variants the section resolver depends on. The owner
 * of the order aggregate implements the reader; nothing here counts orders.
 */
import type { Effect } from 'effect';
import { Schema } from 'effect';

import { VariantIdSchema } from '../domain/merchandise-model.ts';
import { HomepageSectionDomainSchema, HomepageSectionSalesPeriodSchema } from './configuration.ts';

export const VariantSalesRankingRequestSchema = Schema.Struct({
  /** Rank only these variants; absent ranks every variant sold on the domain. */
  candidateVariantIds: VariantIdSchema.pipe(Schema.Array, Schema.optionalKey),
  /** Each domain is ranked from its own orders. */
  domain: HomepageSectionDomainSchema,
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  period: HomepageSectionSalesPeriodSchema,
});
export type VariantSalesRankingRequest = typeof VariantSalesRankingRequestSchema.Type;

export const VariantSalesRankSchema = Schema.Struct({
  /** Different accepted orders with this variant; cancelled orders and fully returned variants do not count. */
  distinctOrders: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  variantCode: Schema.String,
  /** The product's id for a product sold without variants, as in `HomepageSectionVariantRefSchema`. */
  variantId: VariantIdSchema,
});
export type VariantSalesRank = typeof VariantSalesRankSchema.Type;

/** `unavailable` is missing data, never an empty ranking: an `available` empty one is a period without sales. */
export const VariantSalesRankingSchema = Schema.Union([
  Schema.Struct({
    /** By `distinctOrders` descending, then `variantCode`, then `variantId`; a variant without sales is not listed. */
    ranking: Schema.Array(VariantSalesRankSchema),
    status: Schema.Literal('available'),
  }),
  Schema.Struct({ status: Schema.Literal('unavailable') }),
]);
export type VariantSalesRanking = typeof VariantSalesRankingSchema.Type;

/** What the resolver is given; it cannot fail, because missing data is an answer. */
export interface VariantSalesRankingReader {
  readonly rank: (request: VariantSalesRankingRequest) => Effect.Effect<VariantSalesRanking>;
}
