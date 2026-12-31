/// <reference types="node" />
import assert from "node:assert/strict";

export const variantPageSize = 20;

/**
 * @param {import("playwright-core").Page} page The Czech product page.
 * @param {number} matching Matches across all pages.
 * @param {number} total Variants before filtering.
 */
export const checkVariantMatchCount = async (page, matching, total) => {
  const summary = page.locator("#product-variants .sf-variant-purchase > output").first();
  assert.equal(
    await summary.textContent(),
    `Odpovídající varianty: ${matching.toLocaleString("cs-CZ")} z ${total.toLocaleString("cs-CZ")}`,
  );
};

/**
 * @param {import("playwright-core").Page} page The product page whose filters are exercised.
 * @param {number} count The complete variant count across all pages after reset.
 * @param {readonly [number, number]} missing Two individually valid dimensions not sold together.
 */
export const checkVariantFilterRecovery = async (page, count, missing) => {
  const form = page.locator("form.sf-variant-purchase__filter-bar");
  await form.getByRole("spinbutton").nth(0).fill(String(missing[0]));
  await form.getByRole("spinbutton").nth(1).fill(String(missing[0]));
  await form.getByRole("spinbutton").nth(2).fill(String(missing[1]));
  await form.getByRole("spinbutton").nth(3).fill(String(missing[1]));
  await page.locator(".sf-variant-purchase__empty").waitFor();
  await checkVariantMatchCount(page, 0, count);
  await form.getByRole("button").click();
  const rows = page.locator(".sf-variant-data-table__table tbody tr[aria-rowindex]");
  await rows.last().waitFor();
  assert.equal(await rows.count(), Math.min(count, variantPageSize));
  await checkVariantMatchCount(page, count, count);
};
