import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { test } from '@playwright/test';
import type { Page, Response } from '@playwright/test';
import { Result, Schema } from 'effect';

import {
  CartBrowserInputJson,
  FactsJson,
  INPUT_VARIABLE,
  OUTPUT_VARIABLE,
  WORDS,
} from '../support/storefront-acceptance/cart/browser-facts.ts';
import { BROWSER_ORIGIN } from '../support/storefront-acceptance/cart/browser-origin.ts';

/*
 * The concurrency journey of the Cart as two real pages of one visitor live it (E29 #1906, #2002; S9): both pages are open
 * on the same Cart at the same revision, and each types another quantity and leaves the field in the same instant. Both
 * changes go through the page, its real BFF and D24; nothing is sent to D24 by the harness. The spec writes down what each
 * page was answered and shows; the Effect side judges it against what D24 and the Cart owner answered.
 */
const nodeProcess = process.getBuiltinModule('node:process');
const input = Result.getOrThrow(
  Schema.decodeUnknownResult(CartBrowserInputJson)(readFileSync(nodeProcess.env[INPUT_VARIABLE] ?? '', 'utf-8')),
);
const output = nodeProcess.env[OUTPUT_VARIABLE] ?? '';
const SETTLE = { timeout: 20_000 };
const QUANTITY = { name: /Množství/u } as const;

const isQuantityChange = (response: Response) =>
  response.url().includes('/_bff/carts/current/lines/') && response.request().method() === 'PATCH';

const plain = (text: string | null): string => (text ?? '').replaceAll(/\s+/gu, ' ').trim();

const openCart = async (page: Page): Promise<void> => {
  await page.goto(`${BROWSER_ORIGIN}/cart`);
  await page.getByRole('spinbutton', QUANTITY).first().waitFor(SETTLE);
  await page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
};

/** Types `quantity` into the line's field of the page and leaves it there, focused, with nothing saved yet. */
const typeQuantity = async (page: Page, quantity: string): Promise<void> => {
  await page.getByRole('spinbutton', QUANTITY).first().focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(quantity);
};

const settle = async (page: Page): Promise<void> => {
  await page.getByText('Ukládáme změnu').waitFor({ state: 'hidden', ...SETTLE });
  await page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
};

test('concurrent.pages', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { height: 900, width: 1280 } });
  const first = await context.newPage();
  const second = await context.newPage();
  const steps: Record<string, string> = {};
  await first.goto(`${BROWSER_ORIGIN}${input.purchasable.path}?variant=${input.purchasable.variant}`);
  await first.getByRole('button', { name: 'Přidat do košíku' }).click();
  await first.getByText(WORDS.added).first().waitFor(SETTLE);
  await Promise.all([openCart(first), openCart(second)]);
  await Promise.all([typeQuantity(first, '2'), typeQuantity(second, '3')]);
  const saved = [first, second].map((page) => page.waitForResponse(isQuantityChange, SETTLE));
  // Both fields are left in the same instant: two changes of the one revision both pages hold.
  await Promise.all([first.keyboard.press('Tab'), second.keyboard.press('Tab')]);
  const answers = await Promise.all(saved);
  for (const [index, answer] of answers.entries()) {
    steps[`status${String(index + 1)}`] = String(answer.status());
  }
  await Promise.all([settle(first), settle(second)]);
  const shown = await Promise.all(
    [first, second].map(async (page) => ({
      screen: plain(await page.locator('main, body').first().textContent()).slice(0, 600),
      value: await page.getByRole('spinbutton', QUANTITY).first().inputValue(),
    })),
  );
  for (const [index, page] of shown.entries()) {
    steps[`shown${String(index + 1)}`] = page.value;
    steps[`screen${String(index + 1)}`] = page.screen;
  }
  // A fresh read of the Cart: what the owner holds after both.
  await openCart(first);
  steps['final'] = await first.getByRole('spinbutton', QUANTITY).first().inputValue();
  steps['lines'] = String(await first.getByRole('spinbutton', QUANTITY).count());
  mkdirSync(output, { recursive: true });
  writeFileSync(`${output}/concurrent.pages.json`, Schema.encodeSync(FactsJson)({ steps }));
  await context.close();
});
