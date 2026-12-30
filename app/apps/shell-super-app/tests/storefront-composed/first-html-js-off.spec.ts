import { expect } from 'e2e';

import { test } from '../support/shell-page.ts';
import { articleTexts, externalGuide } from '../support/storefront-acceptance/content-documents.ts';
import { productUrl, textUrl } from '../support/storefront-composed/composed-input.ts';
import { opens } from '../support/storefront-composed/product-page.ts';

/*
 * E1-08: with JavaScript off, what a visitor and a crawler get is the first server HTML alone. Its main text, headings,
 * steps, table and links have to be there and have to work.
 */

test('E1-08 the first HTML of a Product page shows its heading and Variant links that work without JavaScript', async ({
  page,
}) => {
  const { browser, screen } = page;
  await opens(page, productUrl('dep-multi'));
  const heading = screen.getByRole('heading', { level: 1 });
  await expect(heading).toHaveText(/^Fixture product \d+ cs-CZ$/u);
  await expect(browser).toHaveTitle((await heading.textContent()) ?? '');
  const variants = screen.getByRole('navigation', { exact: false, name: 'Varianta' }).getByRole('link');
  await expect(variants).toHaveCount(2);
  await expect(browser.locator('[aria-current="true"]')).toHaveCount(0);
  await variants.nth(1).click();
  await browser.waitForURL(/\?variant=/u);
  await expect(variants.nth(1)).toHaveAttribute('aria-current', 'true');
  await expect(variants.nth(0)).not.toHaveAttribute('aria-current', 'true');
  await expect(heading).toBeVisible();
});

test('E1-08 the first HTML of an article holds its heading, steps, table and links without JavaScript', async ({
  page,
}) => {
  const { browser, screen } = page;
  await opens(page, textUrl('article'));
  const main = screen.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText(articleTexts.title);
  await expect(main.getByRole('heading', { level: 2, name: articleTexts.heading })).toBeVisible();
  await expect(main.getByText(articleTexts.intro, { exact: false })).toBeVisible();
  await expect(browser.locator('main article > ol > li')).toHaveText([...articleTexts.steps]);
  const table = main.getByRole('table');
  await expect(table).toContainText(articleTexts.caption);
  await expect(table).toContainText(articleTexts.column);
  await Promise.all(
    articleTexts.rows.map(async (label, index) => {
      await expect(table.getByRole('row').filter({ hasText: label })).toContainText(articleTexts.cells[index] ?? '');
    }),
  );
  await expect(main.getByText(articleTexts.placed, { exact: false })).toBeVisible();
  await expect(screen.getByText(articleTexts.unplaced, { exact: false })).toHaveCount(0);
  await expect(main.getByRole('link', { exact: false, name: articleTexts.linkExternal })).toHaveAttribute(
    'href',
    externalGuide,
  );
  await expect(main.getByRole('link', { exact: false, name: articleTexts.linkProduct })).toHaveAttribute(
    'href',
    /\/cs\/cs-product\/verejny-produkt$/u,
  );
  // A link from one text to another is its words: the reference application wires no Content routes (#1574).
  await expect(browser.locator('main article > p').first()).toContainText(articleTexts.linkContent);
});
