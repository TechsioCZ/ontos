// @rstest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'effect-rstest';
import { createElement } from 'react';

import { CartAccessDenied } from '../../src/cart/cart-access-denied-error.ts';
import { CartOwnerUnavailable } from '../../src/cart/cart-owner-unavailable-error.ts';
import { CartRejected } from '../../src/cart/cart-rejected-error.ts';
import { CartRevisionConflict } from '../../src/cart/cart-revision-conflict-error.ts';
import { CartRuntimeContext } from '../../src/cart/cart-runtime.ts';
import { CartSelectionRequired } from '../../src/cart/cart-selection-required-error.ts';
import { CartWriteUncertain } from '../../src/cart/cart-write-uncertain-error.ts';
import { AddToCart } from '../../src/storefront/add-to-cart.tsx';
import { labelsOf } from '../../src/storefront/labels.ts';
import { scriptedPort } from '../support/cart-screen-world.ts';
import type { PortScript } from '../support/cart-screen-world.ts';

const choice = {
  amount: '2',
  productId: 'product-1',
  productName: 'Kladivo',
  unitId: 'unit-1',
  variantId: 'variant-1',
} as const;

const over = (script: PortScript, language = 'cs') => {
  const world = scriptedPort(script);
  const chosen = (amount: string) =>
    createElement(
      CartRuntimeContext.Provider,
      { value: world.runtime },
      createElement(AddToCart, { choice: { ...choice, amount }, labels: labelsOf(language), language }),
    );
  const { rerender } = render(chosen(choice.amount));
  return { calls: world.calls, chooseAmount: (amount: string) => rerender(chosen(amount)) };
};
const press = (name: RegExp | string) =>
  Effect.promise(async () => await userEvent.click(screen.getByRole('button', { name })));
const seen = (text: RegExp | string) => Effect.promise(async () => await screen.findByText(text));
const ADD = 'Přidat do košíku';
const RETRY = 'Zopakovat přidání';
const UNCERTAIN = /Nepodařilo se potvrdit, zda se produkt přidal/u;
const NOTHING_ADDED = 'Košík teď nelze změnit. Nic se nepřidalo.';
const adds = (calls: readonly unknown[][]) => calls.filter(([name]) => name === 'add');

afterEach(() => {
  cleanup();
});

describe('what adding a Variant to the Cart says (E29 #1946, #1952, #1997)', () => {
  it.effect(
    'says a Variant the owner refuses for this purchase cannot be bought, not that the Cart cannot be changed',
    () =>
      Effect.gen(function* refused() {
        over({ add: () => new CartRejected({ reason: 'NOT_IN_ASSORTMENT' }) });
        yield* press(ADD);
        yield* seen('Produkt nelze ve vašem nákupním kontextu koupit, proto nebyl přidán.');
        expect(screen.queryByText(/Košík teď nelze změnit/u)).toBeNull();
        expect(screen.queryByRole('button', { name: 'Zopakovat přidání' })).toBeNull();
      }),
  );

  it.effect('says it in English too, and keeps a refusal the owner does not explain as it was', () =>
    Effect.gen(function* english() {
      over({ add: () => new CartRejected({ reason: 'NOT_IN_ASSORTMENT' }) }, 'en');
      yield* press('Add to cart');
      yield* seen('The product cannot be bought in your shopping context, so it was not added.');
    }),
  );

  it.effect('keeps an unexplained refusal and an owner outage apart from it', () =>
    Effect.gen(function* apart() {
      over({ add: () => new CartRejected({ reason: 'NOT_ACCEPTED' }) });
      yield* press(ADD);
      yield* seen('Produkt se nepodařilo přidat. Košík zůstal, jak byl.');
      cleanup();
      over({ add: () => new CartOwnerUnavailable({ capability: 'ASSORTMENT' }) });
      yield* press(ADD);
      yield* seen('Košík teď nelze změnit. Nic se nepřidalo.');
    }),
  );

  it.effect('repeats a lost add with the very same key and says it is not applied twice', () =>
    Effect.gen(function* lost() {
      const { calls } = over({
        add: (call) => (call === 1 ? new CartWriteUncertain() : { outcome: 'CREATED', revision: '1' }),
      });
      yield* press(ADD);
      yield* seen(/Nepodařilo se potvrdit, zda se produkt přidal/u);
      yield* press('Zopakovat přidání');
      yield* seen('Přidáno do košíku.');
      expect(adds(calls)).toHaveLength(2);
      expect(adds(calls)[0]?.[3]).toBe(adds(calls)[1]?.[3]);
    }),
  );

  it.effect('says a stale Cart in its own words and offers no repeat', () =>
    Effect.gen(function* stale() {
      over({ add: () => new CartRevisionConflict({}) });
      yield* press(ADD);
      yield* seen('Košík se mezitím změnil. Otevřete ho a zkontrolujte jeho stav.');
    }),
  );

  it.effect('keeps a lost add undecided through an outage of its repeat, and repeats that same add to success', () =>
    Effect.gen(function* lostThenDown() {
      const { calls, chooseAmount } = over({
        add: (call) => {
          if (call === 1) {
            return new CartWriteUncertain();
          }
          return call === 4
            ? { outcome: 'CREATED', revision: '1' }
            : new CartOwnerUnavailable({ capability: call === 2 ? 'CART' : 'ASSORTMENT' });
        },
      });
      yield* press(ADD);
      yield* seen(UNCERTAIN);
      // What is chosen since then is another intent: the repeat is of the add that was sent.
      chooseAmount('5');
      for (const sent of [2, 3]) {
        yield* press(RETRY);
        yield* seen(UNCERTAIN);
        expect(adds(calls)).toHaveLength(sent);
        expect(screen.queryByText(NOTHING_ADDED)).toBeNull();
        // No second add under a fresh key is offered while the first one may have been applied.
        expect(screen.getByRole('button', { name: ADD })).toHaveProperty('disabled', true);
      }
      yield* press(RETRY);
      yield* seen('Přidáno do košíku.');
      expect(adds(calls)).toHaveLength(4);
      for (const sent of adds(calls)) {
        expect(sent).toStrictEqual(['add', choice.variantId, choice.amount, adds(calls)[0]?.[3]]);
      }
      expect(screen.getByRole('button', { name: ADD })).toHaveProperty('disabled', false);
    }),
  );

  it.effect('keeps the original add when a repeat is refused before the Cart can answer for the key', () =>
    Effect.gen(function* lostThenRefused() {
      const { calls, chooseAmount } = over({
        add: (call) => {
          if (call === 1) {
            return new CartWriteUncertain();
          }
          return call === 2 ? new CartRejected({ reason: 'NOT_IN_ASSORTMENT' }) : { outcome: 'CREATED', revision: '1' };
        },
      });
      yield* press(ADD);
      yield* seen(UNCERTAIN);
      chooseAmount('5');
      yield* press(RETRY);
      expect(screen.getByRole('button', { name: ADD })).toHaveProperty('disabled', true);
      expect(screen.queryByText(labelsOf('cs').product.addToCart.notPurchasable)).toBeNull();
      yield* seen(/Původní přidání se nepodařilo potvrdit/u);
      expect(screen.getByRole('link', { name: 'Zobrazit košík' }).getAttribute('href')).toBe('/cart');
      yield* press(RETRY);
      yield* seen('Přidáno do košíku.');
      expect(adds(calls)).toHaveLength(3);
      for (const sent of adds(calls)) {
        expect(sent).toStrictEqual(['add', choice.variantId, choice.amount, adds(calls)[0]?.[3]]);
      }
      expect(screen.getByRole('button', { name: ADD })).toHaveProperty('disabled', false);
    }),
  );

  it.effect('says nothing was added when a first add meets an outage, and takes the next press as a new add', () =>
    Effect.gen(function* firstDown() {
      const { calls } = over({ add: () => new CartOwnerUnavailable({ capability: 'CART' }) });
      yield* press(ADD);
      yield* seen(NOTHING_ADDED);
      expect(screen.queryByRole('button', { name: RETRY })).toBeNull();
      yield* press(ADD);
      yield* seen(NOTHING_ADDED);
      expect(adds(calls)).toHaveLength(2);
      expect(adds(calls)[0]?.[3]).not.toBe(adds(calls)[1]?.[3]);
    }),
  );

  for (const [notice, problem] of [
    ['forbidden', new CartAccessDenied({ expired: true })],
    ['selection', new CartSelectionRequired()],
  ] as const) {
    it.effect(`keeps a lost add unresolved without letting a different subject repeat it (${notice})`, () =>
      Effect.gen(function* lostThenDenied() {
        over({ add: (call) => (call === 1 ? new CartWriteUncertain() : problem) });
        yield* press(ADD);
        yield* seen(UNCERTAIN);
        yield* press(RETRY);
        yield* seen(labelsOf('cs').product.addToCart[notice]);
        expect(screen.getByRole('button', { name: ADD })).toHaveProperty('disabled', true);
        yield* seen(/Původní přidání se nepodařilo potvrdit/u);
        expect(screen.queryByRole('button', { name: RETRY })).toBeNull();
      }),
    );
  }
});
