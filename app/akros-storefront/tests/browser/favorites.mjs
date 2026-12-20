/// <reference types="node" />
/// <reference lib="dom" />
/// <reference lib="esnext" />
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { chromium } from "playwright-core";

const base = process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3000/cs";
const key = "akros-demo-favorites-v1";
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
const decodeSaved = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ productId: Schema.String, variantId: Schema.NullOr(Schema.String) }),
    ),
  ),
);
const decodeShared = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String })),
);
const catalog = decodeCatalog(
  await readFile(
    new URL("../../src/catalog-import/generated/catalog.generated.json", import.meta.url),
    "utf-8",
  ),
);
const product = catalog.products.find(
  (item) => item.slug === "vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2",
);
const [largest] = catalog.products.toSorted(
  (a, b) => b.detail.variants.length - a.detail.variants.length,
);
const standalone = catalog.products.find(
  (item) => item.detail.variants.length === 0 && item.priceMinor > 0,
);
assert.ok(product !== undefined);
assert.ok(largest !== undefined);
assert.ok(standalone !== undefined);
const [a, b] = product.detail.variants;
assert.ok(a !== undefined);
assert.ok(b !== undefined);
const browser = await chromium.launch(
  process.env.AKROS_CHROMIUM_PATH !== undefined && process.env.AKROS_CHROMIUM_PATH !== ""
    ? { executablePath: process.env.AKROS_CHROMIUM_PATH }
    : { channel: "chrome" },
);
try {
  const context = await browser.newContext({ viewport: { height: 1000, width: 1920 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(120_000);
  /** @type {string[]} */
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  const confirmSelector = ".sf-favorites-total ~ button";
  const shareButtons = page.locator(".sf-share-content").getByRole("button");
  const favoriteTrigger = ".sf-product-detail__favorite";
  const read = async () =>
    decodeSaved(await page.evaluate((storageKey) => localStorage.getItem(storageKey) ?? "[]", key));
  /** @param {typeof Product.Type} item The product whose variants are opened. */
  const open = async (item = product) => {
    await page.goto(`${base}/produkt/${item.slug}`, { waitUntil: "domcontentloaded" });
    await page.locator(favoriteTrigger).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("tbody tr").first().waitFor();
    return dialog;
  };
  let dialog = await open();
  assert.equal(await dialog.locator("tbody tr").count(), product.detail.variants.length);
  assert.equal(
    await dialog
      .locator('tbody input[type="checkbox"]')
      .evaluateAll((inputs) => inputs.every((input) => !input.hasAttribute("disabled"))),
    true,
    "all variants, including out-of-stock ones, can be saved",
  );
  assert.equal(await dialog.locator('span[tabindex="-1"]:focus').count(), 1);
  await dialog.locator("tbody").getByRole("checkbox").nth(0).check();
  assert.deepEqual(await read(), [], "draft must not write before save");
  const search = dialog.locator("form input");
  const bulk = dialog.locator(".sf-favorites-selection").getByRole("checkbox");
  const visible = dialog.locator("tbody").getByRole("checkbox");
  await search.fill(b.sku);
  await bulk.click();
  assert.equal(await bulk.isChecked(), true);
  assert.equal(await visible.isChecked(), true);
  await bulk.click();
  assert.equal(await visible.isChecked(), false);
  await search.fill("");
  assert.equal(await visible.nth(0).isChecked(), true);
  assert.equal(await visible.nth(1).isChecked(), false);
  await search.fill(b.sku);
  await bulk.click();
  await search.fill("this-query-has-no-variant");
  assert.equal(await visible.count(), 0);
  assert.equal(await bulk.isDisabled(), true);
  await search.fill(b.sku);
  await dialog.locator(confirmSelector).last().click();
  await page.waitForFunction(() => !document.querySelector(".sf-favorites-dialog"));
  const selected = await read();
  assert.deepEqual(
    selected
      .map((item) => item.variantId)
      .toSorted((left, right) => (left ?? "").localeCompare(right ?? "")),
    [a.id, b.id].toSorted((left, right) => left.localeCompare(right)),
  );
  await page.waitForFunction(
    (selector) => document.activeElement?.matches(selector),
    favoriteTrigger,
  );
  process.stdout.write(
    "Favorites: draft, filtered bulk selection, persistence and return focus passed.\n",
  );

  dialog = await open();
  assert.equal(await dialog.locator("tbody").getByRole("checkbox").nth(0).isChecked(), true);
  await dialog.locator("tbody").getByRole("checkbox").nth(0).uncheck();
  await page.keyboard.press("Escape");
  const afterEscape = await read();
  assert.equal(afterEscape.length, 2, "Escape discards draft");
  await page.goto(`${base}/oblibene`);
  await page.locator("[data-account-products] article").first().waitFor();
  assert.equal(await page.locator("[data-account-products] article").count(), 2);
  const firstHref = await page
    .locator("[data-account-products] .sf-product-card__name-link")
    .first()
    .getAttribute("href");
  assert.ok(firstHref !== null);
  assert.equal(new URL(firstHref, base).searchParams.get("variantIds"), a.id);
  await page.locator("[data-account-products] .sf-product-card__favorite").first().click();
  const afterRemoval = await read();
  assert.equal(afterRemoval.length, 1);
  await page.locator("[data-account-products] .sf-product-card__favorite").click();
  await page.locator("[data-favorites-empty]").waitFor();
  assert.deepEqual(await read(), []);

  dialog = await open();
  await dialog.locator("tbody").getByRole("checkbox").nth(0).check();
  await page.evaluate(() => {
    const original = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem");
    if (original === undefined) {
      throw new TypeError("Storage.setItem descriptor is missing");
    }
    const setLocalItem = localStorage.setItem.bind(localStorage);
    const setSessionItem = sessionStorage.setItem.bind(sessionStorage);
    /**
     * @param {string} storageKey The key being persisted.
     * @param {string} value The serialized storage value.
     * @this {Storage} The browser storage instance being called.
     */
    const setItem = function setItem(storageKey, value) {
      if (storageKey === "akros-demo-favorites-v1") {
        throw new DOMException("Blocked", "QuotaExceededError");
      }
      if (this === sessionStorage) {
        setSessionItem(storageKey, value);
      } else {
        setLocalItem(storageKey, value);
      }
    };
    Object.defineProperty(Storage.prototype, "setItem", { ...original, value: setItem });
    window.addEventListener(
      "akros-restore-storage",
      () => {
        Object.defineProperty(Storage.prototype, "setItem", original);
      },
      { once: true },
    );
  });
  await dialog.locator(confirmSelector).last().click();
  await dialog.getByRole("alert").waitFor();
  assert.deepEqual(await read(), []);
  assert.equal(await dialog.isVisible(), true);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("akros-restore-storage"));
  });
  await dialog.locator(confirmSelector).last().click();
  await page.waitForFunction(() => !document.querySelector(".sf-favorites-dialog"));

  await page.goto(`${base}/produkt/${standalone.slug}`);
  await page.locator(favoriteTrigger).click();
  const withStandalone = await read();
  assert.equal(
    withStandalone.some((item) => item.productId === standalone.id && item.variantId === null),
    true,
  );
  dialog = await open();
  await dialog.locator("tbody").getByRole("checkbox").nth(0).uncheck();
  await dialog.locator(confirmSelector).last().click();
  const withoutVariant = await read();
  assert.deepEqual(
    withoutVariant.map((item) => item.productId),
    [standalone.id],
  );
  process.stdout.write(
    "Favorites: reload, cancellation, real list, removal, storage error and independent product states passed.\n",
  );

  const endpoint = `**/api/ontos/product-variants/${product.slug}`;
  await page.route(
    endpoint,
    async (route) => await route.fulfill({ body: "unavailable", status: 503 }),
  );
  await page.goto(`${base}/produkt/${product.slug}`);
  await page.locator(favoriteTrigger).click();
  dialog = page.getByRole("dialog");
  await dialog.getByRole("alert").waitFor();
  await page.unroute(endpoint);
  await dialog.getByRole("alert").getByRole("button").click();
  await dialog.locator("tbody tr").first().waitFor();
  await page.keyboard.press("Escape");

  /** @param {typeof Product.Type} item The product checked sequentially for focus trapping. */
  const checkKeyboard = async (item) => {
    const keyboardDialog = await open(item);
    assert.equal(await keyboardDialog.locator("tbody tr").count(), item.detail.variants.length);
    await page.keyboard.press("Tab");
    assert.equal(
      await keyboardDialog.evaluate((root) => root.contains(document.activeElement)),
      true,
    );
    await page.keyboard.press("Shift+Tab");
    assert.equal(
      await keyboardDialog.evaluate((root) => root.contains(document.activeElement)),
      true,
    );
    await page.keyboard.press("Escape");
  };
  await checkKeyboard(product);
  await checkKeyboard(largest);
  process.stdout.write(
    `Favorites: keyboard and full ${largest.detail.variants.length}-variant group passed.\n`,
  );

  await page.goto(base);
  await page.locator(".sf-product-card__favorite").first().click();
  await page.getByRole("dialog").locator("tbody tr").first().waitFor();
  await page.keyboard.press("Escape");
  const unavailable = await page.request.get(
    `${new URL(base).origin}/api/ontos/product-variants/this-product-does-not-exist`,
  );
  assert.equal(unavailable.status(), 404);

  await page.setViewportSize({ height: 900, width: 390 });
  await page.goto(`${base}/produkt/${product.slug}?variant=${a.sku}`);
  const sharedUrl = `${base}/produkt/${product.slug}?${new URLSearchParams({ variantIds: [a.id, b.id].join(",") })}#product-variants`;
  const shareSelection = async () => {
    await page.locator(".sf-product-actions__share").click();
    const selectionDialog = page.getByRole("dialog");
    await selectionDialog.locator("tbody").getByRole("checkbox").nth(0).check();
    await selectionDialog.locator("tbody").getByRole("checkbox").nth(1).check();
    await selectionDialog.locator(confirmSelector).last().click();
    await selectionDialog.waitFor({ state: "hidden" });
  };
  await page.evaluate(() => {
    Object.defineProperty(navigator, "share", {
      configurable: true,
      /** @param {ShareData} data The native share request. */
      value: async (data) => {
        document.documentElement.dataset.akrosFavoritesShare = JSON.stringify(data);
      },
    });
  });
  await shareSelection();
  const shared = decodeShared(
    await page.evaluate(() => document.documentElement.dataset.akrosFavoritesShare),
  );
  assert.equal(shared.url, sharedUrl);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: async () => {
        throw new DOMException("Cancelled", "AbortError");
      },
    });
  });
  await shareSelection();
  assert.equal(await shareButtons.first().count(), 0);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "share", { configurable: true, value: null });
  });
  await shareSelection();
  await shareButtons.first().waitFor();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new DOMException("Denied", "NotAllowedError");
        },
      },
    });
  });
  await shareButtons.first().click();
  assert.equal(await page.locator(".sf-share-content input[readonly]").inputValue(), sharedUrl);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        /** @param {string} text The copied share link. */
        writeText: async (text) => {
          document.documentElement.dataset.akrosFavoritesCopy = text;
        },
      },
    });
  });
  await shareButtons.first().click();
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.akrosFavoritesCopy),
    sharedUrl,
  );
  await shareButtons.last().click();
  await page.evaluate(() => {
    window.print = () => {
      document.documentElement.dataset.akrosFavoritesPrint = "true";
    };
  });
  await page.locator(".sf-product-actions__print").click();
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.akrosFavoritesPrint),
    "true",
  );
  assert.equal(await page.locator(".sf-print-sheet").isVisible(), false);
  await page.emulateMedia({ media: "print" });
  assert.equal(await page.locator(".sf-print-sheet").isVisible(), true);
  assert.equal(await page.locator(".sf-header").isVisible(), false);
  assert.equal(await page.locator(".sf-sidebar").isVisible(), false);
  assert.equal(await page.locator(".sf-footer").isVisible(), false);
  assert.equal(await page.locator(".sf-product-detail").isVisible(), false);
  assert.equal(await page.locator(".sf-print-sheet tbody").count(), 0);
  await page.waitForFunction(() => {
    const image = [...document.images].find((item) => item.matches(".sf-print-sheet img"));
    return image !== undefined && image.complete && image.naturalWidth > 0;
  });
  assert.deepEqual(errors, [], "no browser exceptions");
  process.stdout.write(
    "Share: native, cancel, copy/manual fallback passed. Print action and screen/print visibility passed.\n",
  );
} finally {
  await browser.close();
}
