import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, Response } from '@playwright/test';
import { Result, Schema } from 'effect';
import { constFalse, constTrue } from 'effect/Function';

import {
  CartBrowserInputJson,
  FactsJson,
  GUEST_COOKIE,
  INPUT_VARIABLE,
  OUTPUT_VARIABLE,
  WORDS,
} from '../support/storefront-acceptance/cart/browser-facts.ts';
import type { Facts } from '../support/storefront-acceptance/cart/browser-facts.ts';
import { BROWSER_ORIGIN } from '../support/storefront-acceptance/cart/browser-origin.ts';

/*
 * The Guest journeys of #1997 that the first browser run did not drive (E29 #1906, lane w84): two visits that reuse one
 * external key (the `Idempotency-Key` of the first add), a second session that tries to change the Cart of the first, and
 * the add of a Product whose Display Price a visitor saw but whose owner proof is gone. A spec only watches and writes down
 * what the pages and the BFF answered (`Facts`); the Effect side that started it changes the owners' facts at a handshake
 * and judges the facts against what D24 and the owners answered (`commerce-storefront-cart-guest-browser.test.ts`).
 */
const nodeProcess = process.getBuiltinModule('node:process');
const input = Result.getOrThrow(
  Schema.decodeUnknownResult(CartBrowserInputJson)(readFileSync(nodeProcess.env[INPUT_VARIABLE] ?? '', 'utf-8')),
);
const output = nodeProcess.env[OUTPUT_VARIABLE] ?? '';
const ORIGIN = BROWSER_ORIGIN;
const SETTLE = { timeout: 20_000 };
const ADDED_OR_REFUSED = [
  WORDS.added,
  WORDS.cartForbidden,
  WORDS.rejected,
  WORDS.notPurchasable,
  WORDS.unavailable,
  WORDS.uncertain,
] as const;

const record = (id: string, steps: Readonly<Record<string, string>>): void => {
  const facts: Facts = { steps };
  mkdirSync(output, { recursive: true });
  writeFileSync(`${output}/${id}.json`, Schema.encodeSync(FactsJson)(facts));
};

/** Tells the Effect side the page waits, and waits until it has changed what the scenario changes. */
const handshake = async (name: string): Promise<void> => {
  mkdirSync(output, { recursive: true });
  writeFileSync(`${output}/${name}.ready`, '');
  await expect
    .poll(() => existsSync(`${output}/${name}.go`), {
      intervals: [250],
      message: `no answer to ${name}`,
      timeout: 240_000,
    })
    .toBe(true);
};

const plain = (text: string | null): string =>
  (text ?? '')
    .replaceAll(/\s+/gu, ' ')
    .replaceAll(/[\u00A0\u202F]/gu, ' ')
    .trim();

const visitor = async (browser: Browser): Promise<{ context: BrowserContext; page: Page }> => {
  const context = await browser.newContext({ viewport: { height: 900, width: 1280 } });
  return { context, page: await context.newPage() };
};

const isAddPost = (response: Response) =>
  response.url().includes('/_bff/carts/current/lines') && response.request().method() === 'POST';

/** Every first add of this context carries the key `key`, as a second visit that reuses a key would send it. */
const sendWithKey = async (context: BrowserContext, key: string): Promise<void> => {
  await context.route(
    (url) => url.pathname === '/_bff/carts/current/lines',
    async (route) => {
      const request = route.request();
      await route.continue(
        request.method() === 'POST' ? { headers: { ...request.headers(), 'idempotency-key': key } } : {},
      );
    },
  );
};

const openProduct = async (page: Page, product: { readonly path: string; readonly variant: string }) => {
  const response = await page.goto(`${ORIGIN}${product.path}?variant=${product.variant}`);
  await page.getByRole('button', { name: 'Přidat do košíku' }).waitFor(SETTLE);
  const body = await page.locator('body').textContent();
  return { body: plain(body), status: response?.status() ?? 0 };
};

/** One press of Add: what the browser got, the replay marker of the answer and the words the region settled on. */
const pressAdd = async (page: Page) => {
  const posted = page.waitForResponse(isAddPost, SETTLE);
  await page.getByRole('button', { name: 'Přidat do košíku' }).click();
  const response = await posted;
  const region = page.getByRole('region', { name: 'Přidat do košíku' });
  // A reply the page has no words for leaves the region as it is: the judge reads the status and the text it holds.
  await region
    .getByText(new RegExp(ADDED_OR_REFUSED.map((words) => words.slice(0, 20)).join('|'), 'u'))
    .first()
    .waitFor(SETTLE)
    .then(constTrue)
    .catch(constFalse);
  const held = await region.textContent();
  const text = plain((held ?? '').replace('Přidat do košíku', ''));
  const state = ADDED_OR_REFUSED.find((words) => text.includes(words)) ?? 'NONE';
  return {
    replayed: response.headers()['idempotent-replayed'] ?? '',
    state,
    status: String(response.status()),
    text,
  };
};

const CartId = Schema.String.pipe(Schema.brand('CartId'));
const LineId = Schema.String.pipe(Schema.brand('LineId'));
const ReadWire = Schema.Struct({
  cartId: Schema.optionalKey(CartId),
  lines: Schema.optionalKey(
    Schema.Array(Schema.Struct({ lineId: LineId, quantity: Schema.Struct({ amount: Schema.String }) })),
  ),
  revision: Schema.optionalKey(Schema.Number),
  state: Schema.optionalKey(Schema.String),
});

interface ReadCart {
  readonly cartId: string;
  readonly lineId: string;
  readonly lines: string;
  readonly quantity: string;
  readonly revision: string;
  readonly state: string;
}

/** The Cart as the page's own backend reads it for this session: what the owner holds, not what a screen shows. */
const readCart = async (page: Page): Promise<ReadCart> => {
  const answer = await page.evaluate(async () => {
    const response = await fetch('/_bff/carts/current', { headers: { accept: 'application/json' } });
    return { body: await response.text(), status: response.status };
  });
  const read = Schema.decodeUnknownResult(Schema.fromJsonString(ReadWire))(answer.body);
  const wire = Result.isSuccess(read) ? read.success : {};
  const [first] = wire.lines ?? [];
  return {
    cartId: wire.cartId ?? '',
    lineId: first?.lineId ?? '',
    lines: String(wire.lines?.length ?? 0),
    quantity: first?.quantity.amount ?? '',
    revision: String(wire.revision ?? ''),
    state: wire.state ?? `HTTP ${String(answer.status)}`,
  };
};

const guestCookie = async (context: BrowserContext): Promise<string> => {
  const cookies = await context.cookies(ORIGIN);
  return cookies.find(({ name }) => name === GUEST_COOKIE)?.value ?? '';
};

const sessionRelation = (first: string, second: string): string => (first === second ? 'same' : 'different');

/** The facts of one spec, from groups of named values. */
const factsOf = (...groups: readonly (readonly (readonly [string, string])[])[]): Record<string, string> =>
  Object.fromEntries(groups.flat());

const cartFacts = (prefix: string, cart: ReadCart): [string, string][] => [
  [`${prefix}CartId`, cart.cartId],
  [`${prefix}Lines`, cart.lines],
  [`${prefix}Quantity`, cart.quantity],
  [`${prefix}Revision`, cart.revision],
  [`${prefix}State`, cart.state],
];

/** Two visits that use one external key, and the visit that comes back with the session the first reply issued. */
test('guest.same-key', async ({ browser }) => {
  const key = globalThis.crypto.randomUUID();
  const first = await visitor(browser);
  await sendWithKey(first.context, key);
  await openProduct(first.page, input.purchasable);
  const addA = await pressAdd(first.page);
  const cartA = await readCart(first.page);
  const cookieA = await guestCookie(first.context);

  const second = await visitor(browser);
  await sendWithKey(second.context, key);
  await openProduct(second.page, input.purchasable);
  const addB = await pressAdd(second.page);
  const cartB = await readCart(second.page);
  const cookieB = await guestCookie(second.context);

  // The first visitor comes back with the session its first reply issued, and its page repeats the add under the same key.
  const afterSecond = await readCart(first.page);
  await openProduct(first.page, input.purchasable);
  const addA2 = await pressAdd(first.page);
  const afterReplay = await readCart(first.page);
  record(
    'guest.same-key',
    factsOf(
      cartFacts('a', cartA),
      cartFacts('aAfterSecond', afterSecond),
      cartFacts('aAfterReplay', afterReplay),
      cartFacts('b', cartB),
      [
        ['aReplayReplayed', addA2.replayed],
        ['aReplayState', addA2.state],
        ['aReplayStatus', addA2.status],
        ['aState', addA.state],
        ['aStatus', addA.status],
        ['bCookie', cookieB === '' ? 'none' : sessionRelation(cookieA, cookieB)],
        ['bState', addB.state],
        ['bStatus', addB.status],
        ['bText', addB.text],
        ['key', key],
      ],
    ),
  );
  await first.context.close();
  await second.context.close();
});

interface Sent {
  readonly status: string;
  readonly text: string;
}

/** A change of the original Cart's line sent from the page of another session, as its own script would send it. */
const changeFrom = async (
  page: Page,
  change: {
    readonly body: string;
    readonly lineId: string;
    readonly method: 'DELETE' | 'PATCH';
    readonly revision: string;
  },
): Promise<Sent> =>
  await page.evaluate(async ({ body, lineId, method, revision }) => {
    const tokenAnswer = await fetch('/_bff/token');
    const tokenText = await tokenAnswer.text();
    const token = (/"token"\s*:\s*"(?<value>[^"]+)"/u.exec(tokenText)?.groups ?? {})['value'] ?? '';
    const answer = await fetch(`/_bff/carts/current/lines/${encodeURIComponent(lineId)}`, {
      body: body === '' ? null : body,
      headers: {
        accept: 'application/json, application/problem+json',
        'content-type': 'application/json',
        'idempotency-key': globalThis.crypto.randomUUID(),
        'if-match': `"${revision}"`,
        'x-csrf-token': token,
      },
      method,
    });
    const text = await answer.text();
    return { status: String(answer.status), text: text.slice(0, 400) };
  }, change);

/** A second session, with a Cart of its own, tries to change and to remove the line of the first one. */
test('guest.second-session-change', async ({ browser }) => {
  const first = await visitor(browser);
  await openProduct(first.page, input.purchasable);
  const addA = await pressAdd(first.page);
  const cartA = await readCart(first.page);

  const second = await visitor(browser);
  await openProduct(second.page, input.purchasable);
  const addB = await pressAdd(second.page);
  const cartB = await readCart(second.page);

  const quantity = JSON.stringify({ quantity: { amount: '9', unitId: input.purchasable.unit } });
  const patchAtOriginalRevision = await changeFrom(second.page, {
    body: quantity,
    lineId: cartA.lineId,
    method: 'PATCH',
    revision: cartA.revision,
  });
  const removeAtOriginalRevision = await changeFrom(second.page, {
    body: '',
    lineId: cartA.lineId,
    method: 'DELETE',
    revision: cartA.revision,
  });
  const patchAtOwnRevision = await changeFrom(second.page, {
    body: quantity,
    lineId: cartA.lineId,
    method: 'PATCH',
    revision: cartB.revision,
  });
  const afterA = await readCart(first.page);
  const afterB = await readCart(second.page);
  await first.page.goto(`${ORIGIN}/cart`);
  const field = first.page.getByRole('spinbutton', { name: /Množství/u }).first();
  await field.waitFor(SETTLE);
  const shownQuantity = await field.inputValue();
  record(
    'guest.second-session-change',
    factsOf(cartFacts('a', cartA), cartFacts('aAfter', afterA), cartFacts('b', cartB), cartFacts('bAfter', afterB), [
      ['addAState', addA.state],
      ['addBState', addB.state],
      ['patchAtOriginalRevisionStatus', patchAtOriginalRevision.status],
      ['patchAtOriginalRevisionText', patchAtOriginalRevision.text],
      ['patchAtOwnRevisionStatus', patchAtOwnRevision.status],
      ['patchAtOwnRevisionText', patchAtOwnRevision.text],
      ['removeAtOriginalRevisionStatus', removeAtOriginalRevision.status],
      ['removeAtOriginalRevisionText', removeAtOriginalRevision.text],
      ['shownQuantityOfFirst', shownQuantity],
    ]),
  );
  await first.context.close();
  await second.context.close();
});

/**
 * The Product page shows the Display Price and offers the add; then the owner proof of the purchase is withdrawn (the Effect
 * side does it at the handshake), and the visitor presses Add anyway.
 */
const refusedAfterDetail = (reason: string) => {
  test(`guest.refused.${reason}`, async ({ browser }) => {
    const guest = await visitor(browser);
    const detail = await openProduct(guest.page, input.purchasable);
    await handshake(`refused-${reason}`);
    const add = await pressAdd(guest.page);
    const cart = await readCart(guest.page);
    await guest.page.goto(`${ORIGIN}/cart`);
    await guest.page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
    const screen = await guest.page.locator('main, body').first().textContent();
    const cookie = await guestCookie(guest.context);
    record(
      `guest.refused.${reason}`,
      factsOf(
        [
          ['addState', add.state],
          ['addStatus', add.status],
          ['addText', add.text],
        ],
        cartFacts('cart', cart),
        [
          ['cartScreen', plain(screen).slice(0, 200)],
          ['detailNamed', String(detail.body.includes(input.purchasable.name))],
          ['detailShowsPrice', String(/100[,.]00\s*Kč/u.test(detail.body))],
          ['detailStatus', String(detail.status)],
          ['guestCookie', cookie === '' ? 'none' : 'issued'],
        ],
      ),
    );
    await guest.context.close();
  });
};

refusedAfterDetail('price');
refusedAfterDetail('availability');
