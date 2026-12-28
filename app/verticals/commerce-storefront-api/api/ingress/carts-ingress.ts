import type { StorefrontCartQuery, StorefrontCartCheckoutEntry } from '@app/commerce-storefront-api-contracts/carts';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';
import { HttpApiSchema } from 'effect/http-api';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { resolveHolder, scopeOf } from './cart-composition.ts';
import {
  askCheckoutEntry,
  noCart,
  projectBlockers,
  projectCart,
  readAnswer,
  readVerifiedCart,
  refuseContext,
} from './cart-operations.ts';
import type { ReadChannel } from './cart-operations.ts';
import { guestOrCustomerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';

export const cartsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.carts',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/*
 * One read of the caller's own Cart. A visitor with no Guest session holds nothing, and a Guest session that is no longer
 * Current holds nothing: both are `NO_OPEN_CART`, and a read never issues a Guest session or creates a Cart.
 */
const answerRead = Effect.fn('CartsIngress.read')(function* readCart(
  { query }: { readonly query: StorefrontCartQuery },
  channel: ReadChannel,
) {
  const holder = yield* resolveHolder(channel, query, 'READ', { change: { kind: 'READ' }, marketId: query.marketId });
  if (holder.kind === 'NO_HOLDER') {
    return readAnswer(noCart);
  }
  const outcome = yield* readVerifiedCart(channel, {
    display: 'display' in holder ? holder.display : undefined,
    guestSessionRef: channel.guestSessionRef,
    marketContextRef: 'marketContextRef' in holder ? holder.marketContextRef : undefined,
    marketId: query.marketId,
    scope: scopeOf(channel, query.marketId, holder.holder),
  });
  if (outcome.kind === 'REFUSED') {
    return outcome.reason === 'GUEST_CONTINUITY_NOT_CURRENT'
      ? readAnswer(noCart)
      : yield* refuseContext(channel, outcome, 'read');
  }
  return readAnswer(projectCart(outcome.view));
});

/**
 * Whether the Cart may enter Checkout. The Cart decides: the edge verifies the Cart's owners as for any read, then asks
 * the Cart's own `checkout-entry` Read for the exact revision it just verified, under the receipt of that verification.
 * Entry is `ALLOWED` only when the Cart answers `ENTER`; a Cart whose owners could not be verified, or whose answer is
 * anything else, is `NOT_ALLOWED`, and a visitor or customer with no Cart is told no Cart exists, as for any Cart that
 * is not theirs.
 */
const answerCheckoutEntry = Effect.fn('CartsIngress.checkoutEntry')(function* checkoutEntry(
  { query }: { readonly query: StorefrontCartQuery },
  channel: ReadChannel,
) {
  const holder = yield* resolveHolder(channel, query, 'READ', { change: { kind: 'READ' }, marketId: query.marketId });
  if (holder.kind === 'NO_HOLDER') {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' });
  }
  const scope = scopeOf(channel, query.marketId, holder.holder);
  const outcome = yield* readVerifiedCart(channel, {
    display: 'display' in holder ? holder.display : undefined,
    guestSessionRef: channel.guestSessionRef,
    marketContextRef: 'marketContextRef' in holder ? holder.marketContextRef : undefined,
    marketId: query.marketId,
    scope,
  });
  if (outcome.kind === 'REFUSED') {
    return outcome.reason === 'GUEST_CONTINUITY_NOT_CURRENT'
      ? yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' })
      : yield* refuseContext(channel, outcome, 'read');
  }
  const { view } = outcome;
  if (view.state !== 'OPEN_CART') {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' });
  }
  const projected = projectCart(view);
  if (projected.state !== 'OPEN_CART') {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_NOT_FOUND' });
  }
  // Without the Cart's verification of the owners there is no receipt to ask it under: nothing is entered on a read the
  // Cart itself states as unverified.
  if (!outcome.verified) {
    const body: StorefrontCartCheckoutEntry = {
      blockers: projected.readiness.blockers,
      cartId: projected.cartId,
      entry: 'NOT_ALLOWED',
      revision: projected.revision,
    };
    return HttpApiSchema.withHeaders({ body, headers: { etag: body.revision } });
  }
  const decision = yield* askCheckoutEntry(channel, {
    candidateReceipt: outcome.candidateReceipt,
    contextRef: outcome.contextRef,
    presentedRevision: view.revision,
    scope,
  });
  if (decision.kind === 'REVISION_CHANGED') {
    return yield* channel.refuse({ code: 'ACTION_REVISION_CONFLICT', status: 409 });
  }
  if (decision.kind === 'REFUSED') {
    return decision.reason === 'AUTHORITY_UNAVAILABLE'
      ? yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' })
      : yield* channel.refuse({
          code: decision.reason === 'AUTHORITY_DENIED' ? 'PROFILE_ACCESS_DENIED' : 'CUSTOMER_DATA_NOT_FOUND',
        });
  }
  const stated = {
    blockers: decision.kind === 'ENTER' ? [] : projectBlockers(decision.blockers),
    cartId: projected.cartId,
    entry: decision.kind === 'ENTER' ? 'ALLOWED' : 'NOT_ALLOWED',
    revision: projected.revision,
  } as const satisfies StorefrontCartCheckoutEntry;
  // The terms the entry rests on are stated only with an entry the Cart allowed on them.
  const body: StorefrontCartCheckoutEntry =
    decision.kind === 'ENTER' && projected.amounts !== undefined
      ? { ...stated, termsRef: projected.amounts.termsRef }
      : stated;
  return HttpApiSchema.withHeaders({ body, headers: { etag: body.revision } });
});

export const cartsChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'carts', (handlers) =>
  handlers
    .handle('read', guestOrCustomerRead({ channels: ['B2C', 'B2B'], routeKey: 'carts.read' }, answerRead))
    .handle(
      'checkout-entry',
      guestOrCustomerRead({ channels: ['B2C', 'B2B'], routeKey: 'carts.checkout-entry' }, answerCheckoutEntry),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(cartsChannelEntrypoint)));
