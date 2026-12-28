// @rstest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'effect-rstest';
import { createElement } from 'react';

import { CartAccessDenied } from '../../src/cart/cart-access-denied-error.ts';
import { CartPort, missingCartPort } from '../../src/cart/cart-model.ts';
import type { CartAnswer } from '../../src/cart/cart-model.ts';
import { CartOwnerUnavailable } from '../../src/cart/cart-owner-unavailable-error.ts';
import { CartPage } from '../../src/cart/cart-page.tsx';
import { CartRejected } from '../../src/cart/cart-rejected-error.ts';
import { CartRevisionConflict } from '../../src/cart/cart-revision-conflict-error.ts';
import { CartRuntimeContext } from '../../src/cart/cart-runtime.ts';
import type { CartRuntime } from '../../src/cart/cart-runtime.ts';
import { CartSelectionRequired } from '../../src/cart/cart-selection-required-error.ts';
import type { CartLine, CartView } from '../../src/cart/cart-view.ts';
import { CartWriteUncertain } from '../../src/cart/cart-write-uncertain-error.ts';
import { portLayerOver } from '../support/cart-port-world.ts';
import { czk, scriptedPort } from '../support/cart-screen-world.ts';
import type { PortScript } from '../support/cart-screen-world.ts';
import { sessionAnswer, sessionWorld, TOKEN } from '../support/session-world.ts';

const line = (extra: Partial<CartLine> = {}): CartLine => ({
  id: 'line-1',
  lineTotal: czk('300'),
  requestedQuantity: '3',
  title: 'Kladivo',
  unitLabel: 'ks',
  ...extra,
});
const cart = (extra: Partial<CartView> = {}): CartAnswer => ({
  freshness: 'VERIFIED',
  kind: 'CART',
  view: { blockers: [], lines: [line()], revision: '7', verifiedTotal: czk('300'), ...extra },
});

const REMOVE = /Odebrat z košíku/u;
const CONTINUE = 'Pokračovat';
const REMOVED_ROWS = (calls: readonly unknown[][]) => calls.filter(([name]) => name === 'remove');
const OPENS = (calls: readonly unknown[][]) => calls.filter(([name]) => name === 'open');

const cartPage = (runtime: CartRuntime) =>
  createElement(CartRuntimeContext.Provider, { value: runtime }, createElement(CartPage, { language: 'cs' }));
const show = (runtime: CartRuntime) => render(cartPage(runtime));
const button = (name: RegExp | string) => screen.getByRole('button', { name });
const quantity = () => screen.getByRole<HTMLInputElement>('spinbutton');
const press = (name: RegExp | string) => Effect.promise(async () => await userEvent.click(button(name)));
const settled = Effect.promise(
  async () => await waitFor(() => expect(screen.queryByText('Načítáme váš košík')).toBeNull()),
);
const eventually = (check: () => void) => Effect.promise(async () => await waitFor(check));

/** A page over a port that answers as the script says; what it was asked is what the page really asked. */
const pageOver = (script: PortScript) => {
  const world = scriptedPort(script);
  return { ...world, rendered: show(world.runtime) };
};

const priced = (proposed: string, direction: 'DOWN' | 'UP') =>
  cart({
    blockers: ['PRICE_RECONFIRMATION'],
    lines: [line({ priceChange: { direction, previous: czk('100'), proposed: czk(proposed) } })],
  });

afterEach(() => {
  cleanup();
  globalThis.history.pushState({}, '', '/');
});

describe('the Cart page over a port', () => {
  it.effect('shows an empty Cart as empty, with no way on and no line', () =>
    Effect.gen(function* scenario() {
      pageOver({ open: () => ({ kind: 'NO_CART' }) });
      yield* settled;
      expect(screen.getByText('Košík je prázdný. Přidejte produkt.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: CONTINUE })).toBeNull();
    }),
  );

  it.effect(
    'says the Cart cannot be loaded or changed while the owner behind the API does not answer, and fakes no line',
    () =>
      Effect.gen(function* scenario() {
        pageOver({ open: () => new CartOwnerUnavailable({ capability: 'CART' }) });
        yield* settled;
        expect(screen.getByText('Košík teď nelze načíst ani změnit. Nic se nezměnilo.')).toBeTruthy();
        expect(screen.queryByText('Košík je prázdný. Přidejte produkt.')).toBeNull();
        expect(screen.queryByRole('spinbutton')).toBeNull();
      }),
  );

  it.effect('hides the Cart of a person who may not see it', () =>
    Effect.gen(function* scenario() {
      pageOver({ open: () => new CartAccessDenied() });
      yield* settled;
      expect(screen.getByText('Tento košík pro vás není dostupný.')).toBeTruthy();
    }),
  );

  it.effect(
    'keeps the lines and says on the row why a change was refused; the revision and key of the decision were sent',
    () =>
      Effect.gen(function* scenario() {
        const { calls } = pageOver({ open: () => cart(), write: () => new CartRejected({ reason: 'NOT_ACCEPTED' }) });
        yield* settled;
        yield* press(REMOVE);
        yield* eventually(() => expect(screen.getAllByText(/nepřijal/u).length).toBeGreaterThan(0));
        expect(screen.getByText('Kladivo')).toBeTruthy();
        const [removal] = REMOVED_ROWS(calls);
        expect(removal?.slice(0, 3)).toEqual(['remove', 'line-1', '7']);
        expect(String(removal?.[3])).toMatch(/^[\da-f]{32}$/u);
      }),
  );

  it.effect('repeats a change whose answer was lost with the very same key, and marks the Cart stale meanwhile', () =>
    Effect.gen(function* scenario() {
      const { calls } = pageOver({
        open: () => cart(),
        write: (call) => (call === 1 ? new CartWriteUncertain() : cart()),
      });
      yield* settled;
      yield* press(REMOVE);
      yield* eventually(() => expect(button('Zopakovat změnu')).toBeTruthy());
      expect(button(CONTINUE).hasAttribute('disabled')).toBe(true);
      yield* press('Zopakovat změnu');
      yield* eventually(() => expect(screen.queryByText('Zopakovat změnu')).toBeNull());
      const removals = REMOVED_ROWS(calls);
      expect(removals).toHaveLength(2);
      expect(removals[0]?.[3]).toBe(removals[1]?.[3]);
    }),
  );

  it.effect(
    'after a stale revision reads the current Cart itself, says it changed and keeps what the customer meant to do (E29 #1906)',
    () =>
      Effect.gen(function* scenario() {
        const { calls } = pageOver({
          open: (call) => (call === 1 ? cart() : cart({ lines: [line({ requestedQuantity: '5' })], revision: '8' })),
          write: () => new CartRevisionConflict({}),
        });
        yield* settled;
        yield* press(REMOVE);
        yield* eventually(() => expect(screen.getByText(/byl znovu načten/u)).toBeTruthy());
        // One read of its own, no click: the Cart on screen is the current one, never the old amounts as current.
        expect(OPENS(calls)).toHaveLength(2);
        expect(REMOVED_ROWS(calls)).toHaveLength(1);
        expect(screen.getByText(/Chtěli jste odebrat: Kladivo/u)).toBeTruthy();
        expect(screen.queryByText('Načíst košík znovu')).toBeNull();
        expect(screen.getByText(/byl znovu načten/u).closest('[role="status"]')).not.toBeNull();
      }),
  );

  it.effect('keeps the stale Cart and the plain conflict when the current one cannot be read either', () =>
    Effect.gen(function* scenario() {
      pageOver({
        open: (call) => (call === 1 ? cart() : new CartOwnerUnavailable({ capability: 'CART' })),
        write: () => new CartRevisionConflict({}),
      });
      yield* settled;
      yield* press(REMOVE);
      yield* eventually(() => expect(screen.getByText(/Košík se mezitím změnil jinde\. /u)).toBeTruthy());
      expect(screen.queryByText(/byl znovu načten/u)).toBeNull();
      expect(button(CONTINUE).hasAttribute('disabled')).toBe(true);
    }),
  );

  it.effect(
    'says the Cart on screen is stale, with Remove and Verify again kept, when the read after a change failed',
    () =>
      Effect.gen(function* scenario() {
        pageOver({ open: () => cart(), write: () => new CartOwnerUnavailable({ capability: 'CART' }) });
        yield* settled;
        yield* press(REMOVE);
        yield* eventually(() => expect(button('Ověřit znovu')).toBeTruthy());
        expect(button(REMOVE)).toBeTruthy();
        expect(button(CONTINUE).hasAttribute('disabled')).toBe(true);
      }),
  );

  it.effect(
    'confirms the price shown, in either direction, only when the customer clicks, at the revision it was shown at',
    () =>
      Effect.gen(function* scenario() {
        for (const [proposed, direction] of [
          ['90', 'DOWN'],
          ['110', 'UP'],
        ] as const) {
          const { calls, rendered } = pageOver({ open: () => priced(proposed, direction) });
          yield* settled;
          expect(calls.filter(([name]) => name === 'confirm')).toHaveLength(0);
          yield* press(/Přijmout cenu/u);
          expect(calls.find(([name]) => name === 'confirm')?.slice(0, 3)).toEqual(['confirm', proposed, '7']);
          rendered.unmount();
        }
      }),
  );

  it.effect(
    'asks the person who holds several subjects to choose one, and reads the Cart again only after they chose',
    () =>
      Effect.gen(function* scenario() {
        const { calls } = pageOver({ open: (call) => (call === 1 ? new CartSelectionRequired() : cart()) });
        yield* settled;
        expect(screen.getByText(/Máte více nákupních subjektů/u)).toBeTruthy();
        expect(OPENS(calls)).toHaveLength(1);
        yield* eventually(() => expect(button(/Nakupovat jako: Soukromý profil profile-b/u)).toBeTruthy());
        yield* press(/Nakupovat jako/u);
        yield* eventually(() => expect(screen.getByText('Kladivo')).toBeTruthy());
        expect(OPENS(calls)).toHaveLength(2);
      }),
  );

  it.effect(
    'takes a typed voucher code for the whole Cart once, forgets it, and takes a held voucher or payment term away',
    () =>
      Effect.gen(function* scenario() {
        const { calls } = pageOver({ open: () => cart(), write: () => cart() });
        yield* settled;
        // Nothing to send until something is typed.
        expect(button('Použít voucher').hasAttribute('disabled')).toBe(true);
        yield* Effect.promise(async () => await userEvent.type(screen.getByLabelText('Kód voucheru'), '  JARO-2027 '));
        yield* press('Použít voucher');
        yield* eventually(() => expect(calls.filter(([name]) => name === 'code')).toHaveLength(1));
        // The code is trimmed, sent for the Cart with the revision the customer saw, and gone from the field.
        expect(calls.filter(([name]) => name === 'choice' || name === 'code')).toEqual([
          ['choice', 'ENTER_VOUCHER_CODE', '7'],
          ['code', 'CART', 'JARO-2027'],
        ]);
        expect(screen.getByLabelText<HTMLInputElement>('Kód voucheru').value).toBe('');
        expect(button('Použít voucher').hasAttribute('disabled')).toBe(true);
        calls.length = 0;
        yield* press('Odebrat voucher z košíku');
        yield* press('Zrušit platební podmínku');
        expect(calls.filter(([name]) => name === 'choice')).toEqual([
          ['choice', 'CLEAR_CART_VOUCHER', '7'],
          ['choice', 'CLEAR_PAYMENT_TERM', '7'],
        ]);
      }),
  );

  it.effect('says a refused voucher code alike whatever the reason, keeps the Cart, and shows the code nowhere', () =>
    Effect.gen(function* scenario() {
      const { calls } = pageOver({
        open: () => cart(),
        write: () => new CartRejected({ reason: 'VOUCHER_NOT_ACCEPTED' }),
      });
      yield* settled;
      yield* Effect.promise(async () => await userEvent.type(screen.getByLabelText('Kód voucheru'), 'NEZNAMY'));
      yield* press('Použít voucher');
      yield* eventually(() => expect(screen.getByText(/Kód se nepodařilo přijmout/u)).toBeTruthy());
      expect(screen.getByText('Kladivo')).toBeTruthy();
      expect(calls.filter(([name]) => name === 'choice')).toHaveLength(1);
      expect(document.body.textContent).not.toContain('NEZNAMY');
    }),
  );

  it.effect('names a line the storefront never named as an unnamed item, never with a name of its own', () =>
    Effect.gen(function* scenario() {
      pageOver({ open: () => cart({ lines: [line({ title: '' })] }) });
      yield* settled;
      expect(screen.getAllByText('Položka košíku').length).toBeGreaterThan(0);
    }),
  );

  it.effect('offers the repeat only for the Order an order history opened the page for, never a typed one', () =>
    Effect.gen(function* scenario() {
      pageOver({ open: () => cart() });
      yield* settled;
      expect(screen.queryByText('Opakování objednávky zatím není v tomto obchodě dostupné.')).toBeNull();
      expect(
        screen.getByText('Objednávku, kterou chcete opakovat, otevřete z historie svých objednávek.'),
      ).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Opakovat|Nahradit/u })).toBeNull();
      // The only field is the voucher's: no Order can be typed.
      expect(screen.getAllByRole('searchbox').map((field) => field.getAttribute('name'))).toEqual(['voucher-code']);
    }),
  );

  it.effect(
    'sends the repeat once with its key as the confirmation to replace the held Cart, tells every line, and reads the Cart again',
    () =>
      Effect.gen(function* scenario() {
        globalThis.history.pushState({}, '', '/cart?repeat=order-1');
        const { calls } = pageOver({
          open: () => cart(),
          repeat: Effect.succeed({
            kind: 'CART',
            lines: [
              { outcome: 'ADDED', sourceLineId: 'l1' },
              { outcome: 'CHANGED', requested: '1.5', resulting: '2', sourceLineId: 'l2' },
              { outcome: 'SKIPPED', reason: 'NOT_PURCHASABLE', sourceLineId: 'l3' },
            ],
            replayed: false,
          }),
        });
        yield* settled;
        yield* press('Nahradit můj košík tímto opakováním');
        yield* eventually(() => expect(screen.getByText('Z vaší objednávky vznikl nový košík.')).toBeTruthy());
        expect(screen.getByText('Přidáno s jiným množstvím: 1.5 se změnilo na 2.')).toBeTruthy();
        expect(screen.getByText('Nepřidáno: nelze jej nyní koupit')).toBeTruthy();
        const repeats = calls.filter(([name]) => name === 'repeat');
        expect(repeats).toHaveLength(1);
        expect(repeats[0]?.slice(1, 3)).toEqual(['order-1', true]);
        expect(String(repeats[0]?.[3])).toMatch(/^[\da-f]{32}$/u);
        yield* eventually(() => expect(OPENS(calls)).toHaveLength(2));
      }),
  );

  it.effect(
    'asks for no replacement when no Cart is held, and says nothing repeated, apart from a rule that could not be read',
    () =>
      Effect.gen(function* scenario() {
        globalThis.history.pushState({}, '', '/cart?repeat=order-1');
        const { calls } = pageOver({
          open: () => ({ kind: 'NO_CART' }),
          repeat: Effect.succeed({
            kind: 'NOTHING_REPEATED',
            lines: [{ outcome: 'SKIPPED', reason: 'CURRENT_RULE_UNAVAILABLE', sourceLineId: 'l1' }],
            unreadable: true,
          }),
        });
        yield* settled;
        yield* press('Opakovat objednávku');
        yield* eventually(() =>
          expect(
            screen.getByText(
              'Dnešní pravidla pro tuto objednávku se nepodařilo ověřit. Košík nevznikl a váš košík zůstal beze změny; zkuste to později.',
            ),
          ).toBeTruthy(),
        );
        expect(calls.find(([name]) => name === 'repeat')?.slice(1, 3)).toEqual(['order-1', false]);
        expect(OPENS(calls)).toHaveLength(1);
      }),
  );

  it.effect('says an Order that is not the customer’s, a stale Cart and a lost answer each in their own words', () =>
    Effect.gen(function* scenario() {
      globalThis.history.pushState({}, '', '/cart?repeat=order-9');
      for (const [failure, words] of [
        [new CartRejected({ reason: 'NOT_ACCEPTED' }), 'Tuto objednávku nelze opakovat.'],
        [new CartRevisionConflict({}), 'Váš košík se změnil. Načtěte jej znovu a objednávku zopakujte.'],
        [
          new CartWriteUncertain(),
          'Nepodařilo se potvrdit, zda se objednávka zopakovala. Zopakujte ji; neprovede se dvakrát.',
        ],
      ] as const) {
        cleanup();
        pageOver({ open: () => ({ kind: 'NO_CART' }), repeat: Effect.fail(failure) });
        yield* settled;
        yield* press('Opakovat objednávku');
        yield* eventually(() => expect(screen.getByText(words)).toBeTruthy());
      }
    }),
  );

  it.effect('tells whether the Cart may go on from the owners’ own answer, and never from the button', () =>
    Effect.gen(function* scenario() {
      pageOver({ checkout: Effect.succeed({ blockers: ['SOLD_OUT'], entry: 'NOT_ALLOWED' }), open: () => cart() });
      yield* settled;
      yield* press(CONTINUE);
      yield* eventually(() => expect(screen.getByText('Košík zatím nelze předat k dokončení nákupu.')).toBeTruthy());
      expect(screen.getAllByText('Odeberte vyprodanou položku.').length).toBeGreaterThan(0);
    }),
  );

  it.effect('asks the transfer once when the Cart is open and says nothing when there is nothing to move (#1934)', () =>
    Effect.gen(function* scenario() {
      const { calls } = pageOver({ open: () => cart(), transfer: () => ({ outcome: 'NOTHING_TO_TRANSFER' }) });
      yield* settled;
      expect(calls.filter(([name]) => name === 'transfer')).toHaveLength(1);
      expect(screen.queryByText('Váš košík z doby před přihlášením')).toBeNull();
      expect(OPENS(calls)).toHaveLength(1);
    }),
  );

  it.effect(
    'shows no choice and no error when the visitor is not signed in or the owner does not answer the transfer',
    () =>
      Effect.gen(function* scenario() {
        pageOver({ open: () => cart(), transfer: () => new CartAccessDenied() });
        yield* settled;
        expect(screen.queryByText('Váš košík z doby před přihlášením')).toBeNull();
        expect(screen.getByText('Kladivo')).toBeTruthy();
      }),
  );

  it.effect(
    'names both Carts and merges nothing: the customer chooses, and the choice is one request with its own key',
    () =>
      Effect.gen(function* scenario() {
        const { calls } = pageOver({
          open: () => cart(),
          transfer: (call) => (call === 1 ? { outcome: 'CHOICE_REQUIRED' } : { outcome: 'TRANSFERRED' }),
        });
        yield* settled;
        yield* eventually(() => expect(screen.getByText('Váš košík z doby před přihlášením')).toBeTruthy());
        // Nothing was moved by asking, and the Cart on screen is still the customer's own.
        expect(OPENS(calls)).toHaveLength(1);
        expect(button('Ponechat košík na mém účtu')).toBeTruthy();
        yield* press('Použít košík z doby před přihlášením');
        yield* eventually(() =>
          expect(screen.getByText('Košík z doby před přihlášením je nyní váš košík.')).toBeTruthy(),
        );
        const transfers = calls.filter(([name]) => name === 'transfer');
        expect(transfers.map(([, choice]) => choice)).toEqual(['FIRST', 'USE_GUEST']);
        expect(String(transfers[1]?.[2])).toMatch(/^[\da-f]{32}$/u);
        // The Cart the choice left is read as a request of its own, and the choice is no longer offered.
        expect(OPENS(calls)).toHaveLength(2);
        expect(screen.queryByRole('button', { name: 'Ponechat košík na mém účtu' })).toBeNull();
      }),
  );

  it.effect('acknowledges a transfer before the new Cart loads and retries only the read if it fails', () =>
    Effect.gen(function* scenario() {
      const refresh = yield* Deferred.make<CartAnswer, CartOwnerUnavailable>();
      const calls = { open: 0, transfer: 0 };
      const port: (typeof CartPort)['Service'] = {
        ...missingCartPort,
        open: () => {
          calls.open += 1;
          if (calls.open === 2) {
            return Deferred.await(refresh);
          }
          return Effect.succeed(calls.open === 1 ? cart() : cart({ lines: [line({ title: 'Pila' })], revision: '8' }));
        },
        transfer: ({ choice }) => {
          calls.transfer += 1;
          return Effect.succeed({ outcome: choice === undefined ? 'CHOICE_REQUIRED' : 'TRANSFERRED' });
        },
      };
      show(ManagedRuntime.make(Layer.succeed(CartPort, port)));
      yield* eventually(() => expect(button('Použít košík z doby před přihlášením')).toBeTruthy());
      yield* press('Použít košík z doby před přihlášením');
      const notice = 'Košík z doby před přihlášením je nyní váš košík.';
      yield* eventually(() => expect(screen.getByText(notice)).toBeTruthy());
      expect(calls).toEqual({ open: 2, transfer: 2 });
      expect(screen.queryByText('Kladivo')).toBeNull();
      expect(screen.getByRole('region', { busy: true, name: 'Váš košík' })).toBeTruthy();
      yield* Deferred.fail(refresh, new CartOwnerUnavailable({ capability: 'CART' }));
      yield* eventually(() => expect(button('Načíst košík znovu')).toBeTruthy());
      expect(screen.getByText(notice)).toBeTruthy();
      expect(screen.getByText('Aktuální obsah košíku se nepodařilo načíst.')).toBeTruthy();
      expect(screen.queryByText(/Nic se nezměnilo/u)).toBeNull();
      expect(screen.queryByRole('button', { name: CONTINUE })).toBeNull();
      expect(screen.queryByText('Zopakovat změnu')).toBeNull();
      yield* press('Načíst košík znovu');
      yield* eventually(() => expect(screen.getByText('Pila')).toBeTruthy());
      expect(calls).toEqual({ open: 3, transfer: 2 });
    }),
  );

  it.effect('keeps the guest Cart after sign-out even when the account transfer refresh finishes last', () =>
    Effect.gen(function* scenario() {
      const session = sessionWorld();
      session.answer(
        sessionAnswer(200, { signedIn: true }),
        sessionAnswer(200, { outcome: 'SIGNED_OUT', revoked: true }),
      );
      const refresh = Promise.withResolvers<CartAnswer>();
      const calls = { open: 0 };
      const port: (typeof CartPort)['Service'] = {
        ...missingCartPort,
        open: () => {
          calls.open += 1;
          if (calls.open === 2) {
            return Effect.promise(() => refresh.promise);
          }
          return Effect.succeed(calls.open === 1 ? cart() : { kind: 'NO_CART' });
        },
        transfer: ({ choice }) => Effect.succeed({ outcome: choice === undefined ? 'CHOICE_REQUIRED' : 'TRANSFERRED' }),
      };
      render(session.inside(cartPage(ManagedRuntime.make(Layer.succeed(CartPort, port)))));
      yield* eventually(() => expect(button('Použít košík z doby před přihlášením')).toBeTruthy());
      yield* press('Použít košík z doby před přihlášením');
      const notice = 'Košík z doby před přihlášením je nyní váš košík.';
      yield* eventually(() => expect(screen.getByText(notice)).toBeTruthy());
      expect(calls.open).toBe(2);
      yield* press('Odhlásit');
      const empty = 'Košík je prázdný. Přidejte produkt.';
      yield* eventually(() => expect(screen.getByText(empty)).toBeTruthy());
      expect(calls.open).toBe(3);
      yield* Effect.promise(async () => {
        await act(async () => {
          refresh.resolve(cart({ lines: [line({ title: 'Pila' })], revision: '8' }));
          await refresh.promise;
        });
      });
      expect(screen.queryByText('Pila')).toBeNull();
      expect(screen.getByText(empty)).toBeTruthy();
      expect(screen.queryByText(notice)).toBeNull();
    }),
  );

  it.effect('edits the guest quantity after sign-out even if the kept account Cart answers last', () =>
    Effect.gen(function* scenario() {
      const session = sessionWorld();
      session.answer(
        sessionAnswer(200, { signedIn: true }),
        sessionAnswer(200, { outcome: 'SIGNED_OUT', revoked: true }),
      );
      const guestCart = '0198c000-0000-7000-8000-0000000000d2';
      const guestLine = '0198c000-0000-7000-8000-0000000000e2';
      const unitId = '0198c000-0000-7000-8000-0000000000f3';
      const read = (cartId: string, lineId: string, amount: string, revision: number) =>
        sessionAnswer(200, {
          cartId,
          lines: [
            {
              lineId,
              productId: '0198c000-0000-7000-8000-0000000000f1',
              quantity: { amount, unitId },
              variantId: '0198c000-0000-7000-8000-0000000000f2',
            },
          ],
          readiness: { blockers: [], state: 'READY' },
          revision,
          state: 'OPEN_CART',
        });
      const account = read('0198c000-0000-7000-8000-0000000000d1', '0198c000-0000-7000-8000-0000000000e1', '3', 4);
      const refresh = yield* Deferred.make<Response>();
      const network = sessionWorld();
      network.answer(
        account,
        sessionAnswer(200, { outcome: 'CHOICE_REQUIRED' }),
        sessionAnswer(200, { outcome: 'KEPT_TARGET' }),
        Deferred.await(refresh),
        read(guestCart, guestLine, '2', 7),
        sessionAnswer(200, { cartId: guestCart, outcome: 'UPDATED', revision: 8 }),
        read(guestCart, guestLine, '5', 8),
      );
      render(session.inside(cartPage(ManagedRuntime.make(portLayerOver(network.layer, { token: TOKEN })))));
      yield* eventually(() => expect(button('Ponechat košík na mém účtu')).toBeTruthy());
      yield* press('Ponechat košík na mém účtu');
      yield* eventually(() => expect(screen.getByText('Váš košík na účtu zůstal zachován.')).toBeTruthy());
      expect(network.calls()[3]).toBe('GET /_bff/carts/current');
      yield* press('Odhlásit');
      yield* eventually(() => expect(quantity().value).toBe('2'));
      yield* Deferred.succeed(refresh, account);
      yield* Effect.promise(() => userEvent.clear(quantity()));
      yield* Effect.promise(() => userEvent.type(quantity(), '5'));
      yield* Effect.promise(() => userEvent.tab());
      const patch = network.seen().find(({ method }) => method === 'PATCH');
      expect(patch?.path).toBe(`/_bff/carts/current/lines/${guestLine}`);
      expect(patch?.headers['if-match']).toBe('"7"');
      expect(JSON.parse(patch?.body ?? '')).toEqual({ quantity: { amount: '5', unitId } });
      yield* eventually(() => expect(quantity().value).toBe('5'));
    }),
  );

  it.effect('does not claim the requested transfer succeeded when the owner had nothing to move', () =>
    Effect.gen(function* scenario() {
      pageOver({
        open: () => cart(),
        transfer: (call) => ({ outcome: call === 1 ? 'CHOICE_REQUIRED' : 'NOTHING_TO_TRANSFER' }),
      });
      yield* eventually(() => expect(button('Použít košík z doby před přihlášením')).toBeTruthy());
      yield* press('Použít košík z doby před přihlášením');
      yield* eventually(() => expect(screen.getByRole('region', { busy: false, name: 'Váš košík' })).toBeTruthy());
      expect(screen.queryByText('Váš košík z doby před přihlášením')).toBeNull();
      expect(screen.queryByText('Košík z doby před přihlášením je nyní váš košík.')).toBeNull();
      expect(screen.queryByText('Váš košík na účtu zůstal zachován.')).toBeNull();
    }),
  );

  it.effect(
    'keeping the customer Cart is its own choice and is said as kept; a lost answer is repeated with the same key',
    () =>
      Effect.gen(function* scenario() {
        const { calls } = pageOver({
          open: () => cart(),
          transfer: (call) => {
            if (call === 1) {
              return { outcome: 'CHOICE_REQUIRED' };
            }
            return call === 2 ? new CartWriteUncertain() : { outcome: 'KEPT_TARGET' };
          },
        });
        yield* settled;
        yield* eventually(() => expect(button('Ponechat košík na mém účtu')).toBeTruthy());
        yield* press('Ponechat košík na mém účtu');
        yield* eventually(() => expect(button('Zopakovat změnu')).toBeTruthy());
        yield* press('Zopakovat změnu');
        yield* eventually(() => expect(screen.getByText('Váš košík na účtu zůstal zachován.')).toBeTruthy());
        const choices = calls.filter(([name, choice]) => name === 'transfer' && choice === 'KEEP_RETAIL');
        expect(choices).toHaveLength(2);
        expect(choices[0]?.[2]).toBe(choices[1]?.[2]);
      }),
  );
});
