/// <reference types="node" />
import assert from "node:assert/strict";

/**
 * @param {import("playwright-core").Page} page The product page whose filters are exercised.
 * @param {number} count The complete row count after reset.
 * @param {readonly [number, number]} missing Two individually valid dimensions not sold together.
 */
export const checkVariantFilterRecovery = async (page, count, missing) => {
  const form = page.locator("form.sf-variant-purchase__filter-bar");
  await form.getByRole("spinbutton").nth(0).fill(String(missing[0]));
  await form.getByRole("spinbutton").nth(1).fill(String(missing[0]));
  await form.getByRole("spinbutton").nth(2).fill(String(missing[1]));
  await form.getByRole("spinbutton").nth(3).fill(String(missing[1]));
  await page.locator(".sf-variant-purchase__empty").waitFor();
  await form.getByRole("button").click();
  const rows = page.locator(".sf-variant-data-table__table tbody tr");
  await rows.last().waitFor();
  assert.equal(await rows.count(), count);
};
