import { fakeNetwork, json } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { Effect, Layer, Option, Result, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { CartAccessDenied } from '../../src/cart/cart-access-denied-error.ts';
import { blockerOf, failureOfProblem } from '../../src/cart/cart-bff-port.ts';
import { memoryLabelStore } from '../../src/cart/cart-line-labels.ts';
import { CartPort } from '../../src/cart/cart-model.ts';
import type { CartAnswer } from '../../src/cart/cart-model.ts';
import { CartOwnerUnavailable } from '../../src/cart/cart-owner-unavailable-error.ts';
import { CartRejected } from '../../src/cart/cart-rejected-error.ts';
import { CartRevisionConflict } from '../../src/cart/cart-revision-conflict-error.ts';
import { CartSelectionRequired } from '../../src/cart/cart-selection-required-error.ts';
import { CartWriteUncertain } from '../../src/cart/cart-write-uncertain-error.ts';
import { portLayerOver } from '../support/cart-port-world.ts';

const LINE = '0198c000-0000-7000-8000-0000000000e1';
const UNIT = '0198c000-0000-7000-8000-0000000000f3';
const PRODUCT = '0198c000-0000-7000-8000-0000000000f1';
const VARIANT = '0198c000-0000-7000-8000-0000000000f2';
const CART = '0198c000-0000-7000-8000-0000000000d1';
const CSRF = 'csrf-token-1';
const CZK = 'CZK';

const readOf = (extra: Readonly<Record<string, Schema.Json>> = {}, revision = 7) =>
  json(
    200,
    {
      amounts: { currencyCode: CZK, lines: [{ amount: '300', lineId: LINE }], termsRef: 'terms-1', total: '300' },
      cartId: CART,
      lines: [{ lineId: LINE, productId: PRODUCT, quantity: { amount: '3', unitId: UNIT }, variantId: VARIANT }],
      readiness: { blockers: [], state: 'READY' },
      revision,
      state: 'OPEN_CART',
      ...extra,
    },
    { etag: `"${String(revision)}"` },
  );
const changed = json(200, { cartId: CART, outcome: 'UPDATED', revision: 8 }, { etag: '"8"' });
const problem = (status: number, code: string, extra: Readonly<Record<string, Schema.Json>> = {}) =>
  json(status, { code, status, ...extra });

const isRead = (seen: SeenRequest) => seen.method === 'GET' && seen.url.pathname === '/_bff/carts/current';
const isMethod = (method: string) => (seen: SeenRequest) => seen.method === method;
const isPath = (suffix: string) => (seen: SeenRequest) => seen.url.pathname.endsWith(suffix);

const reconfirm = (amount: string) =>
  readOf({
    amounts: { currencyCode: CZK, lines: [{ amount, lineId: LINE }], termsRef: 'terms-2', total: amount },
    readiness: {
      blockers: [{ code: 'PRICE_RECONFIRMATION', lineId: LINE, outcome: 'REJECTED', reason: 'terms changed' }],
      state: 'NOT_READY',
    },
  });

/** The view a read left, which a Cart read always is. */
const viewOf = (answer: CartAnswer) => (answer.kind === 'CART' ? answer.view : undefined);

it.effect(
  'opens a Cart as lines the storefront can name, with the amounts the owners verified, never a title of its own',
  () => {
    const labels = memoryLabelStore();
    labels.remember(VARIANT, { title: 'Kladivo', unitLabel: 'ks', variantLabel: '500 g' });
    const network = fakeNetwork([[isRead, readOf()]]);
    return Effect.gen(function* open() {
      const port = yield* CartPort;
      const view = viewOf(yield* port.open());
      expect(view?.revision).toBe('7');
      expect(view?.lines[0]).toMatchObject({
        id: LINE,
        lineTotal: { amount: '300', currencyCode: CZK },
        requestedQuantity: '3',
        title: 'Kladivo',
        unitLabel: 'ks',
        variantLabel: '500 g',
      });
      expect(view?.verifiedTotal).toEqual({ amount: '300', currencyCode: CZK });
      // No tax, voucher or sum before tax is invented: the read states none.
      expect(view?.totals).toBeUndefined();
      expect(network.seen).toHaveLength(1);
    }).pipe(Effect.provide(portLayerOver(network.layer, { labels })));
  },
);

it.effect('says no Cart is no Cart, and leaves a line the storefront never named unnamed', () =>
  Effect.gen(function* nameless() {
    const none = yield* Effect.gen(function* noCart() {
      const port = yield* CartPort;
      return yield* port.open();
    }).pipe(Effect.provide(portLayerOver(fakeNetwork([[isRead, json(200, { state: 'NO_OPEN_CART' })]]).layer)));
    expect(none).toEqual({ kind: 'NO_CART' });
    const view = yield* Effect.gen(function* unnamed() {
      const port = yield* CartPort;
      return viewOf(yield* port.open());
    }).pipe(Effect.provide(portLayerOver(fakeNetwork([[isRead, readOf()]]).layer)));
    expect(view?.lines[0]?.title).toBe('');
  }),
);

it.effect(
  'tells a changed price in the direction it went, once it knows the price shown before, and never claims one before',
  () => {
    const answers = [readOf(), reconfirm('270'), reconfirm('330')];
    const served = { count: 0 };
    const network = fakeNetwork([
      [
        isRead,
        () => {
          const answer = answers[served.count] ?? readOf();
          served.count += 1;
          return answer.clone();
        },
      ],
    ]);
    return Effect.gen(function* direction() {
      const port = yield* CartPort;
      yield* port.open();
      const down = viewOf(yield* port.reverify('7'));
      expect(down?.lines[0]?.priceChange).toEqual({
        direction: 'DOWN',
        previous: { amount: '300', currencyCode: CZK },
        proposed: { amount: '270', currencyCode: CZK },
      });
      expect(down?.blockers).toContain('PRICE_RECONFIRMATION');
      // The price on screen before is the proposed one now: a further change is told from it.
      expect(viewOf(yield* port.reverify('7'))?.lines[0]?.priceChange?.direction).toBe('UP');
    }).pipe(Effect.provide(portLayerOver(network.layer)));
  },
);

it.effect(
  'shows a price reconfirmation the owner states for the whole Cart (no line named) on each priced line, so it can be accepted',
  () => {
    const wholeCart = readOf({
      amounts: { currencyCode: CZK, lines: [{ amount: '360', lineId: LINE }], termsRef: 'terms-3', total: '360' },
      readiness: {
        blockers: [{ code: 'PRICE_RECONFIRMATION', outcome: 'REJECTED', reason: 'PRICE_RECONFIRMATION_REQUIRED' }],
        state: 'NOT_READY',
      },
    });
    const network = fakeNetwork([[isRead, wholeCart]]);
    return Effect.gen(function* wholeCartReconfirmation() {
      const port = yield* CartPort;
      const view = viewOf(yield* port.open());
      expect(view?.blockers).toContain('PRICE_RECONFIRMATION');
      expect(view?.lines[0]?.priceChange).toEqual({
        direction: 'CHANGED',
        proposed: { amount: '360', currencyCode: CZK },
      });
    }).pipe(Effect.provide(portLayerOver(network.layer)));
  },
);

it.effect('claims no direction for a price it never saw before, nor for an amount of another quantity', () =>
  Effect.gen(function* unknownDirection() {
    const first = yield* Effect.gen(function* firstRead() {
      const port = yield* CartPort;
      return viewOf(yield* port.open());
    }).pipe(Effect.provide(portLayerOver(fakeNetwork([[isRead, reconfirm('270')]]).layer)));
    expect(first?.lines[0]?.priceChange).toEqual({
      direction: 'CHANGED',
      proposed: { amount: '270', currencyCode: CZK },
    });
    const otherQuantity = reconfirm('270');
    const answers = [
      readOf(),
      readOf({
        amounts: { currencyCode: CZK, lines: [{ amount: '360', lineId: LINE }], termsRef: 'terms-2', total: '360' },
        lines: [{ lineId: LINE, productId: PRODUCT, quantity: { amount: '4', unitId: UNIT }, variantId: VARIANT }],
        readiness: {
          blockers: [{ code: 'PRICE_RECONFIRMATION', lineId: LINE, outcome: 'REJECTED', reason: 'terms changed' }],
          state: 'NOT_READY',
        },
      }),
    ];
    const served = { count: 0 };
    const network = fakeNetwork([
      [
        isRead,
        () => {
          const answer = answers[served.count] ?? otherQuantity;
          served.count += 1;
          return answer.clone();
        },
      ],
    ]);
    const second = yield* Effect.gen(function* secondRead() {
      const port = yield* CartPort;
      yield* port.open();
      return viewOf(yield* port.reverify('7'));
    }).pipe(Effect.provide(portLayerOver(network.layer)));
    expect(second?.lines[0]?.priceChange?.direction).toBe('CHANGED');
  }),
);

const taxedRead = (statement: Readonly<Record<string, Schema.Json>>) =>
  readOf({
    amounts: {
      currencyCode: CZK,
      lines: [{ amount: '300', lineId: LINE }],
      termsRef: 'terms-1',
      total: '300',
      ...statement,
    },
  });

it.effect('passes the Tax and the display mode TAX verified through, and sums the gross price exactly (#1975)', () =>
  Effect.gen(function* taxed() {
    const totalsOf = (answer: ReturnType<typeof taxedRead>) =>
      Effect.gen(function* read() {
        const network = fakeNetwork([[isRead, answer]]);
        return yield* Effect.gen(function* open() {
          const port = yield* CartPort;
          return viewOf(yield* port.open())?.totals;
        }).pipe(Effect.provide(portLayerOver(network.layer)));
      });
    const amount = { amount: '63.00', currencyCode: CZK, kind: 'TAX_AMOUNT' } as const;
    expect(yield* totalsOf(taxedRead({ displayMode: 'GROSS', tax: amount }))).toEqual({
      displayMode: 'GROSS',
      goodsBeforeTax: { amount: '300', currencyCode: CZK },
      tax: { amount: '63.00', currencyCode: CZK },
      total: { amount: '363.00', currencyCode: CZK },
    });
    // Shown net, the Tax is added to the price later: the total is the price without it.
    expect(yield* totalsOf(taxedRead({ displayMode: 'NET', tax: amount }))).toMatchObject({
      displayMode: 'NET',
      total: { amount: '300', currencyCode: CZK },
    });
    // A seller that is no VAT payer adds no Tax, and no zero Tax is made up for it.
    const notPayer = yield* totalsOf(taxedRead({ displayMode: 'NO_TAX_ADDED', tax: { kind: 'SELLER_NOT_VAT_PAYER' } }));
    expect(notPayer).toEqual({
      displayMode: 'NO_TAX_ADDED',
      goodsBeforeTax: { amount: '300', currencyCode: CZK },
      total: { amount: '300', currencyCode: CZK },
    });
    // A Tax TAX did not verify is absent: no Tax and no gross price are shown or made up.
    expect(yield* totalsOf(readOf())).toBeUndefined();
    // A Tax in another currency than the goods is never added to them.
    expect(
      yield* totalsOf(taxedRead({ displayMode: 'GROSS', tax: { ...amount, currencyCode: 'EUR' } })),
    ).toBeUndefined();
  }),
);

const held = { vouchers: { cartVoucherId: '0198c000-0000-7000-8000-0000000000a1', product: [] } };
const amounts = {
  currencyCode: CZK,
  displayMode: 'GROSS',
  lines: [{ amount: '270', lineId: LINE }],
  tax: { amount: '56.7', currencyCode: CZK, kind: 'TAX_AMOUNT' },
  termsRef: 'terms-2',
  total: '270',
};
const benefit = { amount: '36.3', amountBasis: 'GROSS', currencyCode: CZK };
const applied = { discount: benefit, kind: 'APPLIED' };
const openRead = (answer: Response) =>
  CartPort.pipe(
    Effect.flatMap((port) => port.open()),
    Effect.provide(portLayerOver(fakeNetwork([[isRead, answer]]).layer)),
  );

it.effect('never treats a held identity, an unconfirmed proposal or unverified tax as confirmed savings', () =>
  Effect.gen(function* scenario() {
    const identity = viewOf(yield* openRead(readOf({ amounts, choices: held })));
    expect(identity?.totals?.total.amount).toBe('326.7');
    expect(identity?.totals?.voucher).toBeUndefined();
    const priced = { ...amounts, voucher: applied };
    for (const code of ['PRICE_RECONFIRMATION', 'TAX', 'PRICING', 'CURRENCY']) {
      const answer = readOf({
        amounts: priced,
        choices: held,
        readiness: { blockers: [{ code, outcome: 'REJECTED', reason: code }], state: 'NOT_READY' },
      });
      const view = viewOf(yield* openRead(answer));
      expect(view?.totals, code).toBeUndefined();
      expect(view?.verifiedTotal, code).toBeUndefined();
      if (code === 'PRICE_RECONFIRMATION') {
        expect(view?.lines[0]?.priceChange?.proposed).toEqual({ amount: '270', currencyCode: CZK });
        expect(view?.lines[0]?.lineTotal).toBeUndefined();
      }
    }
    const otherTax = viewOf(
      yield* openRead(readOf({ amounts: { ...priced, tax: { ...amounts.tax, currencyCode: 'EUR' } }, choices: held })),
    );
    expect(otherTax?.totals).toBeUndefined();
    expect(otherTax?.verifiedTotal).toBeUndefined();
    expect(otherTax?.blockers).toContain('UNVERIFIABLE');
    const unknown = viewOf(
      yield* openRead(
        readOf({
          amounts: priced,
          choices: held,
          readiness: { blockers: [], state: 'UNVERIFIABLE' },
        }),
      ),
    );
    expect(unknown?.totals).toBeUndefined();
    expect(unknown?.verifiedTotal).toBeUndefined();
    expect(unknown?.blockers).toContain('UNVERIFIABLE');
  }),
);

it.effect('rejects unusable savings instead of displaying invented, cross-currency or unheld discounts', () =>
  Effect.gen(function* scenario() {
    const invalid = [
      { ...benefit, amount: '0' },
      { ...benefit, amount: '-1' },
      { ...benefit, amount: 'NaN' },
      { ...benefit, amountBasis: 'UNKNOWN' },
      { amount: '36.3', currencyCode: CZK },
      { ...benefit, currencyCode: 'EUR' },
    ];
    for (const discount of invalid) {
      const answer = readOf({ amounts: { ...amounts, voucher: { discount, kind: 'APPLIED' } }, choices: held });
      const result = yield* Effect.result(openRead(answer));
      expect(Result.isFailure(result) && Schema.is(CartOwnerUnavailable)(result.failure)).toBe(true);
    }
    const unheld = readOf({ amounts: { ...amounts, voucher: applied } });
    const result = yield* Effect.result(openRead(unheld));
    expect(Result.isFailure(result) && Schema.is(CartOwnerUnavailable)(result.failure)).toBe(true);
  }),
);

const blockerCases = [
  ['AVAILABILITY', 'REJECTED', 'SOLD_OUT'],
  ['AVAILABILITY', 'UNVERIFIABLE', 'UNVERIFIABLE'],
  ['QUANTITY', 'REJECTED', 'INSUFFICIENT_QUANTITY'],
  ['TAX', 'UNVERIFIABLE', 'MERCHANDISE_TAX_UNKNOWN'],
  ['TAX', 'REJECTED', 'MERCHANDISE_TAX_NOT_ESTABLISHED'],
  ['PURCHASE_ELIGIBILITY', 'REJECTED', 'SELECTION_NOT_ALLOWED'],
  ['PRICING', 'REJECTED', 'NO_PRICE'],
  ['EMPTY_CART', 'REJECTED', undefined],
] as const;

it('maps what the owners block to what the customer can act on, and an unverifiable one is never a sold-out one', () => {
  for (const [code, outcome, expected] of blockerCases) {
    expect(Option.getOrUndefined(blockerOf({ code, outcome })), `${code} ${outcome}`).toBe(expected);
  }
});

it.effect(
  'changes a quantity as one request with the revision, the key and the token, then reads the Cart as a request of its own',
  () => {
    const network = fakeNetwork([
      [isRead, (_, attempt) => readOf({}, attempt === 1 ? 7 : 8)],
      [isMethod('PATCH'), changed],
    ]);
    return Effect.gen(function* change() {
      const port = yield* CartPort;
      yield* port.open();
      const answer = yield* port.changeQuantity({
        ifRevision: '7',
        lineId: LINE,
        operationKey: 'key-1',
        quantity: '5',
      });
      expect(answer.kind).toBe('CART');
      const [, patch, again] = network.seen;
      expect(patch?.method).toBe('PATCH');
      expect(patch?.url.pathname).toBe(`/_bff/carts/current/lines/${LINE}`);
      expect(patch?.headers['if-match']).toBe('"7"');
      expect(patch?.headers['idempotency-key']).toBe('key-1');
      expect(patch?.headers['x-csrf-token']).toBe(CSRF);
      expect(JSON.parse(patch?.body ?? '')).toEqual({ quantity: { amount: '5', unitId: UNIT } });
      expect(again?.method).toBe('GET');
      expect(network.seen).toHaveLength(3);
    }).pipe(Effect.provide(portLayerOver(network.layer, { token: CSRF })));
  },
);

it.effect(
  'removes a line on a 204 without waiting for a body, and says the Cart on screen is stale when the read that follows fails',
  () => {
    const network = fakeNetwork([
      [isMethod('DELETE'), new Response(null, { headers: { etag: '"8"' }, status: 204 })],
      [isRead, problem(503, 'ACTION_SERVICE_UNAVAILABLE')],
    ]);
    return Effect.gen(function* remove() {
      const port = yield* CartPort;
      const failure = yield* Effect.flip(port.removeLine({ ifRevision: '7', lineId: LINE, operationKey: 'key-2' }));
      // The removal stood; what failed is the read, so it is an outage and never a lost write.
      expect(Schema.is(CartOwnerUnavailable)(failure)).toBe(true);
      expect(network.seen.map(({ method }) => method)).toEqual(['DELETE', 'GET']);
    }).pipe(Effect.provide(portLayerOver(network.layer, { token: CSRF })));
  },
);

it.effect('confirms the terms the last read stated, and refuses to confirm terms it never saw', () => {
  const network = fakeNetwork([
    [isRead, (_, attempt) => readOf({}, attempt === 1 ? 7 : 8)],
    [isPath('/price-confirmation'), changed],
  ]);
  return Effect.gen(function* confirm() {
    const port = yield* CartPort;
    const proposed = { amount: '270', currencyCode: CZK };
    const unseen = yield* Effect.flip(
      port.confirmPrice({ ifRevision: '7', lineId: LINE, operationKey: 'k', proposed }),
    );
    expect(Schema.is(CartRevisionConflict)(unseen)).toBe(true);
    yield* port.open();
    yield* port.confirmPrice({ ifRevision: '7', lineId: LINE, operationKey: 'k', proposed });
    const post = network.seen.find((seen) => seen.method === 'POST');
    expect(JSON.parse(post?.body ?? '')).toEqual({ termsRef: 'terms-1' });
    expect(post?.headers['if-match']).toBe('"7"');
  }).pipe(Effect.provide(portLayerOver(network.layer, { token: CSRF })));
});

it.effect('an addition is one request and no read, and what it was called is remembered for the Cart screen', () => {
  const network = fakeNetwork([[isMethod('POST'), changed]]);
  const labels = memoryLabelStore();
  return Effect.gen(function* add() {
    const port = yield* CartPort;
    const done = yield* port.add({
      amount: '2',
      label: { title: 'Kladivo' },
      operationKey: 'key-3',
      productId: PRODUCT,
      unitId: UNIT,
      variantId: VARIANT,
    });
    expect(done).toEqual({ outcome: 'UPDATED', revision: '8' });
    expect(network.seen).toHaveLength(1);
    expect(network.seen[0]?.headers['idempotency-key']).toBe('key-3');
    expect(JSON.parse(network.seen[0]?.body ?? '')).toEqual({
      additions: [{ productId: PRODUCT, quantity: { amount: '2', unitId: UNIT }, variantId: VARIANT }],
    });
    expect(labels.get(VARIANT)).toEqual({ title: 'Kladivo' });
  }).pipe(Effect.provide(portLayerOver(network.layer, { labels, token: CSRF })));
});

it.effect(
  'asks the backend for its anti-forgery token before a first change, once, and sends no change without it',
  () => {
    const network = fakeNetwork([
      [isPath('/_bff/token'), json(200, { token: 'csrf-new' })],
      [isMethod('POST'), changed],
    ]);
    return Effect.gen(function* token() {
      const port = yield* CartPort;
      const addition = { amount: '1', operationKey: 'k', productId: PRODUCT, unitId: UNIT, variantId: VARIANT };
      yield* port.add(addition);
      yield* port.add({ ...addition, operationKey: 'k2' });
      expect(network.seen.map((seen) => seen.url.pathname)).toEqual([
        '/_bff/token',
        '/_bff/carts/current/lines',
        '/_bff/carts/current/lines',
      ]);
      expect(network.seen[1]?.headers['x-csrf-token']).toBe('csrf-new');
    }).pipe(Effect.provide(portLayerOver(network.layer)));
  },
);

it.effect('sets or clears a held choice, and names the subject only when the person chose one', () => {
  const network = fakeNetwork([
    [isRead, readOf({}, 8)],
    [isPath('/choices'), changed],
  ]);
  return Effect.gen(function* choice() {
    const port = yield* CartPort;
    yield* port.chooseSubject(PRODUCT);
    yield* port.setChoice({ choice: { kind: 'CLEAR_CART_VOUCHER' }, ifRevision: '7', operationKey: 'k' });
    const [post, get] = network.seen;
    expect(JSON.parse(post?.body ?? '')).toEqual({ kind: 'CLEAR_CART_VOUCHER' });
    expect(post?.url.searchParams.get('subject')).toBe(PRODUCT);
    expect(get?.url.searchParams.get('subject')).toBe(PRODUCT);
  }).pipe(Effect.provide(portLayerOver(network.layer, { token: CSRF })));
});

it.effect(
  'a change refused for its token (an older tab) asks for the current token and repeats once, with the same key (#2002)',
  () => {
    const network = fakeNetwork([
      [isPath('/_bff/token'), (_, attempt) => json(200, { token: `csrf-${attempt}` })],
      [isMethod('POST'), (_, attempt) => (attempt === 1 ? problem(403, 'ORIGIN_NOT_ALLOWED') : changed.clone())],
    ]);
    return Effect.gen(function* olderTab() {
      const port = yield* CartPort;
      const done = yield* port.add({
        amount: '1',
        operationKey: 'k-older',
        productId: PRODUCT,
        unitId: UNIT,
        variantId: VARIANT,
      });
      expect(done).toEqual({ outcome: 'UPDATED', revision: '8' });
      expect(network.seen.map((seen) => seen.headers['x-csrf-token'] ?? seen.url.pathname)).toEqual([
        '/_bff/token',
        'csrf-1',
        '/_bff/token',
        'csrf-2',
      ]);
      expect(network.seen[1]?.headers['idempotency-key']).toBe('k-older');
      expect(network.seen[3]?.headers['idempotency-key']).toBe('k-older');
    }).pipe(Effect.provide(portLayerOver(network.layer)));
  },
);

it.effect('a token refused twice stays the Cart not being changeable now: no third request', () => {
  const network = fakeNetwork([
    [isPath('/_bff/token'), json(200, { token: 'csrf-x' })],
    [isMethod('POST'), problem(403, 'ORIGIN_NOT_ALLOWED')],
  ]);
  return Effect.gen(function* refusedTwice() {
    const port = yield* CartPort;
    const failure = yield* Effect.flip(
      port.add({ amount: '1', operationKey: 'k', productId: PRODUCT, unitId: UNIT, variantId: VARIANT }),
    );
    expect(Schema.is(CartOwnerUnavailable)(failure)).toBe(true);
    expect(network.seen.filter((seen) => seen.method === 'POST')).toHaveLength(2);
  }).pipe(Effect.provide(portLayerOver(network.layer)));
});

const sentTo = (answer: ReturnType<typeof problem>) =>
  fakeNetwork([
    [isRead, readOf({}, 8)],
    [isPath('/choices'), answer],
  ]);

it.effect(
  'sends a typed voucher code as the contract states it, for the Cart, and answers a refusal as one voucher answer',
  () => {
    const entered = {
      choice: { kind: 'ENTER_VOUCHER_CODE', target: { kind: 'CART' }, voucherCode: 'JARO-2027' },
      ifRevision: '7',
      operationKey: 'k',
    } as const;
    return Effect.gen(function* voucherCode() {
      const accepted = sentTo(changed);
      yield* Effect.gen(function* acceptedCode() {
        const port = yield* CartPort;
        yield* port.setChoice(entered);
        expect(JSON.parse(accepted.seen[0]?.body ?? '')).toEqual({
          kind: 'ENTER_VOUCHER_CODE',
          target: { kind: 'CART' },
          voucherCode: 'JARO-2027',
        });
        // The code is in the body of that one request and in no address.
        expect(accepted.seen.map(({ url }) => url.href).join(' ')).not.toContain('JARO');
      }).pipe(Effect.provide(portLayerOver(accepted.layer, { token: CSRF })));
      // An owner that does not take the code for the target, and a signed-in customer whose Voucher choices are not enabled, are one answer.
      for (const answer of [problem(422, 'ACTION_INVALID_INPUT'), problem(403, 'ACTION_PERMISSION_DENIED')]) {
        const refused = sentTo(answer);
        const failure = yield* Effect.gen(function* refusedCode() {
          const port = yield* CartPort;
          return yield* Effect.flip(port.setChoice(entered));
        }).pipe(Effect.provide(portLayerOver(refused.layer, { token: CSRF })));
        expect(failure).toEqual(new CartRejected({ reason: 'VOUCHER_NOT_ACCEPTED' }));
      }
      // An outage of the owner stays an outage: it says nothing of the code.
      const outage = sentTo(problem(503, 'ACTION_SERVICE_UNAVAILABLE'));
      const unavailable = yield* Effect.gen(function* outageCode() {
        const port = yield* CartPort;
        return yield* Effect.flip(port.setChoice(entered));
      }).pipe(Effect.provide(portLayerOver(outage.layer, { token: CSRF })));
      expect(Schema.is(CartOwnerUnavailable)(unavailable)).toBe(true);
    });
  },
);

const failures = [
  [503, 'ACTION_SERVICE_UNAVAILABLE', true, CartOwnerUnavailable],
  [503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE', true, CartOwnerUnavailable],
  [503, 'ACTION_COMMIT_UNCONFIRMED', true, CartWriteUncertain],
  [504, 'ACTION_SERVICE_UNAVAILABLE', true, CartWriteUncertain],
  [504, 'ACTION_SERVICE_UNAVAILABLE', false, CartOwnerUnavailable],
  [422, 'ACTION_INVALID_INPUT', true, CartRejected],
  [409, 'SELECTION_REQUIRED', true, CartSelectionRequired],
  [409, 'ACTION_REVISION_CONFLICT', true, CartRevisionConflict],
  [412, 'ACTION_REVISION_CONFLICT', true, CartRevisionConflict],
  [428, 'ACTION_REVISION_REQUIRED', true, CartRevisionConflict],
  [401, 'CUSTOMER_SESSION_EXPIRED', false, CartAccessDenied],
  [403, 'ACTION_PERMISSION_DENIED', true, CartAccessDenied],
  // The backend's own refusal of an origin is the cart not being changeable, not the person being refused.
  [403, 'ORIGIN_NOT_ALLOWED', true, CartOwnerUnavailable],
] as const;

it('keeps the typed failures of the owner as the typed failures the screen has words for', () => {
  for (const [status, code, write, expected] of failures) {
    expect(Schema.is(expected)(failureOfProblem(status, code, write)), `${String(status)} ${code}`).toBe(true);
  }
});

it('tells a refused product from a refusal the owner does not explain', () => {
  const refused = failureOfProblem(422, 'ACTION_INVALID_INPUT', true, 'PRODUCT_NOT_PURCHASABLE');
  expect(Schema.is(CartRejected)(refused) && refused.reason).toBe('NOT_IN_ASSORTMENT');
  const unexplained = failureOfProblem(422, 'ACTION_INVALID_INPUT', true);
  expect(Schema.is(CartRejected)(unexplained) && unexplained.reason).toBe('NOT_ACCEPTED');
});

it.effect('says an expired Cart is expired, not an empty Cart, and keeps no unit of it', () =>
  Effect.gen(function* expired() {
    const answer = yield* Effect.gen(function* expiredCart() {
      const port = yield* CartPort;
      return yield* port.open();
    }).pipe(Effect.provide(portLayerOver(fakeNetwork([[isRead, json(200, { state: 'CART_EXPIRED' })]]).layer)));
    expect(answer).toEqual({ kind: 'EXPIRED' });
  }),
);

it('tells a refusal by its class: normalization required or a discount basis not held is not a refusal of the product', () => {
  for (const [refusal, reason] of [
    ['QUANTITY_NORMALIZATION_REQUIRED', 'QUANTITY_NORMALIZATION_REQUIRED'],
    ['QUANTITY_NOT_PERMITTED', 'QUANTITY_NOT_PERMITTED'],
    ['VOUCHER_BASIS_MISSING', 'VOUCHER_BASIS_MISSING'],
  ] as const) {
    const refused = failureOfProblem(422, 'ACTION_INVALID_INPUT', true, refusal);
    expect(Schema.is(CartRejected)(refused) && refused.reason, refusal).toBe(reason);
  }
});

it('tells terms the Cart no longer holds from a Cart that moved, on a 412 and on a 409 (#2000)', () => {
  for (const status of [409, 412]) {
    const terms = failureOfProblem(status, 'ACTION_REVISION_CONFLICT', true, 'PRICE_TERMS_CHANGED');
    expect(Schema.is(CartRevisionConflict)(terms) && terms.priceTerms).toBe(true);
    const moved = failureOfProblem(status, 'ACTION_REVISION_CONFLICT', true);
    expect(Schema.is(CartRevisionConflict)(moved) && moved.priceTerms).toBeUndefined();
  }
});

const lostTransport = HttpClient.make((request) =>
  Effect.fail(new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) })),
);
const offContract = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, json(200, { surprise: true }))),
);

it.effect(
  'a lost answer is an outage for a read and an uncertain write for a change; an answer off the contract is never a Cart',
  () =>
    Effect.gen(function* lost() {
      const addition = { amount: '1', operationKey: 'k', productId: PRODUCT, unitId: UNIT, variantId: VARIANT };
      const lostPort = yield* Effect.gen(function* losing() {
        const port = yield* CartPort;
        return [yield* Effect.flip(port.open()), yield* Effect.flip(port.add(addition))] as const;
      }).pipe(Effect.provide(portLayerOver(Layer.succeed(HttpClient.HttpClient, lostTransport), { token: CSRF })));
      expect(Schema.is(CartOwnerUnavailable)(lostPort[0])).toBe(true);
      expect(Schema.is(CartWriteUncertain)(lostPort[1])).toBe(true);
      const odd = yield* Effect.gen(function* off() {
        const port = yield* CartPort;
        return yield* Effect.flip(port.open());
      }).pipe(Effect.provide(portLayerOver(Layer.succeed(HttpClient.HttpClient, offContract))));
      expect(Schema.is(CartOwnerUnavailable)(odd)).toBe(true);
    }),
);

it.effect('lists the subjects of a Retail person or of a Counterparty buyer', () =>
  Effect.gen(function* subjects() {
    const retail = yield* Effect.gen(function* asRetail() {
      const port = yield* CartPort;
      return yield* port.subjects();
    }).pipe(
      Effect.provide(
        portLayerOver(
          fakeNetwork([[() => true, json(200, { retailProfiles: [{ profileId: LINE, state: 'ACTIVE' }] })]]).layer,
        ),
      ),
    );
    expect(retail).toEqual([{ id: LINE, kind: 'RETAIL_PROFILE' }]);
    const business = yield* Effect.gen(function* asBuyer() {
      const port = yield* CartPort;
      return yield* port.subjects();
    }).pipe(
      Effect.provide(
        portLayerOver(
          fakeNetwork([
            [() => true, json(200, { counterparties: [{ counterpartyId: UNIT, permissions: [], profileId: LINE }] })],
          ]).layer,
        ),
      ),
    );
    expect(business).toEqual([{ id: UNIT, kind: 'COUNTERPARTY' }]);
  }),
);

it.effect(
  'asks the transfer as one request with its token and key, and says what the owner answered, never the Guest Cart',
  () => {
    const network = fakeNetwork([
      [isPath('/carts/current/transfer'), json(200, { cartId: CART, outcome: 'TRANSFERRED', revision: 4 })],
    ]);
    return Effect.gen(function* transfer() {
      const port = yield* CartPort;
      const first = yield* port.transfer({ operationKey: 'key-t1' });
      const decided = yield* port.transfer({ choice: 'USE_GUEST', operationKey: 'key-t2' });
      expect([first, decided]).toEqual([{ outcome: 'TRANSFERRED' }, { outcome: 'TRANSFERRED' }]);
      expect(network.seen.map((seen) => [seen.method, seen.url.pathname])).toEqual([
        ['POST', '/_bff/carts/current/transfer'],
        ['POST', '/_bff/carts/current/transfer'],
      ]);
      expect(network.seen.map((seen) => seen.headers['idempotency-key'])).toEqual(['key-t1', 'key-t2']);
      expect(network.seen.every((seen) => seen.headers['x-csrf-token'] === CSRF)).toBe(true);
      expect(JSON.parse(network.seen[0]?.body ?? '')).toEqual({});
      expect(JSON.parse(network.seen[1]?.body ?? '')).toEqual({ choice: 'USE_GUEST' });
    }).pipe(Effect.provide(portLayerOver(network.layer, { token: CSRF })));
  },
);

it.effect('a transfer whose answer is lost is an uncertain write, and an unreadable answer is never an outcome', () => {
  const lost = fakeNetwork([[isPath('/carts/current/transfer'), json(200, { outcome: 'MERGED' })]]);
  return Effect.gen(function* transferLost() {
    const port = yield* CartPort;
    const failure = yield* Effect.flip(port.transfer({ choice: 'KEEP_RETAIL', operationKey: 'key-t3' }));
    expect(Schema.is(CartWriteUncertain)(failure)).toBe(true);
  }).pipe(Effect.provide(portLayerOver(lost.layer, { token: CSRF })));
});

const PROFILE = '0198c000-0000-7000-8000-0000000000a4';
const PROFILE_B = '0198c000-0000-7000-8000-0000000000a5';
const isMe = (seen: SeenRequest) => seen.method === 'GET' && seen.url.pathname === '/_bff/me';
const isRepeat = (seen: SeenRequest) =>
  seen.method === 'POST' && seen.url.pathname === '/_bff/carts/current/repeat-order';
const meOf = (...ids: readonly string[]) => json(200, { retailProfiles: ids.map((profileId) => ({ profileId })) });
const repeated = (extra: Readonly<Record<string, Schema.Json>> = {}) =>
  json(
    200,
    {
      cartId: CART,
      lines: [
        { lineId: LINE, outcome: 'ADDED', sourceLineId: 'l1' },
        {
          lineId: LINE,
          outcome: 'CHANGED',
          requestedQuantity: { amount: '1.5', unitId: UNIT },
          resultingQuantity: { amount: '2', unitId: UNIT },
          sourceLineId: 'l2',
        },
        { outcome: 'SKIPPED', reason: 'CONFIGURATION_CHANGED', sourceLineId: 'l3' },
      ],
      outcome: 'CREATED',
      revision: 1,
      ...extra,
    },
    { etag: '"1"' },
  );

it.effect(
  'repeats an Order as one request for the only profile, naming the held Cart only on the customer’s confirmation',
  () => {
    const network = fakeNetwork([
      [isMe, meOf(PROFILE)],
      [isRead, readOf()],
      [isRepeat, repeated()],
    ]);
    return Effect.gen(function* repeat() {
      const port = yield* CartPort;
      const answer = yield* port.repeatOrder({
        operationKey: 'repeat-key-1',
        orderId: 'order-1',
        replaceCurrent: true,
      });
      expect(answer).toEqual({
        kind: 'CART',
        lines: [
          { outcome: 'ADDED', sourceLineId: 'l1' },
          { outcome: 'CHANGED', requested: '1.5', resulting: '2', sourceLineId: 'l2' },
          { outcome: 'SKIPPED', reason: 'CONFIGURATION_CHANGED', sourceLineId: 'l3' },
        ],
        replayed: false,
      });
      const sent = network.seen.find(isRepeat);
      expect(JSON.parse(sent?.body ?? '')).toEqual({
        orderId: 'order-1',
        profileId: PROFILE,
        replaceOpenCart: { cartId: CART, revision: 7 },
      });
      expect(sent?.headers['idempotency-key']).toBe('repeat-key-1');
      expect(sent?.headers['x-csrf-token']).toBe(CSRF);
      // Without the confirmation the Cart held is not read and no replacement is named.
      const plain = yield* port.repeatOrder({
        operationKey: 'repeat-key-2',
        orderId: 'order-2',
        replaceCurrent: false,
      });
      expect(plain.kind).toBe('CART');
      expect(JSON.parse(network.seen.findLast(isRepeat)?.body ?? '')).toEqual({
        orderId: 'order-2',
        profileId: PROFILE,
      });
      expect(network.seen.filter(isRead)).toHaveLength(1);
    }).pipe(Effect.provide(portLayerOver(network.layer, { token: CSRF })));
  },
);

it.effect(
  'tells nothing repeated from a rule that could not be read, and never picks a profile for a person with several',
  () =>
    Effect.gen(function* nothing() {
      const nothingRepeatable = fakeNetwork([
        [isMe, meOf(PROFILE)],
        [
          isRepeat,
          json(200, {
            lines: [{ outcome: 'SKIPPED', reason: 'NOT_PURCHASABLE', sourceLineId: 'l1' }],
            outcome: 'NOTHING_REPEATED',
            reason: 'NO_REPEATABLE_LINES',
          }),
        ],
      ]);
      const first = yield* Effect.gen(function* repeat() {
        const port = yield* CartPort;
        return yield* port.repeatOrder({ operationKey: 'k', orderId: 'o', replaceCurrent: false });
      }).pipe(Effect.provide(portLayerOver(nothingRepeatable.layer, { token: CSRF })));
      expect(first).toMatchObject({ kind: 'NOTHING_REPEATED', unreadable: false });
      const unreadable = fakeNetwork([
        [isMe, meOf(PROFILE)],
        [
          isRepeat,
          json(200, {
            lines: [{ outcome: 'SKIPPED', reason: 'CURRENT_RULE_UNAVAILABLE', sourceLineId: 'l1' }],
            outcome: 'NOTHING_REPEATED',
            reason: 'CURRENT_RULE_UNAVAILABLE',
          }),
        ],
      ]);
      const second = yield* Effect.gen(function* repeat() {
        const port = yield* CartPort;
        return yield* port.repeatOrder({ operationKey: 'k', orderId: 'o', replaceCurrent: false });
      }).pipe(Effect.provide(portLayerOver(unreadable.layer, { token: CSRF })));
      expect(second).toMatchObject({ kind: 'NOTHING_REPEATED', unreadable: true });
      const several = fakeNetwork([[isMe, meOf(PROFILE, PROFILE_B)]]);
      const failure = yield* Effect.flip(
        Effect.gen(function* repeat() {
          const port = yield* CartPort;
          return yield* port.repeatOrder({ operationKey: 'k', orderId: 'o', replaceCurrent: false });
        }).pipe(Effect.provide(portLayerOver(several.layer, { token: CSRF }))),
      );
      expect(Schema.is(CartSelectionRequired)(failure)).toBe(true);
      expect(several.seen.some(isRepeat)).toBe(false);
    }),
);

const attemptRepeat = (answer: Response) =>
  Effect.flip(
    Effect.gen(function* repeat() {
      const port = yield* CartPort;
      return yield* port.repeatOrder({ operationKey: 'k', orderId: 'o', replaceCurrent: false });
    }).pipe(
      Effect.provide(
        portLayerOver(
          fakeNetwork([
            [isMe, meOf(PROFILE)],
            [isRepeat, answer],
          ]).layer,
          { token: CSRF },
        ),
      ),
    ),
  );

it.effect('says another Order, a stale Cart, a lost answer and a refused customer each in its own failure', () =>
  Effect.gen(function* refusals() {
    const attempt = attemptRepeat;
    // an Order the owner does not show this customer is a refusal of the Order, not a Cart that changed
    expect(Schema.is(CartRejected)(yield* attempt(problem(404, 'history_record_not_found')))).toBe(true);
    expect(Schema.is(CartRevisionConflict)(yield* attempt(problem(409, 'ACTION_REVISION_CONFLICT')))).toBe(true);
    expect(Schema.is(CartRejected)(yield* attempt(problem(422, 'ACTION_INVALID_INPUT')))).toBe(true);
    expect(Schema.is(CartAccessDenied)(yield* attempt(problem(403, 'ACTION_PERMISSION_DENIED')))).toBe(true);
    expect(Schema.is(CartWriteUncertain)(yield* attempt(problem(503, 'ACTION_COMMIT_UNCONFIRMED')))).toBe(true);
    expect(Schema.is(CartWriteUncertain)(yield* attempt(json(200, { unexpected: true })))).toBe(true);
  }),
);
