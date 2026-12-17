import '../d24/server-only.ts';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import { StorefrontExactQuantitySchema } from '@app/commerce-storefront-api-contracts/price';
import { Effect, Match, Option, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';

import { RetailPriceReads } from '../d24/retail-price-reads.ts';
import { AvailabilityFacts } from '../resolution/availability-facts.ts';
import type { OwnerAnswer, OwnerFactsError } from '../resolution/owner-answer.ts';
import type { OwnerReadRequest } from '../resolution/owner-read-request.ts';
import type { OwnerUnavailableError } from '../resolution/owner-unavailable-error.ts';
import { PriceFacts } from '../resolution/price-facts.ts';
import { sameIdentity } from '../routing/same-identity.ts';
import { orFailedAs } from './optional-read.ts';
import type {
  RenderAvailabilityFact,
  RenderNotReadReason,
  RenderPriceFact,
  RenderPurchaseFacts,
} from './view/page-view.ts';

export const isQuantity = Schema.is(StorefrontExactQuantitySchema);

/**
 * The exact purchase a price and an availability are asked for. The quantity is a decimal string and stays one. A
 * signed-in visitor (`customerSession`) is read with the Retail price of their own profile (`retailProfileId`) and never
 * with the public one, and without a named profile is read nothing at all; a Guest is read publicly.
 */
export interface PurchaseAsk extends OwnerReadRequest {
  readonly productRef: ProductRef;
  readonly quantity: string;
  /** The Retail profile of the signed-in visitor, as their own session names it; none means no facts are read. */
  readonly retailProfileId?: string;
  readonly unitId: string;
  readonly variantRef: VariantRef;
}

/** Whose price a read is: the public one every visitor may see, or the signed-in customer's own Retail one. */
export const PurchaseAudienceSchema = Schema.Literals(['PUBLIC', 'RETAIL']);
export type PurchaseAudience = typeof PurchaseAudienceSchema.Type;

/** A visitor with a session is a signed-in customer and is read as one; any other is a Guest. */
export const audienceOf = ({ customerSession }: { readonly customerSession?: unknown }): PurchaseAudience =>
  customerSession === undefined ? 'PUBLIC' : 'RETAIL';

/**
 * The scope an answer is read for: the audience, the Retail customer when it is one, and the Market of the request. An
 * answer that carries another scope than the page's (the visitor signed in or out, is another customer, or chose another
 * Market while it was on the way) is the answer to another question, and is dropped. The scope is written into the page
 * and is only ever compared, so it is a digest: it names no Market, seller or profile.
 */
export const purchaseScopeOf = Effect.fn('StorefrontRender.purchaseScopeOf')(function* scopeOf(
  visitor: Pick<PurchaseAsk, 'context' | 'customerSession' | 'retailProfileId'>,
) {
  const digest = yield* Digest.Digest;
  const audience = audienceOf(visitor);
  const { market } = visitor.context;
  const profileId = audience === 'RETAIL' ? visitor.retailProfileId : undefined;
  const readFor = [audience, market?.marketId ?? '', market?.sellingLegalEntityId ?? '', profileId ?? ''].join(':');
  const bytes = yield* digest.digest(Digest.sha256, new TextEncoder().encode(readFor));
  return Base64Url.encode(bytes);
});

/** An answer is only the answer to the purchase it was asked for: another Variant, quantity or unit is no answer. */
const answersAsk = (
  facts: { readonly quantity: string; readonly unitId: string; readonly variantId: string },
  ask: PurchaseAsk,
): boolean =>
  sameIdentity(facts.variantId, ask.variantRef.resourceId) &&
  sameIdentity(facts.unitId, ask.unitId) &&
  facts.quantity === ask.quantity;

const notRead = (reason: RenderNotReadReason) => ({ kind: 'NOT_READ', reason }) as const;

/** What the page says of a read that could not be answered: the class of the failure and nothing else of it. */
const failedAs = (error: OwnerFactsError) =>
  Match.value(error).pipe(
    Match.tag('OwnerRateLimitedError', () => notRead('RATE_LIMITED')),
    Match.orElse(() => notRead('OUTAGE')),
  );

/**
 * Only a priced answer has an amount, and it is the total of the asked quantity before Tax: nothing is divided,
 * multiplied, rounded or converted, and no other outcome is turned into a number.
 */
const priceFactOf = (facts: StorefrontPrice): RenderPriceFact =>
  facts.outcome === 'PRICED'
    ? { amount: facts.amount, currencyCode: facts.currencyCode, kind: 'PRICED' }
    : { kind: facts.outcome };

/** What an owner's answer to the purchase asked is, as the page states it; a refusal is the owner not showing it. */
const answerOf = <
  Facts extends { readonly quantity: string; readonly unitId: string; readonly variantId: string },
  Fact,
>(
  answer: OwnerAnswer<Facts>,
  ask: PurchaseAsk,
  fact: (facts: Facts) => Fact,
): Fact | { readonly kind: 'NOT_READ'; readonly reason: RenderNotReadReason } => {
  if (answer.outcome !== 'DISCLOSED') {
    return notRead('REFUSED');
  }
  return answersAsk(answer.facts, ask) ? fact(answer.facts) : notRead('OUTAGE');
};

/** The public price of a Guest. */
const publicPriceOf = (ask: PurchaseAsk): Effect.Effect<RenderPriceFact, OwnerUnavailableError, PriceFacts> =>
  Effect.gen(function* readPrice() {
    const prices = yield* PriceFacts;
    return answerOf(yield* prices.read(ask), ask, priceFactOf);
  }).pipe((read) => orFailedAs(read, failedAs));

/**
 * The Retail price of a signed-in visitor. It is the only price they are read with: a refused session, a refusal, a
 * failure and a Retail owner that is not wired all leave the visitor with no price, and the public read is never asked
 * in their place.
 */
const retailPriceOf = (ask: PurchaseAsk): Effect.Effect<RenderPriceFact, OwnerUnavailableError> =>
  Effect.gen(function* readRetail() {
    const { customerSession, retailProfileId } = ask;
    const retail = yield* Effect.serviceOption(RetailPriceReads);
    if (customerSession === undefined || retailProfileId === undefined || Option.isNone(retail)) {
      return notRead('REFUSED');
    }
    const answer = yield* retail.value.read({
      context: ask.context,
      customerSession,
      productRef: ask.productRef,
      profileId: retailProfileId,
      quantity: ask.quantity,
      unitId: ask.unitId,
      variantRef: ask.variantRef,
    });
    if (answer.outcome === 'SESSION_REFUSED') {
      return notRead('SESSION_REFUSED');
    }
    return answerOf(answer, ask, priceFactOf);
  }).pipe((read) => orFailedAs(read, failedAs));

const availabilityOf = (
  ask: PurchaseAsk,
): Effect.Effect<RenderAvailabilityFact, OwnerUnavailableError, AvailabilityFacts> =>
  Effect.gen(function* readAvailability() {
    const availabilities = yield* AvailabilityFacts;
    return answerOf(yield* availabilities.read(ask), ask, ({ outcome }) => ({ kind: outcome }));
  }).pipe((read) => orFailedAs(read, failedAs));

/**
 * What the owners say of one exact purchase, as the page may show it. The price and the availability are two reads that
 * fail apart: each states its own answer or its own failure, and neither is ever replaced by a zero, an old answer, another
 * visitor's or the public price of a signed-in visitor. A quantity that is not an exact decimal is no purchase and nothing
 * is asked. Nothing is asked for a signed-in visitor whose Retail profile is not named either: their scope would be the
 * one of every such visitor, so an answer of one could be taken for another's.
 */
export const readPurchaseFacts = Effect.fn('StorefrontRender.readPurchaseFacts')(function* purchaseFacts(
  ask: PurchaseAsk,
): Effect.fn.Return<
  Option.Option<RenderPurchaseFacts>,
  OwnerUnavailableError,
  AvailabilityFacts | Digest.Digest | PriceFacts
> {
  const audience = audienceOf(ask);
  if (!isQuantity(ask.quantity) || (audience === 'RETAIL' && ask.retailProfileId === undefined)) {
    return Option.none();
  }
  const [price, availability] = yield* Effect.all(
    [audience === 'RETAIL' ? retailPriceOf(ask) : publicPriceOf(ask), availabilityOf(ask)],
    { concurrency: 2 },
  );
  return Option.some({
    availability,
    price,
    quantity: ask.quantity,
    scope: yield* purchaseScopeOf(ask),
    unitId: ask.unitId,
    variantId: ask.variantRef.resourceId.toLowerCase(),
  });
});
