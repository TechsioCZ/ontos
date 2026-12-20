/// <reference types="node" />
/// <reference lib="dom" />
/// <reference lib="esnext" />
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { Schema } from "effect";
import { chromium } from "playwright-core";

const base = process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3000/cs";
const Variant = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  id: Schema.String,
  imageSrc: Schema.optionalKey(Schema.String),
  minimumQuantity: Schema.Number,
  packageQuantity: Schema.optionalKey(Schema.Number),
  priceMinor: Schema.Number,
  sku: Schema.String,
  stockCount: Schema.Number,
});
const decodeCatalog = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      products: Schema.Array(
        Schema.Struct({
          detail: Schema.Struct({ variants: Schema.Array(Variant) }),
          slug: Schema.String,
        }),
      ),
    }),
  ),
);
const decodeSaved = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ variantId: Schema.String }))),
);
const decodeShared = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String })),
);
const previewSelector = ".sf-variant-preview";
const savedKeys = ["akros-demo-watched-variants-v1", "akros-demo-favorites-v1"];
const decodeCart = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.NullOr(
      Schema.Struct({
        lines: Schema.Array(Schema.Struct({ quantity: Schema.Number, variantId: Schema.String })),
      }),
    ),
  ),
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
const path = `${base}/produkt/${product.slug}`;
const browser = await chromium.launch(
  process.env.AKROS_CHROMIUM_PATH !== undefined && process.env.AKROS_CHROMIUM_PATH !== ""
    ? { executablePath: process.env.AKROS_CHROMIUM_PATH }
    : { channel: "chrome" },
);
try {
  const page = await browser.newPage({ viewport: { height: 1000, width: 1920 } });
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(120_000);
  /**
   * @param {string} id The variant added through the dialog.
   * @param {number} quantity The expected cart quantity.
   * @param {number} remaining The bounded persistence polling attempts.
   * @returns {Promise<void>} Once the persisted cart contains the requested line.
   */
  const waitForCartLine = async (id, quantity, remaining = 300) => {
    const cart = decodeCart(
      await page.evaluate(() => localStorage.getItem("akros-demo-cart-v3:AKROS-CZ") ?? "null"),
    );
    if (cart?.lines.some((line) => line.variantId === id && line.quantity === quantity) === true) {
      return;
    }
    assert.ok(remaining > 0, `Cart did not persist ${id} with quantity ${quantity}`);
    await setTimeout(100);
    await waitForCartLine(id, quantity, remaining - 1);
  };

  const readSavedVariants = async () => {
    const values = await page.evaluate(
      (keys) => keys.map((key) => localStorage.getItem(key)),
      savedKeys,
    );
    return values.map((value) => decodeSaved(value));
  };

  /** @type {string[]} */
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(message.type());
    }
  });
  await page.goto(path, { waitUntil: "domcontentloaded" });
  await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
  await page.evaluate(async () => await document.fonts.ready);
  const links = page.locator(".sf-variant-table__name [data-variant-detail-link]");
  const ids = await links.evaluateAll((items) =>
    items.map((item) => item.dataset.variantDetailLink),
  );
  const [a, b] = ids.map((id) => product.detail.variants.find((item) => item.id === id));
  assert.ok(a !== undefined);
  assert.ok(b !== undefined);
  const trigger = page.locator(`[data-variant-detail-link="${a.id}"]`);
  await trigger.hover();
  await page.locator(".sf-variant-preview img").waitFor();
  await page.mouse.move(0, 0);
  await page.locator(previewSelector).waitFor({ state: "hidden" });
  await trigger.focus();
  const tooltip = page.locator(previewSelector);
  await tooltip.waitFor();
  await tooltip.locator("img").waitFor();
  await page.keyboard.press("Escape");
  await tooltip.waitFor({ state: "hidden" });
  assert.equal(await trigger.evaluate((link) => document.activeElement === link), true);
  await trigger.click();
  process.stdout.write("Variant detail: preview opened; checking modal and direct actions.\n");
  const dialog = page.locator(".sf-variant-detail");
  const watch = dialog.locator(".sf-product-actions__watch");
  const buy = dialog.locator(".sf-purchase-form button:not(.sf-purchase-form__quantity-trigger)");
  await dialog.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("variantDetail"), a.id);
  await dialog.locator(".sf-variant-detail__description p").first().waitFor();
  assert.equal(await buy.isDisabled(), a.stockCount < a.minimumQuantity || a.priceMinor <= 0);
  await watch.click();
  await dialog.locator('.sf-product-actions__favorite[aria-pressed="false"]').click();
  assert.equal(await page.getByRole("dialog").count(), 1, "direct actions must not open a chooser");
  await page.goBack();
  await dialog.waitFor({ state: "hidden" });
  await page.locator(previewSelector).waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(
      (id) => document.activeElement?.matches(`[data-variant-detail-link="${id}"]`) === true,
      a.id,
    ),
    true,
  );
  await page.goForward();
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.locator(previewSelector).waitFor({ state: "hidden" });
  await trigger.click();
  await dialog.waitFor();
  await dialog.locator(".sf-variant-detail__close").click();
  await dialog.waitFor({ state: "hidden" });
  await page.locator(previewSelector).waitFor({ state: "hidden" });
  await page.locator(`[data-variant-detail-link="${b.id}"]`).click();
  await dialog.waitFor();
  assert.equal(await watch.getAttribute("aria-pressed"), "false");
  await watch.click();
  await dialog.locator('.sf-product-actions__favorite[aria-pressed="false"]').click();
  for (const saved of await readSavedVariants()) {
    assert.deepEqual(
      saved.map((item) => item.variantId).toSorted((left, right) => left.localeCompare(right)),
      [a.id, b.id].toSorted((left, right) => left.localeCompare(right)),
    );
  }
  assert.ok(b.stockCount >= b.minimumQuantity);
  assert.ok(b.priceMinor > 0);
  await buy.click();
  await waitForCartLine(b.id, b.minimumQuantity);
  await page.reload();
  process.stdout.write(
    "Variant detail: history and independent actions passed; checking reload and layouts.\n",
  );
  await dialog.waitFor();
  await dialog.locator('.sf-product-actions__watch[aria-pressed="true"]').waitFor();
  assert.equal(
    await dialog.locator(".sf-product-actions__favorite").getAttribute("aria-pressed"),
    "true",
  );
  await page.setViewportSize({ height: 1000, width: 1920 });
  process.stdout.write("Variant detail: checking sharing and questions.\n");
  await page.evaluate(() =>
    Object.defineProperty(navigator, "share", {
      configurable: true,
      /** @param {ShareData} value The browser share payload. */
      value: async (value) => {
        document.documentElement.dataset.akrosDetailShare = JSON.stringify(value);
      },
    }),
  );
  await dialog.locator(".sf-product-actions__share").click();
  const shared = decodeShared(
    await page.evaluate(() => document.documentElement.dataset.akrosDetailShare),
  );
  assert.equal(new URL(shared.url).searchParams.get("variantDetail"), b.id);
  assert.equal(await page.getByRole("dialog").count(), 1);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "share", { configurable: true, value: null });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        /** @param {string} value The copied link. */
        writeText: async (value) => {
          document.documentElement.dataset.akrosDetailCopy = value;
        },
      },
    });
  });
  /** @param {number} width The next viewport, checked sequentially. */
  const checkShareFallback = async (width) => {
    await page.setViewportSize({ height: width === 320 ? 480 : 900, width });
    await dialog.locator(".sf-product-actions__share").click();
    const copy = dialog.locator(".sf-share-content").getByRole("button").first();
    await copy.click();
    const usable = await copy.evaluate((element) => {
      const r = element.getBoundingClientRect();
      const visible = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return (
        r.left >= 0 &&
        r.right <= innerWidth &&
        r.top >= 0 &&
        r.bottom <= innerHeight &&
        (visible === element || element.contains(visible))
      );
    });
    assert.equal(usable, true, `share fallback ${width}`);
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.akrosDetailCopy),
      shared.url,
    );
    await dialog.locator(".sf-share-content").getByRole("button").last().click();
  };
  await checkShareFallback(1920);
  await checkShareFallback(390);
  await checkShareFallback(320);
  await page.setViewportSize({ height: 1000, width: 1920 });
  await dialog.locator(".sf-product-actions__question").click();
  await page.waitForURL("**/kontakty?**");
  assert.equal(new URL(page.url()).searchParams.get("variantIds"), b.id);
  assert.ok(await page.locator("#contact-message").inputValue());
  await page.goto(`${path}?variantIds=${a.id}%2C${b.id}&variantDetail=${a.id}`, {
    waitUntil: "domcontentloaded",
  });
  await dialog.waitFor();
  await dialog.locator('.sf-product-actions__watch[aria-pressed="true"]').click();
  await dialog.locator(".sf-product-actions__favorite").click();
  for (const saved of await readSavedVariants()) {
    assert.deepEqual(
      saved.map((item) => item.variantId),
      [b.id],
    );
  }
  await dialog.locator(".sf-variant-detail__close").click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(new URL(page.url()).searchParams.get("variantIds"), `${a.id},${b.id}`);
  assert.equal(await page.locator(".sf-variant-data-table tbody tr").count(), 2);
  const packageVariant = product.detail.variants.find(
    (item) =>
      item.id !== b.id &&
      // Sold in whole packages from the first one (the projected minimum is that package).
      item.packageQuantity !== undefined &&
      item.packageQuantity > 1 &&
      item.minimumQuantity === item.packageQuantity &&
      item.stockCount >= item.packageQuantity,
  );
  assert.ok(packageVariant !== undefined && packageVariant.packageQuantity !== undefined);
  await page.goto(`${path}?variantDetail=${packageVariant.id}`, { waitUntil: "domcontentloaded" });
  await dialog.waitFor();
  const quantityInput = dialog.getByRole("spinbutton");
  await quantityInput.fill(String(packageVariant.packageQuantity));
  await quantityInput.press("Tab");
  await buy.click();
  await waitForCartLine(packageVariant.id, packageVariant.packageQuantity);
  await page.goto(`${path}?variantDetail=not-in-this-product`, { waitUntil: "domcontentloaded" });
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.locator(".sf-purchase-form").count(), 0);
  const noContentProduct = products.find(
    (p) =>
      p.detail.variants.length > 1 &&
      p.detail.variants.some((v) => (v.description ?? "") === "" && (v.imageSrc ?? "") === ""),
  );
  assert.ok(noContentProduct !== undefined);
  const noContent = noContentProduct.detail.variants.find(
    (v) => (v.description ?? "") === "" && (v.imageSrc ?? "") === "",
  );
  assert.ok(noContent !== undefined);
  await page.route("**/_next/image?**", async (route) => {
    await route.fulfill({ body: Buffer.alloc(0), contentType: "image/png" });
  });
  await page.goto(`${base}/produkt/${noContentProduct.slug}?variantDetail=${noContent.id}`, {
    waitUntil: "domcontentloaded",
  });
  await dialog.locator(".sf-variant-detail__description").getByRole("heading").waitFor();
  await page.waitForFunction(() =>
    document
      .querySelector(".sf-variant-detail__image")
      ?.getAttribute("src")
      ?.includes("image-unavailable.svg"),
  );
  await page.waitForFunction(() =>
    [...document.images].some(
      (image) => image.matches(".sf-variant-detail__image") && image.naturalWidth > 0,
    ),
  );
  assert.deepEqual(errors, []);
  process.stdout.write(
    "Variant detail passed: keyboard preview, history/focus/reload, independent direct favorites/watch, share/fallback, selected question, missing data and invalid IDs.\n",
  );
} finally {
  await browser.close();
}
