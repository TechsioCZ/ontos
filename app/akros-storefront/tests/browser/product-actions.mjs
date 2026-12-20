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
  id: Schema.String,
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
assert.ok(a !== undefined);
assert.ok(b !== undefined);
const key = "akros-demo-watched-variants-v1";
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
  const dialog = page.getByRole("dialog");
  const confirmSelection = dialog.locator(".sf-favorites-total ~ button").last();
  const watch = page.locator(".sf-product-actions__watch");
  const selection = page.locator("[data-shared-variant-selection]");
  page.on("pageerror", (error) => errors.push(error.name));
  await page.goto(`${base}/produkt/${product.slug}`, { waitUntil: "domcontentloaded" });
  await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
  await watch.click();
  await dialog.locator("tbody tr").first().waitFor();
  assert.equal(await dialog.locator("tbody tr").count(), product.detail.variants.length);
  await dialog.locator("tbody").getByRole("checkbox").nth(0).check();
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate((storageKey) => localStorage.getItem(storageKey), key), null);
  await watch.click();
  await dialog.locator("tbody").getByRole("checkbox").nth(0).check();
  await dialog.locator("tbody").getByRole("checkbox").nth(1).check();
  await confirmSelection.click();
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
  await watch.click();

  assert.equal(await dialog.locator("tbody").getByRole("checkbox").nth(0).isChecked(), true);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ height: 1000, width: 1920 });
  await watch.click();
  await dialog.locator("tbody").getByRole("checkbox").nth(0).uncheck();
  await dialog.locator("tbody").getByRole("checkbox").nth(1).uncheck();
  await confirmSelection.click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(
    decodeWatched(await page.evaluate((storageKey) => localStorage.getItem(storageKey), key)),
    [],
  );
  await page.locator(".sf-product-actions__question").click();

  await dialog.locator("tbody").getByRole("checkbox").nth(0).check();
  await dialog.locator("tbody").getByRole("checkbox").nth(1).check();
  await confirmSelection.click();
  await page.waitForURL("**/kontakty?**");
  await page.locator("#contact-subject").waitFor();
  const query = new URL(page.url()).searchParams;
  assert.equal(query.get("productId"), product.id);
  assert.equal(query.get("variantIds"), [a.id, b.id].join(","));
  assert.ok(await page.locator("#contact-subject").inputValue());
  assert.ok(await page.locator("#contact-message").inputValue());
  const href = `/produkt/${product.slug}?${new URLSearchParams({ variantIds: [a.id, b.id].join(",") })}#product-variants`;
  await page.goto(`${base}${href}`);
  await selection.waitFor();
  const rows = page.locator(".sf-variant-data-table tbody tr");
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  assert.deepEqual(
    await rows
      .locator("[data-variant-detail-link]")
      .evaluateAll((links) => links.map((link) => link.dataset.variantDetailLink)),
    [a.id, b.id],
  );
  await selection.getByRole("link").click();
  await page.waitForURL(`**/produkt/${product.slug}#product-variants`);
  assert.equal(await selection.count(), 0);
  await page.goto(`${base}/produkt/${product.slug}?variantIds=not-in-catalog`);
  await selection.getByRole("link").waitFor();
  assert.equal(await page.locator(".sf-variant-data-table").count(), 0);
  const standalone = products.find(
    (item) => item.detail.variants.length === 0 && item.priceMinor > 0,
  );
  assert.ok(standalone !== undefined);
  await page.goto(`${base}/produkt/${standalone.slug}?variantIds=not-in-catalog`);
  await selection.getByRole("link").waitFor();
  assert.equal(await page.locator(".sf-purchase-form").count(), 0);
  assert.deepEqual(errors, []);
  process.stdout.write(
    "Product actions passed: watch selection/cancel/reload, prefilled questions and exact shared selection links.\n",
  );
} finally {
  await browser.close();
}
