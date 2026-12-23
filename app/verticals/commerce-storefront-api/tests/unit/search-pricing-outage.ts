/*
 * H4-07 (#1707), F6-F08 (#1696): an optional Price that Pricing alone cannot release answers the Product-only page the
 * public contract states, and only while every mandatory gate held. Composed through the whole edge boundary: the same
 * customer asks the unpriced listing, then the priced one while Pricing refuses and while it is out, then a question
 * that has no answer without prices and one whose mandatory gate fails.
 */
import { Effect, Schema } from 'effect';
import type { Scope } from 'effect';
import { expect, it } from 'effect-rstest';

/** A scripted owner read that answers other than 200 with its JSON: a declared problem, or no answer at all. */
const FailedReadSchema = Schema.TaggedStruct('FailedRead', {
  answer: Schema.Union([
    Schema.Struct({
      body: Schema.JsonObject,
      headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      status: Schema.Number,
    }),
    Schema.Literal('network failure'),
    // The owner never answers: the read waits until the edge abandons it.
    Schema.Literal('no answer'),
  ]),
});
type FailedRead = typeof FailedReadSchema.Type;
export const failedRead = (answer: FailedRead['answer']): FailedRead => ({ _tag: 'FailedRead', answer });
export const isFailedRead = Schema.is(FailedReadSchema);
export type ListingRead = Schema.JsonObject | FailedRead;

interface Answered {
  readonly headers: readonly (readonly [name: string, value: string])[];
  readonly status: number;
  readonly text: string;
}

interface PricedEdge {
  /** One priced listing question; each owner read answers the next scripted read. */
  readonly ask: (
    reads: readonly ListingRead[],
    body?: Schema.JsonObject,
  ) => Effect.Effect<{ readonly answer: Answered; readonly called: readonly string[]; readonly record: unknown }>;
  readonly listing: {
    readonly body: {
      readonly locale: string;
      readonly query: string;
      readonly retail: { readonly marketId: string; readonly pricing: string; readonly retailProfileId: string };
    };
    readonly buyerId: string;
    readonly handoffs: readonly { readonly evidence: { readonly membership: { readonly attestationId: string } } }[];
    readonly original: Schema.JsonObject;
    /** Proof, Search, both purchasing contexts, Pricing and the renewal, in order; `page` is Search's answer. */
    readonly reads: (pricing: ListingRead, page?: Schema.JsonObject) => ListingRead[];
    readonly wire: {
      readonly optionRef: { readonly resourceId: string };
      readonly productRef: { readonly resourceId: string };
      readonly variantRef: { readonly resourceId: string };
    };
  };
}

const decodeAnswer = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const decodeSorts = Schema.decodeUnknownSync(Schema.Array(Schema.String));

export const pricingOutageScenario = <Failure>(
  pricedEdge: () => Effect.Effect<PricedEdge, Failure, Scope.Scope>,
  denied: ListingRead,
  outage: ListingRead,
) =>
  it.effect('H4-07: a Pricing outage answers only the verified Products, never a price, stock or a hidden count', () =>
    Effect.gen(function* pricingOutage() {
      const { ask, listing } = yield* pricedEdge();
      const { marketId, pricing, retailProfileId } = listing.body.retail;
      expect(pricing).toBe('one_unit');
      const { retailPricing, sorts, ...pricedPage } = listing.original;
      expect(retailPricing).toBeDefined();
      // Search offers no price order to a question that asks no price.
      const searchedPage = {
        ...pricedPage,
        sorts: decodeSorts(sorts).filter((sort) => sort !== 'PRICE_ASC' && sort !== 'PRICE_DESC'),
      };
      // What the same customer sees of the same verified page without asking for prices.
      const unpriced = yield* ask(listing.reads(outage, searchedPage).slice(0, 2), {
        ...listing.body,
        retail: { marketId, retailProfileId },
      });
      expect(unpriced.answer.status).toBe(200);
      const verifiedPage = decodeAnswer(unpriced.answer.text);

      const degraded: Answered[] = [];
      for (const pricingAnswer of [denied, outage]) {
        const { answer, called, record } = yield* ask(listing.reads(pricingAnswer));
        expect(called.filter((kind) => kind === 'pricing')).toHaveLength(1);
        expect(record).toMatchObject({ outcomeCode: 'PARTIAL' });
        degraded.push(answer);
      }
      // Stopping Pricing also takes down the currency-support read that precedes the alternatives read.
      const currencyOutage = [
        ...listing.reads(outage).slice(0, 2),
        { outcome: 'PRICING_CURRENCY_SUPPORT_UNAVAILABLE' },
      ];
      const early = yield* ask(currencyOutage);
      expect(early.called).not.toContain('pricing');
      expect(early.record).toMatchObject({ outcomeCode: 'PARTIAL', partialReason: 'pricing_unavailable' });
      degraded.push(early.answer);
      const [refused, unavailable] = degraded;
      // A refusal and an outage are one answer.
      expect([refused?.status, refused?.text]).toStrictEqual([unavailable?.status, unavailable?.text]);
      expect(early.answer.text).toBe(unavailable?.text);
      // Exactly the verified page: the same Products in the same order and the same exact count, with the stated gap,
      // the price policy the priced question asked about, and no price order.
      expect(decodeAnswer(unavailable?.text ?? '')).toStrictEqual({
        ...verifiedPage,
        metricScope: 'MATCHING_SELECTIONS',
        pricing: { state: 'unavailable' },
      });
      for (const answer of degraded) {
        expect(answer.status).toBe(200);
        for (const fabricated of ['"prices"', '"amount"', 'CZK', '"availability"', '"stock"', 'PRICED']) {
          expect(answer.text).not.toContain(fabricated);
        }
        // Nothing of what Search proved only for Pricing: the selections, the Catalog evidence and the customer.
        for (const hidden of [
          listing.buyerId,
          listing.wire.optionRef.resourceId,
          listing.wire.variantRef.resourceId,
          ...listing.handoffs.map(({ evidence }) => evidence.membership.attestationId),
        ]) {
          expect(answer.text).not.toContain(hidden);
        }
      }

      // A price range has no honest answer without prices: neither the unfiltered page nor an empty one.
      const ranged = yield* ask(listing.reads(outage), {
        ...listing.body,
        filters: { price: { max: '500', min: '150' } },
      });
      expect(ranged.answer.status).toBe(503);
      expect(decodeAnswer(ranged.answer.text)).toMatchObject({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
      expect(ranged.answer.text).not.toContain(listing.wire.productRef.resourceId);

      const earlyRange = yield* ask(currencyOutage, { ...listing.body, filters: { price: { max: '500' } } });
      expect(earlyRange.answer.status).toBe(503);
      expect(decodeAnswer(earlyRange.answer.text)).toMatchObject({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
      expect(earlyRange.answer.text).not.toContain(listing.wire.productRef.resourceId);

      // A mandatory gate that refuses stays a refusal while Pricing is out, and Pricing is never asked.
      const profile = yield* ask([...listing.reads(outage).slice(0, 3), { outcome: 'PROFILE_NOT_AVAILABLE' }]);
      expect(profile.answer.status).toBe(403);
      expect(decodeAnswer(profile.answer.text)).toMatchObject({ code: 'PROFILE_ACCESS_DENIED' });
      expect(profile.called).not.toContain('pricing');
      expect(profile.answer.text).not.toContain(listing.wire.productRef.resourceId);
    }),
  );
