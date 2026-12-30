import { expect } from 'e2e';
import { Schema } from 'effect';

import { test } from '../support/shell-page.ts';
import { hostileFlag, hostileTexts } from '../support/storefront-acceptance/content-documents.ts';
import { textUrl } from '../support/storefront-composed/composed-input.ts';
import { opens } from '../support/storefront-composed/product-page.ts';

/*
 * E1-23: an editor's hostile words, published through Content's own Actions, are words on the page. With JavaScript on,
 * none of them runs, adds an element or a handler, or becomes a link.
 */

const StructuredDataSchema = Schema.fromJsonString(Schema.Struct({ headline: Schema.optionalKey(Schema.String) }));
const headlineOf = (text: string) => Schema.decodeUnknownSync(StructuredDataSchema)(text).headline;

test('E1-23 hostile editorial text is shown as words and runs nothing', async ({ page }) => {
  const { browser, screen } = page;
  const dialogs: string[] = [];
  await browser.onDialog(async (dialog) => {
    dialogs.push(dialog.message);
    await dialog.dismiss();
  });
  await browser.addInitScript(() => {
    const errors: string[] = [];
    Object.assign(globalThis, { e2ePageErrors: errors });
    addEventListener('error', ({ message }) => {
      errors.push(message);
    });
    addEventListener('unhandledrejection', ({ reason }) => {
      errors.push(String(reason));
    });
  });
  await opens(page, textUrl('hostile'));
  const main = screen.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText(hostileTexts.title);
  await expect(browser).toHaveTitle(hostileTexts.title);
  await expect(main.getByRole('heading', { level: 2 })).toHaveText(hostileTexts.attribute);
  await Promise.all(
    hostileTexts.paragraph.map(async (words) => {
      await expect(main).toContainText(words);
    }),
  );
  await expect(main.getByRole('link', { exact: false, name: hostileTexts.link })).toHaveCount(1);
  await expect(main.getByRole('table')).toContainText(hostileTexts.cell);
  await expect(main.getByRole('table')).toContainText(hostileTexts.jsonLd);
  await main.getByRole('heading', { level: 2 }).hover();
  await main.getByRole('table').hover();
  const found = await browser.evaluate(
    (flag) => ({
      descriptions: [...document.querySelectorAll('meta[name="description"]')].map((meta) =>
        meta.getAttribute('content'),
      ),
      errors: JSON.stringify(Object.getOwnPropertyDescriptor(globalThis, 'e2ePageErrors')?.value ?? 'not recorded'),
      handlers: [...document.querySelectorAll('*')].flatMap((element) =>
        element.getAttributeNames().filter((name) => name.startsWith('on')),
      ),
      injected: document.querySelectorAll('main img, main svg, main script, main iframe').length,
      ran: Object.hasOwn(window, flag),
      schemes: [...document.querySelectorAll('a[href]')]
        .map((link) => link.getAttribute('href') ?? '')
        .filter((href) => /^\s*(?:javascript|data|vbscript):/iu.test(href)),
      structured: [...document.querySelectorAll('script[type="application/ld+json"]')].map(
        (script) => script.textContent ?? '',
      ),
    }),
    hostileFlag,
  );
  // Every structured data document still parses, and the only headline one states is the editor's title.
  expect({ ...found, structured: found.structured.flatMap((text) => headlineOf(text) ?? []) }).toEqual({
    descriptions: [hostileTexts.attribute],
    errors: '[]',
    handlers: [],
    injected: 0,
    ran: false,
    schemes: [],
    structured: [hostileTexts.title],
  });
  expect(dialogs).toEqual([]);
});
