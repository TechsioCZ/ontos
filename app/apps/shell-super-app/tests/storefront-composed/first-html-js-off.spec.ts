import { expect, test } from '@playwright/test';

import { articleTexts, externalGuide } from '../support/storefront-acceptance/content-documents.ts';
import { productUrl, textUrl } from './composed-input.ts';

/*
 * E1-08: with JavaScript off, what a visitor and a crawler get is the first server HTML alone. Its main text, headings,
 * steps, table and links have to be there and have to work.
 */

test('E1-08 the first HTML of a Product page shows its heading and Variant links that work without JavaScript', async ({
  page,
}) => {
  const response = await page.goto(productUrl('dep-multi'));
  expect(response?.status()).toBe(200);
  const heading = page.getByRole('heading', { level: 1 });
  await expect(heading).toHaveText(/^Fixture product \d+ cs-CZ$/u);
  await expect(page).toHaveTitle((await heading.textContent()) ?? '');
  const variants = page.getByRole('navigation', { name: 'Varianta' }).getByRole('link');
  await expect(variants).toHaveCount(2);
  await expect(page.locator('[aria-current="true"]')).toHaveCount(0);
  await variants.nth(1).click();
  await page.waitForURL(/\?variant=/u);
  await expect(variants.nth(1)).toHaveAttribute('aria-current', 'true');
  await expect(variants.nth(0)).not.toHaveAttribute('aria-current', 'true');
  await expect(heading).toBeVisible();
});

test('E1-08 the first HTML of an article holds its heading, steps, table and links without JavaScript', async ({
  page,
}) => {
  const response = await page.goto(textUrl('article'));
  expect(response?.status()).toBe(200);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText(articleTexts.title);
  await expect(main.getByRole('heading', { level: 2, name: articleTexts.heading })).toBeVisible();
  await expect(main.getByText(articleTexts.intro)).toBeVisible();
  await expect(main.locator('article > ol > li')).toHaveText([...articleTexts.steps]);
  const table = main.getByRole('table');
  await expect(table).toContainText(articleTexts.caption);
  await expect(table).toContainText(articleTexts.column);
  await Promise.all(
    articleTexts.rows.map((label, index) =>
      expect(table.getByRole('row').filter({ hasText: label })).toContainText(articleTexts.cells[index] ?? ''),
    ),
  );
  await expect(main.getByText(articleTexts.placed)).toBeVisible();
  await expect(page.getByText(articleTexts.unplaced)).toHaveCount(0);
  await expect(main.getByRole('link', { name: articleTexts.linkExternal })).toHaveAttribute('href', externalGuide);
  await expect(main.getByRole('link', { name: articleTexts.linkProduct })).toHaveAttribute(
    'href',
    /\/cs\/cs-product\/verejny-produkt$/u,
  );
  // A link from one text to another is its words: the reference application wires no Content routes (#1574).
  await expect(main.locator('article > p').first()).toContainText(articleTexts.linkContent);
});
