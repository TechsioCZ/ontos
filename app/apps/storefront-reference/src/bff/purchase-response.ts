import type { PageView } from '@app/storefront-foundation/render/view';
import { jsonForScript } from '@app/storefront-foundation/render/view';
import { Effect, Option } from 'effect';

import { PURCHASE_MEDIA_TYPE, PURCHASE_QUANTITY_HEADER } from '../storefront/purchase-media-type.ts';
import { releasedPageOf } from './page-handoff.ts';
import type { HandoffContext } from './page-handoff.ts';

/** The most the framework's own render may take, as the guard bounds it. */
const RENDER_TIMEOUT = '35 seconds';

/** The server's per-request context, as far as the purchase response uses it. */
export interface PurchaseContext extends HandoffContext {
  readonly req: { readonly raw: Request };
}

/** Whether the visitor's browser asks for the purchase facts of a Variant and not for the page. */
export const asksForPurchase = (accept: string | null): boolean =>
  (accept ?? '').split(',').some((part) => part.trim().toLowerCase().startsWith(PURCHASE_MEDIA_TYPE));

/** The quantity a purchase ask names; none for a page request and for an ask that names none, which is one unit. */
export const askedQuantityOf = (headers: Headers): string | undefined =>
  asksForPurchase(headers.get('accept')) ? (headers.get(PURCHASE_QUANTITY_HEADER) ?? undefined) : undefined;

/** What a purchase answer depends on besides its address. */
const VARY = `Accept, ${PURCHASE_QUANTITY_HEADER}`;

/**
 * The purchase facts the gate released with the page: the price and availability of the one Variant the address names,
 * as the verified view holds them. A page with no Variant chosen, or none whose facts were read, answers 404 and no more:
 * nothing is asked of any owner here, and nothing stands in for a read that was not made.
 */
export const purchaseResponseOf = (page: Option.Option<PageView>): Response => {
  const purchase = page.pipe(Option.flatMapNullishOr(({ product }) => product?.purchase));
  return Option.match(purchase, {
    onNone: () => new Response(null, { headers: { 'cache-control': 'no-store', vary: VARY }, status: 404 }),
    onSome: (facts) =>
      new Response(jsonForScript({ purchase: facts }), {
        headers: {
          'cache-control': 'no-store',
          'content-type': `${PURCHASE_MEDIA_TYPE}; charset=utf-8`,
          vary: VARY,
        },
        status: 200,
      }),
  });
};

/**
 * The framework's middleware that answers a request for purchase facts from the page the gate released, instead of
 * rendering the page. It runs under the guard, so the host, the address, the Market and the Variant link were all decided
 * by the gate as for a page, and a request the gate refused never gets here. Any other request is the framework's.
 */
export const answerPurchase = Effect.fn('StorefrontBff.answerPurchase')(function* answer(
  context: PurchaseContext,
  next: () => Promise<void>,
) {
  if (!asksForPurchase(context.req.raw.headers.get('accept'))) {
    yield* Effect.promise(next).pipe(Effect.timeoutOption(RENDER_TIMEOUT));
    return Option.none<Response>();
  }
  return (yield* releasedPageOf(context)).pipe(purchaseResponseOf, Option.some);
});
