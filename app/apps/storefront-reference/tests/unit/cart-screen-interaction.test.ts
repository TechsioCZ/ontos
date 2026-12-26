// @rstest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'effect-rstest';
import { createElement } from 'react';

import { CartScreen } from '../../src/cart/cart-screen.tsx';
import type { CartActions } from '../../src/cart/cart-screen.tsx';
import type { PendingWrite } from '../../src/cart/cart-model.ts';
import { screenOfAnswer, screenOfFailure } from '../../src/cart/cart-model.ts';
import { CartRevisionConflict } from '../../src/cart/cart-revision-conflict-error.ts';
import { CartWriteUncertain } from '../../src/cart/cart-write-uncertain-error.ts';
import type { CartLine, CartView } from '../../src/cart/cart-view.ts';
import { labelsOf } from '../../src/storefront/labels.ts';

/** What the screen sent, in order: a handler that records its call, so a test asserts what really went out. */
const recorder = () => {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
    };
  const actions: CartActions = {
    handleChangeQuantity: record('change'),
    handleConfirmPrice: record('confirm'),
    handleContinue: record('continue'),
    handleReload: record('reload'),
    handleRemove: record('remove'),
    handleRetryWrite: record('retry'),
    handleReverify: record('reverify'),
    handleShowCurrent: record('current'),
  };
  return { actions, calls };
};

const czk = (amount: string) => ({ amount, currencyCode: 'CZK' });
const line = (extra: Partial<CartLine> = {}): CartLine => ({
  id: 'line-1',
  requestedQuantity: '3',
  title: 'Kladivo',
  unitLabel: 'ks',
  ...extra,
});
const view = (extra: Partial<CartView> = {}): CartView => ({
  blockers: [],
  lines: [line({ lineTotalBeforeTax: czk('300') })],
  revision: '7',
  totals: { goodsBeforeTax: czk('300'), tax: czk('63'), total: czk('363'), voucher: { kind: 'NOT_APPLIED' } },
  ...extra,
});
const filled = (extra: Partial<CartView> = {}) =>
  screenOfAnswer({ freshness: 'VERIFIED', kind: 'CART', view: view(extra) });

const show = (state: ReturnType<typeof screenOfAnswer>, actions: CartActions, pending = false) =>
  render(createElement(CartScreen, { actions, labels: labelsOf('cs'), language: 'cs', pending, state }));

const quantityInput = () => screen.getByRole<HTMLInputElement>('spinbutton', { name: /Množství/u });
const click = (name: RegExp | string) => Effect.promise(() => userEvent.click(screen.getByRole('button', { name })));

afterEach(cleanup);

describe('what the Cart screen really sends', () => {
  it.effect('sends Remove for its own line at the revision it showed', () =>
    Effect.gen(function* scenario() {
      const { actions, calls } = recorder();
      show(filled(), actions);
      yield* click(/Odebrat z košíku/u);
      expect(calls).toEqual([['remove', 'line-1', '7']]);
    }),
  );

  it.effect('sends a new quantity once on commit, at the revision it showed', () =>
    Effect.gen(function* scenario() {
      const { actions, calls } = recorder();
      show(filled(), actions);
      yield* Effect.promise(() => userEvent.clear(quantityInput()));
      yield* Effect.promise(() => userEvent.type(quantityInput(), '5'));
      yield* Effect.promise(() => userEvent.tab());
      expect(calls).toEqual([['change', 'line-1', '5', '7']]);
    }),
  );

  it.effect('sends nothing when the field is left with the quantity it showed', () =>
    Effect.gen(function* scenario() {
      const { actions, calls } = recorder();
      show(filled(), actions);
      yield* Effect.promise(() => userEvent.click(quantityInput()));
      yield* Effect.promise(() => userEvent.tab());
      expect(calls).toEqual([]);
    }),
  );

  it.effect(
    'never turns zero or an empty field into a removal: it sends nothing, says so on the field and restores the quantity',
    () =>
      Effect.gen(function* scenario() {
        const { actions, calls } = recorder();
        show(filled(), actions);
        yield* Effect.promise(() => userEvent.clear(quantityInput()));
        yield* Effect.promise(() => userEvent.type(quantityInput(), '0'));
        yield* Effect.promise(() => userEvent.tab());
        expect(calls).toEqual([]);
        expect(screen.getByText(/větší než nula/u)).toBeTruthy();
        expect(quantityInput().value).toBe('3');
      }),
  );

  it('puts the quantity the owner normalized to into the field, over what was typed', () => {
    const { actions } = recorder();
    const rendered = show(filled(), actions);
    expect(quantityInput().value).toBe('3');
    rendered.rerender(
      createElement(CartScreen, {
        actions,
        labels: labelsOf('cs'),
        language: 'cs',
        state: filled({ lines: [line({ normalizedQuantity: '4' })] }),
      }),
    );
    expect(quantityInput().value).toBe('4');
  });

  it.effect(
    'confirms exactly the price shown, at the revision it was shown at, and only when the customer clicks',
    () =>
      Effect.gen(function* scenario() {
        const { actions, calls } = recorder();
        show(
          filled({
            blockers: ['PRICE_RECONFIRMATION'],
            lines: [line({ priceChange: { direction: 'UP', previous: czk('100'), proposed: czk('110') } })],
          }),
          actions,
        );
        expect(calls).toEqual([]);
        yield* click(/Přijmout cenu/u);
        expect(calls).toEqual([['confirm', 'line-1', czk('110'), '7']]);
      }),
  );

  it.effect('continues only on a verified Cart without blockers, and sends nothing from a disabled button', () =>
    Effect.gen(function* scenario() {
      const ready = recorder();
      show(filled(), ready.actions);
      yield* click('Pokračovat');
      expect(ready.calls).toEqual([['continue']]);
      cleanup();
      const blocked = recorder();
      show(filled({ blockers: ['SOLD_OUT'], lines: [line({ issue: 'SOLD_OUT' })] }), blocked.actions);
      yield* click('Pokračovat');
      expect(blocked.calls).toEqual([]);
    }),
  );

  it.effect('turns every control that sends a write off while one is on its way', () =>
    Effect.gen(function* scenario() {
      const { actions, calls } = recorder();
      show(
        filled({
          blockers: ['PRICE_RECONFIRMATION'],
          lines: [line({ priceChange: { direction: 'DOWN', previous: czk('100'), proposed: czk('90') } })],
        }),
        actions,
        true,
      );
      yield* Effect.all([click(/Odebrat z košíku/u), click(/Přijmout cenu/u), click('Pokračovat')]);
      expect(quantityInput().disabled).toBe(true);
      expect(calls).toEqual([]);
    }),
  );

  it.effect('offers the current Cart of a conflict, or a reload where there is none, and sends that', () =>
    Effect.gen(function* scenario() {
      const withCurrent = recorder();
      show(screenOfFailure(new CartRevisionConflict({ current: view() })), withCurrent.actions);
      yield* click('Zobrazit aktuální košík');
      expect(withCurrent.calls).toEqual([['current']]);
      cleanup();
      const without = recorder();
      show(screenOfFailure(new CartRevisionConflict({})), without.actions);
      yield* click('Načíst košík znovu');
      expect(without.calls).toEqual([['reload']]);
    }),
  );

  it.effect('repeats the very write that was lost, with the key it carries', () =>
    Effect.gen(function* scenario() {
      const write: PendingWrite = {
        change: { ifRevision: '7', lineId: 'line-1', operationKey: 'key-1', quantity: '5' },
        kind: 'CHANGE_QUANTITY',
      };
      const { actions, calls } = recorder();
      show(screenOfFailure(new CartWriteUncertain(), { write }), actions);
      yield* click('Zopakovat změnu');
      expect(calls).toEqual([['retry', write]]);
    }),
  );
});
