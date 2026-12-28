import { Effect, Layer, Option, Ref } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { cartBffPortLayer, CartPortEnvironment } from './cart/cart-bff-port.ts';
import { sessionLabelStore } from './cart/cart-line-labels.ts';
import { checkoutBffPortLayer } from './checkout/checkout-bff-port.ts';

/**
 * What the Cart port needs of the page it runs in: the origin of its own backend, the names the Product pages remembered
 * in the browser's session storage, and the subject and anti-forgery token the page holds. It is built when the Cart is
 * first used, in a browser.
 */
const cartPortEnvironment = Layer.effect(
  CartPortEnvironment,
  Effect.gen(function* makeEnvironment() {
    return {
      labels: sessionLabelStore(globalThis.sessionStorage),
      origin: globalThis.location.origin,
      subject: yield* Ref.make(Option.none<string>()),
      token: yield* Ref.make(Option.none<string>()),
    };
  }),
);

/** The Cart and Checkout ports of the storefront's browser code, over the browser's `fetch` and the page it runs in. */
export const storefrontBrowserCartLayer = Layer.merge(cartBffPortLayer, checkoutBffPortLayer).pipe(
  Layer.provideMerge(Layer.merge(FetchHttpClient.layer, cartPortEnvironment)),
);
