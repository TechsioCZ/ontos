import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { test } from '@playwright/test';
import type { Page } from '@playwright/test';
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
 * The accessibility journey of the Cart's pages (E29 #1906, #2004 B1): the repository has no axe-core, so each state of the
 * reference Storefront (the sign-in page, the Product page, the empty Cart, the Cart with a line, the outcome of an add) is
 * judged by what Playwright itself offers: the accessibility (ARIA) snapshot of the page for the roles and names a screen
 * reader gets, and a few DOM rules the snapshot cannot state (language, title, one main landmark, one h1, unique ids, images
 * with an alternative, a status that announces the outcome, every control reachable by the Tab key). Colour contrast is NOT
 * checked here. The spec writes the facts of each state; the Effect side judges them.
 */
const nodeProcess = process.getBuiltinModule('node:process');
const input = Result.getOrThrow(
  Schema.decodeUnknownResult(CartBrowserInputJson)(readFileSync(nodeProcess.env[INPUT_VARIABLE] ?? '', 'utf-8')),
);
const output = nodeProcess.env[OUTPUT_VARIABLE] ?? '';
const SETTLE = { timeout: 20_000 };
const CONTROL_ROLES = ['button', 'checkbox', 'combobox', 'link', 'radio', 'spinbutton', 'switch', 'textbox'];

interface Audit {
  readonly controls: number;
  readonly h1: number;
  readonly imagesWithoutAlt: number;
  readonly lang: string;
  readonly mains: number;
  readonly repeated: string[];
  readonly title: string;
  readonly unnamed: string[];
  readonly unreachable: string[];
}

/** The element each of `steps` presses of the Tab key lands on, in order. */
const tabThrough = async (page: Page, steps: number): Promise<string[]> => {
  if (steps === 0) {
    return [];
  }
  await page.keyboard.press('Tab');
  const here = await page.evaluate(() => {
    const node = document.activeElement;
    return node !== null && node !== document.body
      ? `${node.tagName.toLowerCase()}:${node.getAttribute('aria-label') ?? node.textContent?.trim().slice(0, 30) ?? ''}`
      : '';
  });
  return [here, ...(await tabThrough(page, steps - 1))];
};

const auditOf = async (page: Page): Promise<Audit> => {
  const snapshot = await page.locator('body').ariaSnapshot();
  // `- button "Name"` has a name; `- button:` or a bare `- button` has none.
  const unnamed = snapshot
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => new RegExp(`^- (?:${CONTROL_ROLES.join('|')})(?: \\[[^\\]]*\\])*:?$`, 'u').test(line));
  const controls = snapshot
    .split('\n')
    .filter((line) => new RegExp(`^\\s*- (?:${CONTROL_ROLES.join('|')})\\b`, 'u').test(line)).length;
  const dom = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map((node) => node.id);
    const repeated = ids.filter((id, index) => ids.indexOf(id) !== index);
    return {
      h1: document.querySelectorAll('h1').length,
      imagesWithoutAlt: [...document.images].filter((image) => !image.hasAttribute('alt')).length,
      lang: document.documentElement.lang,
      mains: document.querySelectorAll('main, [role="main"]').length,
      repeated: [...new Set(repeated)],
      title: document.title,
    };
  });
  // Every visible, enabled control takes the focus from the keyboard alone.
  const focusable = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')]
      .filter(
        (node) =>
          !node.hasAttribute('disabled') &&
          node.getAttribute('tabindex') !== '-1' &&
          node.getAttribute('type') !== 'hidden' &&
          node.getClientRects().length > 0,
      )
      .map(
        (node) =>
          `${node.tagName.toLowerCase()}:${node.getAttribute('aria-label') ?? node.textContent?.trim().slice(0, 30) ?? ''}`,
      ),
  );
  // The walk starts from the top of the document, as a visitor's first press of Tab does.
  await page.evaluate(() => {
    document.body.tabIndex = -1;
    document.body.focus();
  });
  const reached = new Set(await tabThrough(page, focusable.length + 3));
  return {
    controls,
    ...dom,
    unnamed,
    unreachable: focusable.filter((entry) => !reached.has(entry)),
  };
};

test('a11y.states', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { height: 900, width: 1280 } });
  const page = await context.newPage();
  const steps: Record<string, string> = {};
  const record = async (name: string): Promise<void> => {
    const audit = await auditOf(page);
    steps[`audit.${name}`] = JSON.stringify(audit);
    const snapshot = await page.locator('body').ariaSnapshot();
    steps[`snapshot.${name}`] = snapshot.slice(0, 1500);
  };

  await page.goto(`${BROWSER_ORIGIN}/sign-in`);
  await page.getByRole('button').first().waitFor(SETTLE);
  await record('signin');

  await page.goto(`${BROWSER_ORIGIN}/cart`);
  await page.getByText(WORDS.cartEmpty).first().waitFor(SETTLE);
  await record('cart-empty');

  await page.goto(`${BROWSER_ORIGIN}${input.purchasable.path}?variant=${input.purchasable.variant}`);
  await page.getByRole('button', { name: 'Přidat do košíku' }).waitFor(SETTLE);
  await record('product');
  await page.getByRole('button', { name: 'Přidat do košíku' }).click();
  await page.getByText(WORDS.added).first().waitFor(SETTLE);
  // The outcome of the add is announced to a screen reader: it sits in a status or alert region, or an aria-live one.
  steps['announced'] = String(
    await page.evaluate(
      (words) =>
        [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')].some((node) =>
          (node.textContent ?? '').includes(words),
        ),
      WORDS.added,
    ),
  );
  await record('product-added');

  await page.goto(`${BROWSER_ORIGIN}/cart`);
  await page
    .getByRole('spinbutton', { name: /Množství/u })
    .first()
    .waitFor(SETTLE);
  await page.locator('section[aria-busy="false"]').first().waitFor(SETTLE);
  await record('cart-lines');

  mkdirSync(output, { recursive: true });
  writeFileSync(`${output}/a11y.states.json`, Schema.encodeSync(FactsJson)({ steps }));
  await context.close();
});
