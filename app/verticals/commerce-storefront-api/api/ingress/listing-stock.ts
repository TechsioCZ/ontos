import { CurrentAvailabilitySetRequestSchema } from '@app/availability-contracts/current-availability-set';
import { executeCurrentAvailabilitySetWithAuthorization } from '@app/availability-contracts/current-availability-set/client';
import type { AvailabilitySetItem } from '@app/availability-contracts/current-availability-values';
import type { StorefrontPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import type { StorefrontStockRoster } from '@app/commerce-search-contracts/domain/storefront-search';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Clock, Duration, Effect, Option, Redacted, Schema } from 'effect';

import { channelOutboundTransport } from './channel-gateway.ts';
import { OwnerClock } from './owner-clock.ts';
import { millis, sameContext, sameGuest } from './product-availability.ts';

export type NamedRoster = Extract<StorefrontStockRoster, { readonly state: 'named' }>['products'];
type IssuedView = Extract<StorefrontPurchasingContextView, { outcome: 'ISSUED' }>;
type SetItems = readonly AvailabilitySetItem[];

const sameItems = Schema.toEquivalence(CurrentAvailabilitySetRequestSchema.fields.items);

const askListingStock = Effect.fn('StorefrontSearch.askListingStock')(function* askListingStock(
  channel: StorefrontChannelRequestContext,
  view: IssuedView,
  marketId: string,
  items: readonly unknown[],
  started: number,
  finishBy: number,
) {
  const { purchasingContext: issued } = view;
  const ready = yield* Clock.currentTimeMillis;
  const operationTime = millis(view.operationTime);
  const owners = new OwnerClock();
  const dated = owners.observes(operationTime, channel.startedAtMillis, ready);
  const until = Math.min(finishBy, owners.localEnd(millis(view.validUntil)));
  if (
    issued === undefined ||
    view.marketId !== marketId ||
    issued.contextRef !== view.marketContextRef ||
    view.channelId !== channel.channel ||
    view.channelId !== 'B2C' ||
    view.sellingLegalEntityId !== channel.sellingLegalEntityId ||
    issued.currencyResolution.currencyCode !== view.currencyCode ||
    !sameGuest(channel, issued) ||
    !(dated && started <= ready && ready < until)
  ) {
    return Option.none<SetItems>();
  }
  // Availability resolves the reference with Customer Context; it states no context fact of its own.
  const payload = yield* Schema.decodeUnknownEffect(CurrentAvailabilitySetRequestSchema)({
    contextResolutionRef: issued.contextRef,
    items,
  });
  const delegation = yield* channel.delegate('availability');
  const sent = yield* Clock.currentTimeMillis;
  if (!(ready <= sent && sent < until)) {
    return Option.none<SetItems>();
  }
  const answer = yield* executeCurrentAvailabilitySetWithAuthorization(
    payload,
    Redacted.value(delegation.authorization),
    channel.correlationId,
    { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
  ).pipe(Effect.provideContext(channelOutboundTransport), Effect.timeout(Duration.millis(until - sent)));
  const received = yield* Clock.currentTimeMillis;
  const evaluated = millis(answer.evaluatedAt);
  return Option.some<SetItems>(answer.items).pipe(
    Option.filter(
      () =>
        operationTime <= evaluated &&
        owners.observes(evaluated, sent, received) &&
        received < until &&
        answer.purchasingContext.verificationRef ===
          `ccc:display-only:verification:${issued.accessDecision.decisionRevision}` &&
        sameContext(channel, view, answer.purchasingContext) &&
        sameItems(
          answer.items.map(({ selection, unitRef }) => ({ selection, unitRef })),
          payload.items,
        ),
    ),
  );
});

/**
 * Availability's answer when it came by `finishBy`: any refusal, failure or lateness leaves no stock. Stock begun beside
 * the renewed observation is taken after it under the cutoff the renewal left, so a lease the renewal shortened ends
 * that read exactly as it ends one asked only now.
 */
export const stockAnsweredBy = Effect.fnUntraced(function* stockAnsweredBy<
  Failure extends { readonly _tag: string },
  Requirements,
>(answer: Effect.Effect<Option.Option<SetItems>, Failure, Requirements>, finishBy: number) {
  const remaining = finishBy - (yield* Clock.currentTimeMillis);
  if (remaining <= 0) {
    return Option.none<SetItems>();
  }
  return yield* answer.pipe(
    Effect.timeout(Duration.millis(remaining)),
    Effect.tapError(({ _tag }) => Effect.logWarning('The listing stock was not answered', { failure: _tag })),
    Effect.orElseSucceed(() => Option.none<SetItems>()),
  );
});

/**
 * The stock of one listed page: one Availability set read for every Variant Search's Catalog roster names, informational
 * and live, in the storefront's display purchasing context of the Market. Any refusal, failure or lateness leaves no
 * stock, never a negative. A roster without Variants asks nothing.
 */
export const readListingStock = Effect.fn('StorefrontSearch.listingStock')(function* readListingStock<
  ContextError extends { readonly _tag: string },
  ContextRequirements,
>(
  channel: StorefrontChannelRequestContext,
  marketId: string,
  roster: NamedRoster,
  purchasingContext: Effect.Effect<StorefrontPurchasingContextView, ContextError, ContextRequirements>,
  finishBy: number,
) {
  const items = roster.flatMap(({ productRef, variants }) =>
    variants.map(({ unitRef, variantRef }) => ({ selection: { productRef, variantRef }, unitRef })),
  );
  if (items.length === 0) {
    return Option.some<SetItems>([]);
  }
  const started = yield* Clock.currentTimeMillis;
  if (!(channel.startedAtMillis <= started && started < finishBy)) {
    return Option.none<SetItems>();
  }
  return yield* purchasingContext.pipe(
    Effect.flatMap((view) =>
      view.outcome === 'ISSUED'
        ? askListingStock(channel, view, marketId, items, started, finishBy)
        : Effect.logWarning('No purchasing context was issued for the listing stock', {
            outcome: view.outcome,
          }).pipe(Effect.as(Option.none<SetItems>())),
    ),
    (answer) => stockAnsweredBy(answer, finishBy),
  );
});
