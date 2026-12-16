import { expect, test } from '@playwright/test';
import { Schema } from 'effect';

import { hostileFlag, hostileTexts } from '../support/storefront-acceptance/content-documents.ts';
import { textUrl } from './composed-input.ts';

/*
 * E1-23: an editor's hostile words, published through Content's own Actions, are words on the page. With JavaScript on,
 * none of them runs, adds an element or a handler, or becomes a link.
 */

const StructuredDataSchema = Schema.fromJsonString(Schema.Struct({ headline: Schema.optionalKey(Schema.String) }));
const headlineOf = (text: string) => Schema.decodeUnknownSync(StructuredDataSchema)(text).headline;

test('E1-23 hostile editorial text is shown as words and runs nothing', async ({ page }) => {
  const dialogs: string[] = [];
  const errors: string[] = [];
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });
  page.on('pageerror', (error) => errors.push(error.message));
  const response = await page.goto(textUrl('hostile'));
  expect(response?.status()).toBe(200);
  await page.waitForLoadState('load');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText(hostileTexts.title);
  await expect(page).toHaveTitle(hostileTexts.title);
  await expect(main.getByRole('heading', { level: 2 })).toHaveText(hostileTexts.attribute);
  await Promise.all(hostileTexts.paragraph.map((words) => expect(main).toContainText(words)));
  await expect(main.getByRole('link', { name: hostileTexts.link })).toHaveCount(1);
  await expect(main.getByRole('table')).toContainText(hostileTexts.cell);
  await expect(main.getByRole('table')).toContainText(hostileTexts.jsonLd);
  await main.getByRole('heading', { level: 2 }).hover();
  await main.getByRole('table').hover();
  const found = await page.evaluate(
    (flag) => ({
      descriptions: [...document.querySelectorAll('meta[name="description"]')].map((meta) =>
        meta.getAttribute('content'),
      ),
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
    handlers: [],
    injected: 0,
    ran: false,
    schemes: [],
    structured: [hostileTexts.title],
  });
  expect(dialogs).toEqual([]);
  expect(errors).toEqual([]);
});
