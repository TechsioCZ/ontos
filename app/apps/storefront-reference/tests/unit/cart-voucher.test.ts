// @rstest-environment happy-dom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Deferred, Effect, ManagedRuntime } from 'effect';
import type { Schema } from 'effect';
import { afterEach, expect, it } from 'effect-rstest';
import { createElement } from 'react';

import { CartPage } from '../../src/cart/cart-page.tsx';
import { CartRuntimeContext } from '../../src/cart/cart-runtime.ts';
import { portLayerOver } from '../support/cart-port-world.ts';
import { sessionAnswer, sessionWorld, TOKEN } from '../support/session-world.ts';

const cartId = '0198c000-0000-7000-8000-0000000000d1';
const lineId = '0198c000-0000-7000-8000-0000000000e1';
const unitId = '0198c000-0000-7000-8000-0000000000f3';
const productId = '0198c000-0000-7000-8000-0000000000f1';
const variantId = '0198c000-0000-7000-8000-0000000000f2';
const grossLabel = 'Sleva s DPH (již započtena)';
const totalLabel = 'Cena s DPH (bez dopravy)';
const clearLabel = 'Odebrat voucher z košíku';
const code = 'JARO-2027';
const codeField = () => screen.getByLabelText<HTMLInputElement>('Kód voucheru');
const quantity = () => screen.getByRole<HTMLInputElement>('spinbutton');
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const press = (name: string) => Effect.promise(() => userEvent.click(button(name)));
const enter = (value: string) =>
  Effect.promise(() => userEvent.type(codeField(), value)).pipe(Effect.andThen(press('Použít voucher')));
const eventually = (check: () => void) => Effect.promise(() => waitFor(check));
const row = (label: string) =>
  screen.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent?.replaceAll(/\s+/gu, ' ');

const applied = (amount: string, amountBasis = 'GROSS') => ({
  discount: { amount, amountBasis, currencyCode: 'CZK' },
  kind: 'APPLIED',
});
const changed = (revision: number) => sessionAnswer(200, { cartId, outcome: 'UPDATED', revision });
const read = (
  revision: number,
  quantityAmount: string,
  total: string,
  tax: string,
  extra: Readonly<Record<string, Schema.Json>> = {},
) => {
  const cart = {
    amounts: {
      currencyCode: 'CZK',
      displayMode: 'GROSS',
      lines: [{ amount: total, lineId }],
      tax: { amount: tax, currencyCode: 'CZK', kind: 'TAX_AMOUNT' },
      termsRef: `terms-${revision}`,
      total,
      ...extra,
    },
    cartId,
    lines: [{ lineId, productId, quantity: { amount: quantityAmount, unitId }, variantId }],
    readiness: { blockers: [], state: 'READY' },
    revision,
    state: 'OPEN_CART',
  };
  const choices = { vouchers: { cartVoucherId: '0198c000-0000-7000-8000-0000000000a1', product: [] } };
  return sessionAnswer(200, extra['voucher'] === undefined ? cart : { ...cart, choices });
};

const initial = () => read(7, '3', '300', '63');
const discounted = () => read(8, '3', '270', '56.70', { voucher: applied('36.3') });

/** Only the HTTP replies are scripted. The page decodes each read through its real Cart port and controller. */
const showCart = (first: Response, ...rest: readonly (Effect.Effect<Response> | Response)[]) => {
  const session = sessionWorld();
  session.answer(sessionAnswer(200, { signedIn: false }));
  const network = sessionWorld();
  network.answer(first, sessionAnswer(200, { outcome: 'NOTHING_TO_TRANSFER' }), ...rest);
  const runtime = ManagedRuntime.make(portLayerOver(network.layer, { token: TOKEN }));
  render(
    session.inside(
      createElement(CartRuntimeContext.Provider, { value: runtime }, createElement(CartPage, { language: 'cs-CZ' })),
    ),
  );
  return network;
};

const expectForgotten = (typed: string) => {
  expect(codeField().value).toBe('');
  expect(document.documentElement.outerHTML).not.toContain(typed);
  expect(JSON.stringify([globalThis.location.href, document.cookie, localStorage, sessionStorage])).not.toContain(
    typed,
  );
};

afterEach(cleanup);

it.effect(
  'shows only the current read’s savings, discounted goods and VAT after entry, a quantity edit and clear',
  () =>
    Effect.gen(function* scenario() {
      const refresh = yield* Deferred.make<Response>();
      const repriced = yield* Deferred.make<Response>();
      const network = showCart(
        initial(),
        changed(8),
        Deferred.await(refresh),
        changed(9),
        Deferred.await(repriced),
        changed(10),
        read(10, '5', '500', '105'),
      );
      yield* eventually(() => expect(row(totalLabel)).toBe('363,00 Kč'));
      expect(screen.queryByText(/Sleva|Voucher nebyl použit/u)).toBeNull();
      yield* enter(` ${code} `);
      yield* eventually(() => expect(network.calls().at(-1)).toBe('GET /_bff/carts/current'));
      expectForgotten(code);
      expect(button(clearLabel).disabled).toBe(true);
      expect(button('Pokračovat').disabled).toBe(true);
      expect(screen.queryByText(/Sleva/u)).toBeNull();
      expect(screen.queryByText(totalLabel)).toBeNull();
      yield* Deferred.succeed(refresh, discounted());
      yield* eventually(() => expect(row(grossLabel)).toBe('36,30 Kč'));
      expect(screen.getByText('Částka: 270,00 Kč')).toBeTruthy();
      expect(row('Zboží před daní')).toBe('270,00 Kč');
      expect(row('Daň')).toBe('56,70 Kč');
      expect(row(totalLabel)).toBe('326,70 Kč');
      expect(button('Pokračovat').disabled).toBe(false);
      yield* Effect.promise(() => userEvent.clear(quantity()));
      yield* Effect.promise(() => userEvent.type(quantity(), '5'));
      yield* Effect.promise(() => userEvent.tab());
      yield* eventually(() => expect(quantity().disabled).toBe(true));
      expect(screen.queryByText(grossLabel)).toBeNull();
      expect(screen.queryByText('Částka: 270,00 Kč')).toBeNull();
      expect(screen.queryByText(totalLabel)).toBeNull();
      yield* Deferred.succeed(repriced, read(9, '5', '450', '94.50', { voucher: applied('60.5') }));
      yield* eventually(() => expect(row(grossLabel)).toBe('60,50 Kč'));
      expect(row('Zboží před daní')).toBe('450,00 Kč');
      expect(row('Daň')).toBe('94,50 Kč');
      expect(row(totalLabel)).toBe('544,50 Kč');
      yield* press(clearLabel);
      yield* eventually(() => expect(row(totalLabel)).toBe('605,00 Kč'));
      expect(screen.queryByText(/Sleva|Voucher nebyl použit/u)).toBeNull();
      expectForgotten(code);
      const writes = network.seen().filter(({ method, path }) => method !== 'GET' && !path.endsWith('/transfer'));
      expect(writes.map(({ body, headers, method }) => [method, headers['if-match'], JSON.parse(body)])).toEqual([
        ['POST', '"7"', { kind: 'ENTER_VOUCHER_CODE', target: { kind: 'CART' }, voucherCode: code }],
        ['PATCH', '"8"', { quantity: { amount: '5', unitId } }],
        ['POST', '"9"', { kind: 'CLEAR_CART_VOUCHER' }],
      ]);
      expect(new Set(writes.map(({ headers }) => headers['idempotency-key'])).size).toBe(3);
    }),
);

it.effect('never substitutes an acknowledgement, refused code or missing benefit for a verified discount', () =>
  Effect.gen(function* scenario() {
    const network = showCart(
      initial(),
      sessionAnswer(422, { code: 'ACTION_INVALID_INPUT', status: 422 }),
      sessionAnswer(422, { code: 'ACTION_INVALID_INPUT', refusal: 'VOUCHER_BASIS_MISSING', status: 422 }),
      changed(8),
      read(8, '3', '300', '63', { voucher: { kind: 'NOT_APPLIED' } }),
    );
    yield* eventually(() => expect(row(totalLabel)).toBe('363,00 Kč'));
    yield* enter('NEZNAMY');
    yield* eventually(() => expect(screen.getByRole('alert').textContent).toContain('Kód se nepodařilo přijmout'));
    expectForgotten('NEZNAMY');
    yield* enter(code);
    yield* eventually(() => expect(screen.getByRole('alert').textContent).toContain('Slevu zatím nelze ověřit'));
    expectForgotten(code);
    expect(screen.queryByText(/Sleva|Voucher nebyl použit/u)).toBeNull();
    expect(row(totalLabel)).toBe('363,00 Kč');
    yield* enter(code);
    yield* eventually(() => expect(row('Voucher')).toBe('Voucher nebyl použit'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/Sleva/u)).toBeNull();
    expect(row(totalLabel)).toBe('363,00 Kč');
    expect(network.calls().filter((call) => call === 'GET /_bff/carts/current')).toHaveLength(2);
  }),
);

it.effect(
  'hides the old benefit during an uncertain write, then retries only the same decision and reads fresh amounts',
  () =>
    Effect.gen(function* scenario() {
      const network = showCart(
        read(8, '3', '260', '54.60', { voucher: applied('48.4') }),
        sessionAnswer(503, { code: 'ACTION_COMMIT_UNCONFIRMED', status: 503 }),
        changed(9),
        read(9, '3', '270', '56.70', { voucher: applied('36.3') }),
      );
      yield* eventually(() => expect(row(grossLabel)).toBe('48,40 Kč'));
      yield* enter(code);
      yield* eventually(() => expect(button('Zopakovat změnu')).toBeTruthy());
      expectForgotten(code);
      expect(screen.queryByText(grossLabel)).toBeNull();
      expect(screen.queryByText('Částka: 260,00 Kč')).toBeNull();
      expect(screen.queryByText(totalLabel)).toBeNull();
      expect(button('Pokračovat').disabled).toBe(true);
      expect(codeField().disabled).toBe(true);
      expect(button(clearLabel).disabled).toBe(true);
      yield* press('Zopakovat změnu');
      yield* eventually(() => expect(row(grossLabel)).toBe('36,30 Kč'));
      expect(row(totalLabel)).toBe('326,70 Kč');
      expect(codeField().disabled).toBe(false);
      expectForgotten(code);
      const attempts = network.seen().filter(({ path }) => path.endsWith('/choices'));
      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.headers['idempotency-key']).toMatch(/^[\da-f]{32}$/u);
      expect(attempts[1]?.headers['idempotency-key']).toBe(attempts[0]?.headers['idempotency-key']);
      for (const { body, headers } of attempts) {
        expect(headers['if-match']).toBe('"8"');
        expect(JSON.parse(body)).toEqual({ kind: 'ENTER_VOUCHER_CODE', target: { kind: 'CART' }, voucherCode: code });
      }
    }),
);

for (const [problem, reply] of [
  ['unavailable', () => sessionAnswer(503, { code: 'ACTION_SERVICE_UNAVAILABLE', status: 503 })],
  ['older than the acknowledged revision', discounted],
] as const) {
  it.effect(`does not reinstate a cleared voucher when the read is ${problem}, and retries only the read`, () =>
    Effect.gen(function* scenario() {
      const network = showCart(discounted(), changed(9), reply(), read(9, '3', '300', '63'));
      yield* eventually(() => expect(row(grossLabel)).toBe('36,30 Kč'));
      yield* press(clearLabel);
      yield* eventually(() => expect(button('Ověřit znovu')).toBeTruthy());
      expect(screen.getByRole('alert').textContent).toBe('Aktuální obsah košíku se nepodařilo načíst.');
      expect(screen.queryByText(/Sleva|Nic se nezměnilo/u)).toBeNull();
      expect(screen.queryByText(totalLabel)).toBeNull();
      expect(screen.queryByText('Zopakovat změnu')).toBeNull();
      yield* press('Ověřit znovu');
      yield* eventually(() => expect(row(totalLabel)).toBe('363,00 Kč'));
      expect(screen.queryByText(grossLabel)).toBeNull();
      expect(network.calls().filter((call) => call.endsWith('/choices'))).toHaveLength(1);
    }),
  );
}

it.effect('preserves the benefit’s exact digits and tax basis when the display mode is net or no VAT is added', () =>
  Effect.gen(function* scenario() {
    showCart(
      read(7, '3', '270', '56.7', { displayMode: 'NET', voucher: applied('12.3456') }),
      changed(8),
      read(8, '3', '267.5', '0', {
        displayMode: 'NO_TAX_ADDED',
        tax: { kind: 'SELLER_NOT_VAT_PAYER' },
        voucher: applied('32.5', 'NET_TAX_EXCLUSIVE'),
      }),
    );
    yield* eventually(() => expect(row(grossLabel)).toBe('12,3456 Kč'));
    expect(row('Cena bez DPH (bez dopravy)')).toBe('270,00 Kč');
    expect(row('DPH (připočte se)')).toBe('56,70 Kč');
    yield* enter('PODZIM');
    yield* eventually(() => expect(row('Sleva bez DPH (již započtena)')).toBe('32,50 Kč'));
    expect(row('Konečná cena (bez dopravy)')).toBe('267,50 Kč');
    expect(row('Daň')).toBe('Prodávající není plátce DPH; daň se nepřičítá');
  }),
);

it.effect('treats a refused read after voucher entry as lost access, not an invalid code over the old Cart', () =>
  Effect.gen(function* scenario() {
    showCart(initial(), changed(8), sessionAnswer(401, { code: 'CUSTOMER_SESSION_EXPIRED', status: 401 }));
    yield* eventually(() => expect(row(totalLabel)).toBe('363,00 Kč'));
    yield* enter(code);
    yield* eventually(() => expect(screen.getByText('Tento košík pro vás není dostupný.')).toBeTruthy());
    expect(screen.queryByText(/Kód se nepodařilo přijmout/u)).toBeNull();
    expect(screen.queryByText(totalLabel)).toBeNull();
  }),
);
