import { createRoot } from 'react-dom/client';

import { screenOfAnswer, screenOfFailure } from '../../src/cart/cart-model.ts';
import type { CartScreenState } from '../../src/cart/cart-model.ts';
import { CartOwnerUnavailable } from '../../src/cart/cart-owner-unavailable-error.ts';
import { CartRejected } from '../../src/cart/cart-rejected-error.ts';
import { CartScreen } from '../../src/cart/cart-screen.tsx';
import type { CartActions } from '../../src/cart/cart-screen.tsx';
import type { CartView } from '../../src/cart/cart-view.ts';
import { labelsOf } from '../../src/storefront/labels.ts';

/*
 * A test-only mount of the real Cart screen for the browser test (#1975). It is no route of the application: the page is
 * answered by the spec's own harness. The scenarios are the screen's own states, built with the model's own functions; the
 * actions only record what the screen sent, so the spec asserts what a customer's keyboard really caused.
 */
const czk = (amount: string) => ({ amount, currencyCode: 'CZK' });
const view: CartView = {
  blockers: [],
  lines: [
    { id: 'line-1', lineTotalBeforeTax: czk('300'), requestedQuantity: '3', title: 'Kladivo', unitLabel: 'ks' },
    { id: 'line-2', lineTotalBeforeTax: czk('50'), requestedQuantity: '1', title: 'Hřebíky', unitLabel: 'ks' },
  ],
  revision: '7',
  totals: { goodsBeforeTax: czk('350'), tax: czk('73.5'), total: czk('423.5'), voucher: { kind: 'NOT_APPLIED' } },
};
const previous = { freshness: 'VERIFIED' as const, view };

const scenarios = {
  empty: screenOfAnswer({ kind: 'NO_CART' }),
  filled: screenOfAnswer({ freshness: 'VERIFIED', kind: 'CART', view }),
  outage: screenOfFailure(new CartOwnerUnavailable({ capability: 'AVAILABILITY' }), { previous }),
  rejected: screenOfFailure(new CartRejected({ reason: 'NOT_AVAILABLE' }), { lineId: 'line-1', previous }),
  stale: { freshness: 'STALE', kind: 'FILLED', view } satisfies CartScreenState,
};

const calls: unknown[][] = [];
const callsElement = document.querySelector('#calls');
const record =
  (name: string) =>
  (...args: unknown[]) => {
    calls.push([name, ...args]);
    if (callsElement !== null) {
      callsElement.textContent = JSON.stringify(calls);
    }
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

/** The scenario and whether a write is pending come from the address: `?scenario=outage&pending=1`. */
const asked = new URLSearchParams(location.search);
const name = asked.get('scenario');
const state: CartScreenState | undefined = Object.entries(scenarios).find(([key]) => key === name)?.[1];
const mountPoint = document.querySelector('#root');
if (state !== undefined && mountPoint !== null) {
  createRoot(mountPoint).render(
    <CartScreen
      actions={actions}
      labels={labelsOf('cs')}
      language="cs"
      pending={asked.get('pending') === '1'}
      state={state}
    />,
  );
  document.documentElement.dataset['ready'] = 'true';
}
