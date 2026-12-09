/// <reference types="node" />
import assert from "node:assert/strict";

/** @typedef {Readonly<{ detail: Readonly<{ variants: readonly Readonly<{ label: string }>[] }> }>} VariantFilterProduct */

/**
 * @param {import("playwright-core").Page} page The product page whose filters are exercised.
 * @param {VariantFilterProduct} product The catalog fixture used to find an unavailable combination.
 */
export const checkVariantFilterRecovery = async (page, product) => {
  const dimensions = product.detail.variants.map((variant) => {
    const match = /(?<!\d)(?<diameter>\d+(?:[.,]\d+)?)\s*[x×]\s*(?<length>\d+(?:[.,]\d+)?)/u.exec(
      variant.label,
    );
    assert.ok(match);
    return [Number(match[1].replace(",", ".")), Number(match[2].replace(",", "."))];
  });
  const diameters = [...new Set(dimensions.map(([diameter]) => diameter))];
  const lengths = [...new Set(dimensions.map(([, length]) => length))];
  const missing = diameters
    .flatMap((diameter) => lengths.map((length) => [diameter, length]))
    .find(([diameter, length]) => !dimensions.some(([d, l]) => d === diameter && l === length));
  assert.ok(missing, "source fixture needs an unavailable dimension combination");
  const form = page.getByRole("form", { name: "Filtrování variant" });
  await form.getByRole("spinbutton", { name: "Minimum – Průměr (mm)" }).fill(String(missing[0]));
  await form.getByRole("spinbutton", { name: "Maximum – Průměr (mm)" }).fill(String(missing[0]));
  await form.getByRole("spinbutton", { name: "Minimum – Délka (mm)" }).fill(String(missing[1]));
  await form.getByRole("spinbutton", { name: "Maximum – Délka (mm)" }).fill(String(missing[1]));
  await page.locator(".sf-variant-purchase__empty").waitFor();
  await form.getByRole("button", { name: "Obnovit filtry" }).click();
  const rows = page.locator(".sf-variant-data-table__table tbody tr");
  await rows.last().waitFor();
  assert.equal(await rows.count(), product.detail.variants.length);
};
