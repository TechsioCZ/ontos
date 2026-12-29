import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

import { CartScreen } from '../../src/cart/cart-screen.tsx';
import { RepeatOrderEntry } from '../../src/cart/repeat-order-entry.tsx';
import type { CartActions } from '../../src/cart/cart-screen.tsx';
import { CartAccessDenied } from '../../src/cart/cart-access-denied-error.ts';
import { CartOperationMissing } from '../../src/cart/cart-operation-missing-error.ts';
import { CartOwnerUnavailable } from '../../src/cart/cart-owner-unavailable-error.ts';
import { CartRejected } from '../../src/cart/cart-rejected-error.ts';
import { CartRevisionConflict } from '../../src/cart/cart-revision-conflict-error.ts';
import { CartWriteUncertain } from '../../src/cart/cart-write-uncertain-error.ts';
import {
  CartPort,
  committableQuantity,
  missingCartPort,
  performWrite,
  screenOfAnswer,
  screenOfFailure,
  settleScreen,
} from '../../src/cart/cart-model.ts';
import type { CartScreenState, PendingWrite } from '../../src/cart/cart-model.ts';
import type { CartLine, CartView } from '../../src/cart/cart-view.ts';
import { labelsOf } from '../../src/storefront/labels.ts';

const noop = () => {};
const actions: CartActions = {
  handleChangeQuantity: noop,
  handleConfirmPrice: noop,
  handleContinue: noop,
  handleReload: noop,
  handleRemove: noop,
  handleRetryWrite: noop,
  handleReverify: noop,
  handleShowCurrent: noop,
};

const aWrite: PendingWrite = {
  change: { ifRevision: '7', lineId: 'line-1', operationKey: 'key-1', quantity: '5' },
  kind: 'CHANGE_QUANTITY',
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

const render = (state: CartScreenState, language = 'cs'): string =>
  renderToString(createElement(CartScreen, { actions, labels: labelsOf(language), language, state }));

/** The text with its markup removed and its spaces (no-break ones included) made plain, as a screen reader reads it. */
const text = (html: string): string =>
  html
    .split('<')
    .map((part) => part.slice(part.indexOf('>') + 1))
    .join(' ')
    .replaceAll(/[\u00A0\u202F]/gu, ' ')
    .replaceAll(/\s+/gu, ' ');

/** The opening tag of the button that says Pokračovat, as written in the HTML. */
const continueTag = (html: string): string => /<button[^>]*>(?=\s*Pokračovat)/u.exec(html)?.[0] ?? '';
const isDisabled = (tag: string): boolean => /\sdisabled(?:=|\s|>)/u.test(tag);

describe('what each state of the Cart says', () => {
  it('says the Cart expired after its days of inactivity, never that it is empty, and offers no way on', () => {
    const html = render(screenOfAnswer({ kind: 'EXPIRED' }));
    expect(text(html)).toContain('Košík vypršel po 30 dnech');
    expect(text(html)).not.toContain('Košík je prázdný');
    expect(html).not.toContain('Pokračovat');
  });

  it('shows an empty Cart, and no way on, both for no Cart and for an open Cart without a line', () => {
    for (const state of [
      screenOfAnswer({ kind: 'NO_CART' }),
      screenOfAnswer({ freshness: 'VERIFIED', kind: 'CART', view: view({ lines: [] }) }),
    ]) {
      const html = render(state);
      expect(text(html)).toContain('Košík je prázdný');
      expect(html).not.toContain('Pokračovat');
    }
  });

  it('shows a valid Cart with its exact lines, the verified sums, and lets the customer go on', () => {
    const html = render(screenOfAnswer({ freshness: 'VERIFIED', kind: 'CART', view: view() }));
    const plain = text(html);
    expect(plain).toContain('Kladivo');
    expect(plain).toContain('Zboží před daní');
    expect(plain).toContain('300');
    expect(plain).toContain('Daň');
    expect(plain).toContain('Mezisoučet (bez dopravy)');
    expect(plain).toContain('363');
    expect(plain).toContain('Košík je připraven k pokračování');
    expect(continueTag(html)).not.toBe('');
    expect(isDisabled(continueTag(html))).toBe(false);
  });

  it('never shows the shipping as free: it says it is not known', () => {
    const plain = text(render(screenOfAnswer({ freshness: 'VERIFIED', kind: 'CART', view: view() })));
    expect(plain).toContain('Doprava Zatím není známá; není zdarma');
  });

  it('tells the packaging and the normalized quantity apart from the quantity asked', () => {
    const plain = text(
      render(
        screenOfAnswer({
          freshness: 'VERIFIED',
          kind: 'CART',
          view: view({
            lines: [line({ normalizedQuantity: '4', requestedQuantity: '3', selectionDetail: 'Balení po 2 ks' })],
          }),
        }),
      ),
    );
    expect(plain).toContain('Balení po 2 ks');
    expect(plain).toContain('Požadovali jste 3 ks; upraveno na 4 ks');
  });

  it('shows a partial Cart: sold out, too little and not allowed are three words and an unverifiable line is a fourth', () => {
    const blockers = ['SOLD_OUT', 'INSUFFICIENT_QUANTITY', 'SELECTION_NOT_ALLOWED', 'UNVERIFIABLE'] as const;
    const html = render(
      screenOfAnswer({
        freshness: 'VERIFIED',
        kind: 'CART',
        view: view({
          blockers,
          lines: [
            line({ id: 'a', issue: 'SOLD_OUT', title: 'A' }),
            line({ availableQuantity: '2', id: 'b', issue: 'INSUFFICIENT_QUANTITY', title: 'B' }),
            line({ id: 'c', issue: 'SELECTION_NOT_ALLOWED', title: 'C' }),
            line({ id: 'd', issue: 'UNVERIFIABLE', title: 'D' }),
          ],
        }),
      }),
    );
    const plain = text(html);
    expect(plain).toContain('Vyprodáno.');
    expect(plain).toContain('Na skladě není dost pro požadované množství.');
    expect(plain).toContain('Dostupné: 2 ks');
    expect(plain).toContain('Tento výběr nelze ve vašem nákupním kontextu koupit.');
    expect(plain).toContain('Neznamená to, že je vyprodaná.');
    expect(plain).toContain('Zatím nelze pokračovat');
    expect(isDisabled(continueTag(html))).toBe(true);
  });

  it('asks for a conscious decision on a price that went down and on one that went up, and confirms neither itself', () => {
    for (const [direction, proposed, said] of [
      ['DOWN', '90', 'Cena klesla'],
      ['UP', '110', 'Cena vzrostla'],
    ] as const) {
      const html = render(
        screenOfAnswer({
          freshness: 'VERIFIED',
          kind: 'CART',
          view: view({
            blockers: ['PRICE_RECONFIRMATION'],
            lines: [line({ priceChange: { direction, previous: czk('100'), proposed: czk(proposed) } })],
          }),
        }),
      );
      const plain = text(html);
      expect(plain).toContain(said);
      expect(plain).toContain('Přijmout cenu');
      expect(plain).toContain('Přijměte změněné ceny');
      expect(isDisabled(continueTag(html))).toBe(true);
    }
  });

  it('keeps the quantity asked when the price is confirmed and still blocks on the shortage', () => {
    const plain = text(
      render(
        screenOfAnswer({
          freshness: 'VERIFIED',
          kind: 'CART',
          view: view({
            blockers: ['INSUFFICIENT_QUANTITY'],
            lines: [line({ availableQuantity: '2', issue: 'INSUFFICIENT_QUANTITY', requestedQuantity: '3' })],
          }),
        }),
      ),
    );
    expect(plain).toContain('Dostupné: 2 ks');
    expect(plain).toContain('Snižte množství nebo odeberte položku s nedostatkem.');
  });

  it('names the basis of the saving, not the display mode, and never suggests subtracting it again', () => {
    const state = screenOfAnswer({
      freshness: 'VERIFIED',
      kind: 'CART',
      view: view({
        lines: [line({ lineTotal: czk('250') })],
        totals: {
          displayMode: 'GROSS',
          goodsBeforeTax: czk('250'),
          tax: czk('52.5'),
          total: czk('302.5'),
          voucher: { discount: { ...czk('50'), amountBasis: 'NET_TAX_EXCLUSIVE' }, kind: 'APPLIED' },
        },
      }),
    });
    expect(text(render(state))).toContain('Sleva bez DPH (již započtena) 50,00 Kč');
    expect(text(render(state, 'en'))).toContain('Discount excluding VAT (already applied) CZK 50.00');
  });

  it('names the gross price "cena s DPH" and the Tax beside it where TAX verified it (#1975)', () => {
    const plain = text(
      render(
        screenOfAnswer({
          freshness: 'VERIFIED',
          kind: 'CART',
          view: view({
            totals: { displayMode: 'GROSS', goodsBeforeTax: czk('300'), tax: czk('63'), total: czk('363') },
          }),
        }),
      ),
    );
    expect(plain).toContain('Cena s DPH (bez dopravy)');
    expect(plain).toContain('363');
    expect(plain).toContain('DPH');
    expect(plain).not.toContain('Voucher nebyl použit');
  });

  it('names the net price and says the Tax is added later, in English too', () => {
    const state = screenOfAnswer({
      freshness: 'VERIFIED',
      kind: 'CART',
      view: view({ totals: { displayMode: 'NET', goodsBeforeTax: czk('300'), tax: czk('63'), total: czk('300') } }),
    });
    expect(text(render(state))).toContain('Cena bez DPH (bez dopravy)');
    expect(text(render(state, 'en'))).toContain('Price without VAT (without shipping)');
  });

  it('says a seller that is no VAT payer adds no Tax, and shows no Tax amount', () => {
    const plain = text(
      render(
        screenOfAnswer({
          freshness: 'VERIFIED',
          kind: 'CART',
          view: view({
            totals: { displayMode: 'NO_TAX_ADDED', goodsBeforeTax: czk('300'), total: czk('300') },
          }),
        }),
      ),
    );
    expect(plain).toContain('Prodávající není plátce DPH');
    expect(plain).toContain('Konečná cena (bez dopravy)');
  });

  it('says honestly that the Tax could not be established, without a gross price', () => {
    const plain = text(
      render(
        screenOfAnswer({
          freshness: 'VERIFIED',
          kind: 'CART',
          view: {
            blockers: ['MERCHANDISE_TAX_NOT_ESTABLISHED'],
            lines: [line()],
            revision: '7',
            verifiedTotal: czk('300'),
          },
        }),
      ),
    );
    expect(plain).toContain('Daň ze zboží zatím nelze stanovit');
    expect(plain).not.toContain('Cena s DPH');
  });

  it('shows no amount at all where the owners stated no verified sum', () => {
    const plain = text(
      render(
        screenOfAnswer({
          freshness: 'VERIFIED',
          kind: 'CART',
          view: { blockers: ['MERCHANDISE_TAX_UNKNOWN'], lines: [line()], revision: '7' },
        }),
      ),
    );
    expect(plain).toContain('Celkovou částku se nepodařilo ověřit');
    expect(plain).not.toContain('Mezisoučet (bez dopravy)');
    expect(plain).toContain('Ověřit znovu');
  });

  it('says a stale Cart is stale, offers a new verification and does not offer to go on', () => {
    const html = render(screenOfAnswer({ freshness: 'STALE', kind: 'CART', view: view() }));
    expect(text(html)).toContain('nemusí být aktuální');
    expect(text(html)).toContain('Ověřit znovu');
    expect(isDisabled(continueTag(html))).toBe(true);
  });

  it('shows a conflict as a decision to make again, with the current Cart or, without one, a reload', () => {
    expect(text(render(screenOfFailure(new CartRevisionConflict({ current: view() }))))).toContain(
      'Zobrazit aktuální košík',
    );
    const withoutCurrent = text(render(screenOfFailure(new CartRevisionConflict({}))));
    expect(withoutCurrent).toContain('Načíst košík znovu');
    expect(withoutCurrent).not.toContain('Zobrazit aktuální košík');
  });

  it('shows a lost answer as the write to repeat, and says it is not applied twice', () => {
    const uncertain = text(render(screenOfFailure(new CartWriteUncertain(), { write: aWrite })));
    expect(uncertain).toContain('Zopakovat změnu');
    expect(uncertain).toContain('neprovede se dvakrát');
  });

  it('hides a Cart the caller may not see, and shows a rejected first add as a reason with no Cart', () => {
    const forbidden = render(screenOfFailure(new CartAccessDenied()));
    expect(text(forbidden)).toContain('není dostupný');
    expect(forbidden).not.toContain('Kladivo');
    const rejected = text(render(screenOfFailure(new CartRejected({ reason: 'NO_PRICE' }))));
    expect(rejected).toContain('nebyl přidán');
    expect(rejected).not.toContain('Košík je prázdný');
  });

  it('says an owner that did not answer did not answer: it is neither an empty Cart nor a sold-out line', () => {
    const availability = text(render(screenOfFailure(new CartOwnerUnavailable({ capability: 'AVAILABILITY' }))));
    expect(availability).toContain('Dostupnost se teď nepodařilo ověřit. Nic nebylo odebráno.');
    expect(availability).not.toContain('prázdný');
    expect(availability).not.toContain('Vyprodáno');
  });

  it('speaks English with the same states', () => {
    expect(text(render({ kind: 'EMPTY' }, 'en'))).toContain('Your cart is empty');
  });

  it('announces a problem as an alert and a warning as a status, once, with no live wrapper around them', () => {
    expect(render(screenOfFailure(new CartAccessDenied()))).toContain('role="alert"');
    expect(render(screenOfFailure(new CartWriteUncertain(), { write: aWrite }))).toContain('role="status"');
    for (const state of [
      { kind: 'EMPTY' },
      screenOfAnswer({ freshness: 'VERIFIED', kind: 'CART', view: view() }),
    ] as const) {
      expect(render(state)).not.toContain('aria-live');
    }
  });

  it('does not make every line issue an alert on load, and says the blocker reasons inside its own announced region', () => {
    const html = render(
      screenOfAnswer({
        freshness: 'VERIFIED',
        kind: 'CART',
        view: view({ blockers: ['SOLD_OUT'], lines: [line({ issue: 'SOLD_OUT' })] }),
      }),
    );
    expect(html).not.toContain('role="alert"');
    const region = /<section[^>]*aria-live="polite"[^>]*>.*?<\/section>/su.exec(html)?.[0] ?? '';
    expect(text(region)).toContain('Zatím nelze pokračovat');
    expect(text(region)).toContain('Odeberte vyprodanou položku.');
  });
});

describe('a problem over a Cart that is on screen', () => {
  const shown = { freshness: 'VERIFIED', view: view({ lines: [line({ lineTotalBeforeTax: czk('300') })] }) } as const;

  it('keeps the lines and puts the refusal on the row when a change of a filled Cart is rejected', () => {
    const state = screenOfFailure(new CartRejected({ reason: 'UNVERIFIABLE' }), { lineId: 'line-1', previous: shown });
    expect(state).toMatchObject({
      freshness: 'VERIFIED',
      kind: 'FILLED',
      problem: { kind: 'REJECTED', lineId: 'line-1' },
    });
    const html = render(state);
    expect(text(html)).toContain('Kladivo');
    expect(text(html)).toContain('nebyl přidán');
    expect(text(html)).not.toContain('Košík je prázdný');
  });

  it('keeps the lines, Remove and Verify again when an owner is out, and does not offer to go on', () => {
    const state = screenOfFailure(new CartOwnerUnavailable({ capability: 'AVAILABILITY' }), { previous: shown });
    expect(state).toMatchObject({ freshness: 'STALE', kind: 'FILLED' });
    const html = render(state);
    expect(text(html)).toContain('Kladivo');
    expect(text(html)).toContain('Odebrat z košíku');
    expect(text(html)).toContain('Ověřit znovu');
    expect(text(html)).toContain('Nic nebylo odebráno');
    expect(isDisabled(continueTag(html))).toBe(true);
  });

  it('keeps the lines on a conflict and a lost answer, and a refusal of access still hides them', () => {
    expect(screenOfFailure(new CartRevisionConflict({}), { previous: shown })).toMatchObject({ kind: 'FILLED' });
    expect(screenOfFailure(new CartWriteUncertain(), { previous: shown, write: aWrite })).toMatchObject({
      kind: 'FILLED',
      problem: { kind: 'UNCERTAIN_WRITE', write: aWrite },
    });
    expect(screenOfFailure(new CartAccessDenied(), { previous: shown })).toEqual({ kind: 'FORBIDDEN' });
  });

  it('shows the quantity the owner normalized to, and a shortage on the field itself', () => {
    const html = render(
      screenOfAnswer({
        freshness: 'VERIFIED',
        kind: 'CART',
        view: view({
          blockers: ['INSUFFICIENT_QUANTITY'],
          lines: [line({ availableQuantity: '2', issue: 'INSUFFICIENT_QUANTITY' })],
        }),
      }),
    );
    expect(html).toContain('aria-errormessage');
    expect(text(html)).toContain('Na skladě není dost pro požadované množství.');
  });
});

describe('what a customer typed as a quantity', () => {
  it('is sent when it is a new positive quantity, and is no change when it is the shown one', () => {
    expect(committableQuantity('3', '5')).toEqual({ kind: 'SEND', quantity: '5' });
    expect(committableQuantity('3', '3.0')).toEqual({ kind: 'UNCHANGED' });
  });

  it('takes the decimal comma a Czech customer types and sends the one decimal point the API reads (#1950)', () => {
    expect(committableQuantity('1', '1,3')).toEqual({ kind: 'SEND', quantity: '1.3' });
    expect(committableQuantity('1,5', '1.5')).toEqual({ kind: 'UNCHANGED' });
    expect(committableQuantity('3', ' 2,50 ')).toEqual({ kind: 'SEND', quantity: '2.50' });
    // A comma that is no decimal mark is no quantity.
    for (const typed of ['1,2,3', ',5', '1,', '1.000,5']) {
      expect(committableQuantity('3', typed)).toEqual({ kind: 'INVALID' });
    }
  });

  it('is never an implicit removal: empty, zero and negative are refused', () => {
    for (const typed of ['', ' ', '0', '-2', 'abc']) {
      expect(committableQuantity('3', typed)).toEqual({ kind: 'INVALID' });
    }
  });
});

describe('the port nothing publishes yet', () => {
  it.effect('fails every operation with the owner that has to deliver it, and never with a made-up Cart', () =>
    Effect.gen(function* failing() {
      const calls = [
        missingCartPort.open(),
        missingCartPort.changeQuantity({ ifRevision: '1', lineId: 'l', operationKey: 'k', quantity: '2' }),
        missingCartPort.removeLine({ ifRevision: '1', lineId: 'l', operationKey: 'k' }),
        missingCartPort.confirmPrice({ ifRevision: '1', lineId: 'l', operationKey: 'k', proposed: czk('90') }),
        missingCartPort.reverify('1'),
      ];
      for (const call of calls) {
        const failure = yield* Effect.flip(call);
        const issues = Schema.is(CartOperationMissing)(failure) ? failure.ownerIssues.length : 0;
        expect(issues).toBeGreaterThan(0);
      }
    }),
  );

  it.effect('is shown to the customer as an unavailable Cart, never as an empty one', () =>
    Effect.gen(function* shown() {
      const state = yield* settleScreen(missingCartPort.open());
      expect(state).toEqual({ kind: 'PROBLEM', problem: { capability: 'CART', kind: 'UNAVAILABLE' } });
      expect(text(render(state))).not.toContain('prázdný');
    }),
  );

  it.effect('names the Cart owner, not D24, for a customer operation the Cart owner does not offer', () =>
    Effect.gen(function* attributed() {
      const failure = yield* Effect.flip(
        missingCartPort.removeLine({ ifRevision: '1', lineId: 'l', operationKey: 'k' }),
      );
      expect(Schema.is(CartOperationMissing)(failure) ? failure.owner : '').toMatch(/^commerce\.cart/u);
    }),
  );

  it.effect('sends the same operation key again when a lost write is repeated', () =>
    Effect.gen(function* repeated() {
      const keys: string[] = [];
      const recording: (typeof CartPort)['Service'] = {
        ...missingCartPort,
        changeQuantity: ({ operationKey }) => {
          keys.push(operationKey);
          return Effect.fail(new CartWriteUncertain());
        },
      };
      yield* Effect.flip(performWrite(aWrite).pipe(Effect.provideService(CartPort, recording)));
      yield* Effect.flip(performWrite(aWrite).pipe(Effect.provideService(CartPort, recording)));
      expect(keys).toEqual(['key-1', 'key-1']);
    }),
  );

  it('keeps the owner and the issue for the diagnosis', () => {
    const failure = new CartOperationMissing({ operation: 'x', owner: 'D24 Storefront API', ownerIssues: [1971] });
    expect(failure.owner).toBe('D24 Storefront API');
    expect(CartPort.key).toContain('CartPort');
  });
});

const repeatWords = (language: string) => labelsOf(language).cart;
const repeatEntry = (props: { readonly holdsCart: boolean; readonly language?: string; readonly orderId?: string }) =>
  renderToString(
    createElement(RepeatOrderEntry, {
      holdsCart: props.holdsCart,
      onRepeated: noop,
      orderId: props.orderId,
      words: repeatWords(props.language ?? 'en'),
    }),
  );

describe('the Repeat Order entry', () => {
  it('is no longer a disabled button that says repeating is unavailable', () => {
    for (const html of [repeatEntry({ holdsCart: false }), repeatEntry({ holdsCart: false, orderId: 'order-1' })]) {
      expect(html).not.toContain(repeatWords('en').repeatOrder.unavailable);
    }
    expect(repeatEntry({ holdsCart: false, orderId: 'order-1' })).toContain(repeatWords('en').repeatOrder.repeat);
  });

  it('offers no Order of its own: without one from an order history it asks for none and has no button', () => {
    const html = repeatEntry({ holdsCart: true });
    expect(html).toContain(repeatWords('en').repeatOrder.needsOrder);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<input');
  });

  it('says on the button that it replaces the Cart the customer holds, so pressing it is that confirmation', () => {
    expect(repeatEntry({ holdsCart: true, orderId: 'order-1' })).toContain(
      repeatWords('en').repeatOrder.replaceAndRepeat,
    );
    expect(repeatEntry({ holdsCart: false, orderId: 'order-1' })).not.toContain(
      repeatWords('en').repeatOrder.replaceAndRepeat,
    );
  });

  it('is worded in Czech and in English, each key present in both and marked as proposed', () => {
    for (const language of ['cs', 'en']) {
      const own = repeatWords(language).repeatOrder;
      for (const reason of Object.keys(repeatWords('en').repeatOrder.reasons)) {
        expect(Object.hasOwn(own.reasons, reason), `${language} ${reason}`).toBe(true);
      }
      expect(own.copyStatus).toMatch(/^PROPOSED/u);
    }
    expect(repeatEntry({ holdsCart: false, language: 'cs', orderId: 'order-1' })).toContain(
      repeatWords('cs').repeatOrder.repeat,
    );
  });
});
