// @rstest-environment happy-dom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, expect, it } from 'effect-rstest';
import { createElement } from 'react';

import { useCartController } from '../../src/cart/cart-controller.ts';
import { CartPort, missingCartPort } from '../../src/cart/cart-model.ts';
import type { CartAnswer } from '../../src/cart/cart-model.ts';
import { CartRuntimeContext } from '../../src/cart/cart-runtime.ts';
import { czk } from '../support/cart-screen-world.ts';

const cartOf = (title: string): CartAnswer => ({
  freshness: 'VERIFIED',
  kind: 'CART',
  view: {
    blockers: [],
    lines: [{ id: title, requestedQuantity: '1', title, unitLabel: 'ks' }],
    revision: '1',
    verifiedTotal: czk('10'),
  },
});

afterEach(cleanup);

/** A screen that shows only what the controller says the Cart is, and a button that changes the subject. */
const Harness = () => {
  const cart = useCartController();
  const shown =
    cart.state.kind === 'FILLED' ? cart.state.view.lines.map(({ title }) => title).join(', ') : cart.state.kind;
  return createElement(
    'div',
    null,
    createElement('button', { onClick: () => cart.handleChooseSubject('b'), type: 'button' }, 'switch'),
    createElement('p', null, shown),
  );
};

it.effect(
  'shows nothing of the Cart of an earlier subject when its answer arrives after the person changed subject',
  () =>
    Effect.gen(function* scope() {
      const late = yield* Deferred.make<CartAnswer>();
      const calls = { open: 0 };
      const port: (typeof CartPort)['Service'] = {
        ...missingCartPort,
        chooseSubject: () => Effect.void,
        open: () => {
          calls.open += 1;
          return calls.open === 1 ? Deferred.await(late) : Effect.succeed(cartOf('Cart of B'));
        },
      };
      const runtime = ManagedRuntime.make(Layer.succeed(CartPort, port));
      render(createElement(CartRuntimeContext.Provider, { value: runtime }, createElement(Harness)));
      yield* Effect.promise(async () => await userEvent.click(screen.getByRole('button', { name: 'switch' })));
      yield* Effect.promise(async () => await waitFor(() => expect(screen.getByText('Cart of B')).toBeTruthy()));
      yield* Deferred.succeed(late, cartOf('Cart of A'));
      // A click gives the earlier answer's fiber and React the turns they need before the screen is read again.
      yield* Effect.promise(async () => await userEvent.click(screen.getByRole('button', { name: 'switch' })));
      yield* Effect.promise(async () => await waitFor(() => expect(screen.getByText('Cart of B')).toBeTruthy()));
      expect(screen.queryByText('Cart of A')).toBeNull();
      expect(screen.getByText('Cart of B')).toBeTruthy();
    }),
);
