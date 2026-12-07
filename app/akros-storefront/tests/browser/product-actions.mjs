/// <reference types="node" />
/// <reference lib="dom" />
/// <reference lib="esnext" />
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { chromium } from "playwright-core";

const base = process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3000/cs";
const Product = Schema.Struct({
  detail: Schema.Struct({
    variants: Schema.Array(Schema.Struct({ id: Schema.String, sku: Schema.String })),
  }),
  priceMinor: Schema.Number,
  slug: Schema.String,
});
const decodeCatalog = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ products: Schema.Array(Product) })),
);
const decodeWatched = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ variantId: Schema.String }))),
);
const { products } = decodeCatalog(
  await readFile(
    new URL("../../src/catalog-import/generated/catalog.generated.json", import.meta.url),
    "utf-8",
  ),
);
const product = products.find(
  (item) => item.slug === "vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2",
);
assert.ok(product !== undefined);
const [a, b] = product.detail.variants;
assert.ok(a !== undefined && b !== undefined);
const key = "akros-demo-watched-variants-v1";
const watchDialogName = "Hlídat varianty";
const browser = await chromium.launch(
  process.env.AKROS_CHROMIUM_PATH !== undefined && process.env.AKROS_CHROMIUM_PATH !== ""
    ? { executablePath: process.env.AKROS_CHROMIUM_PATH }
    : { channel: "chrome" },
);
try {
  const page = await browser.newPage({ viewport: { height: 1000, width: 1920 } });
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(120_000);
  /** @type {string[]} */
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${base}/produkt/${product.slug}`, { waitUntil: "domcontentloaded" });
  await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
  await page.getByRole("button", { exact: true, name: "Hlídat produkt" }).click();
  let dialog = page.getByRole("dialog", { name: watchDialogName });
  await dialog.locator("tbody tr").first().waitFor();
  assert.equal(await dialog.locator("tbody tr").count(), product.detail.variants.length);
  await dialog.getByRole("checkbox", { exact: true, name: `Vybrat variantu ${a.sku}` }).check();
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate((storageKey) => localStorage.getItem(storageKey), key), null);
  await page.getByRole("button", { exact: true, name: "Hlídat produkt" }).click();
  dialog = page.getByRole("dialog", { name: watchDialogName });
  await dialog.getByRole("checkbox", { exact: true, name: `Vybrat variantu ${a.sku}` }).check();
  await dialog.getByRole("checkbox", { exact: true, name: `Vybrat variantu ${b.sku}` }).check();
  await dialog.getByRole("button", { name: "Uložit hlídání" }).click();
  await dialog.waitFor({ state: "hidden" });
  const saved = decodeWatched(
    await page.evaluate((storageKey) => localStorage.getItem(storageKey), key),
  );
  assert.deepEqual(
    saved.map((item) => item.variantId),
    [a.id, b.id],
  );
  assert.equal(await page.evaluate(() => localStorage.getItem("akros-demo-favorites-v1")), null);
  await page.reload();
  await page.getByRole("button", { exact: true, name: "Upravit hlídání (2)" }).click();
  dialog = page.getByRole("dialog", { name: watchDialogName });
  assert.equal(
    await dialog
      .getByRole("checkbox", { exact: true, name: `Vybrat variantu ${a.sku}` })
      .isChecked(),
    true,
  );
  await page.keyboard.press("Escape");
  await page.setViewportSize({ height: 1000, width: 1920 });
  await page.getByRole("button", { exact: true, name: "Upravit hlídání (2)" }).click();
  dialog = page.getByRole("dialog", { name: watchDialogName });
  await dialog.getByRole("checkbox", { exact: true, name: `Vybrat variantu ${a.sku}` }).uncheck();
  await dialog.getByRole("checkbox", { exact: true, name: `Vybrat variantu ${b.sku}` }).uncheck();
  await dialog.getByRole("button", { name: "Uložit hlídání" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(
    decodeWatched(await page.evaluate((storageKey) => localStorage.getItem(storageKey), key)),
    [],
  );
  await page.getByRole("button", { exact: true, name: "Dotaz na produkt" }).click();
  dialog = page.getByRole("dialog", { name: "Dotaz na varianty" });
  await dialog.getByRole("checkbox", { exact: true, name: `Vybrat variantu ${a.sku}` }).check();
  await dialog.getByRole("checkbox", { exact: true, name: `Vybrat variantu ${b.sku}` }).check();
  await dialog.getByRole("button", { name: "Pokračovat k dotazu" }).click();
  await page.waitForURL("**/kontakty?**");
  await page.locator("#contact-subject").waitFor();
  assert.match(await page.locator("#contact-subject").inputValue(), /VRUTY/u);
  const message = await page.locator("#contact-message").inputValue();
  assert.ok(message.includes(a.sku) && message.includes(b.sku));
  const href = `/produkt/${product.slug}?${new URLSearchParams({ variantIds: [a.id, b.id].join(",") })}#product-variants`;
  await page.goto(`${base}${href}`);
  await page.locator("[data-shared-variant-selection]").waitFor();
  const rows = page.locator(".sf-variant-data-table tbody tr");
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  const text = await rows.allTextContents();
  assert.ok(text.some((row) => row.includes(a.sku)) && text.some((row) => row.includes(b.sku)));
  await page.getByRole("link", { exact: true, name: "Zobrazit všechny varianty" }).click();
  await page.waitForURL(`**/produkt/${product.slug}#product-variants`);
  assert.equal(await page.locator("[data-shared-variant-selection]").count(), 0);
  await page.goto(`${base}/produkt/${product.slug}?variantIds=not-in-catalog`);
  await page.getByText("Sdílené varianty již nejsou v katalogu.", { exact: true }).waitFor();
  assert.equal(await page.locator(".sf-variant-data-table").count(), 0);
  const standalone = products.find(
    (item) => item.detail.variants.length === 0 && item.priceMinor > 0,
  );
  assert.ok(standalone !== undefined);
  await page.goto(`${base}/produkt/${standalone.slug}?variantIds=not-in-catalog`);
  await page.getByText("Sdílené varianty již nejsou v katalogu.", { exact: true }).waitFor();
  assert.equal(await page.locator(".sf-purchase-form").count(), 0);
  assert.deepEqual(errors, []);
  process.stdout.write(
    "Product actions passed: watch selection/cancel/reload, prefilled questions and exact shared selection links.\n",
  );
} finally {
  await browser.close();
}
