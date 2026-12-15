/// <reference types="node" />
/// <reference lib="dom" />
/// <reference lib="esnext" />
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { Schema } from "effect";
import { chromium } from "playwright-core";
import { checkVariantFilterRecovery } from "./variant-filter-checks.mjs";

const base = process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3000/cs";
const Product = Schema.Struct({
  detail: Schema.Struct({
    variants: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        label: Schema.String,
        minimumQuantity: Schema.Number,
        sku: Schema.String,
        stockCount: Schema.Number,
      }),
    ),
  }),
  name: Schema.String,
  slug: Schema.String,
});
const decodeCatalog = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ products: Schema.Array(Product) })),
);
const decodeCart = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.NullOr(
      Schema.Struct({
        lines: Schema.Array(Schema.Struct({ quantity: Schema.Number, variantId: Schema.String })),
      }),
    ),
  ),
);
const completeRows = ".sf-variant-data-table[data-variant-rows-complete]";
const detailLink = "[data-variant-detail-link]";
const { products } = decodeCatalog(
  await readFile(
    new URL("../../src/catalog-import/generated/catalog.generated.json", import.meta.url),
    "utf-8",
  ),
);
const [largest] = products.toSorted((a, b) => b.detail.variants.length - a.detail.variants.length);
const standard = products.find(
  (item) => item.slug === "vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2",
);
assert.ok(standard !== undefined && largest !== undefined);
const browser = await chromium.launch(
  process.env.AKROS_CHROMIUM_PATH !== undefined && process.env.AKROS_CHROMIUM_PATH !== ""
    ? { executablePath: process.env.AKROS_CHROMIUM_PATH }
    : { channel: "chrome" },
);
/** @type {string[]} */
const errors = [];
try {
  /** @param {typeof Product.Type} product The catalog fixture checked in its own browser context. */
  const checkProduct = async (product) => {
    const context = await browser.newContext({
      reducedMotion: "reduce",
      viewport: { height: 1000, width: 1920 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(120_000);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error" && /hydrat/iu.test(message.text())) {
        errors.push(message.text());
      }
    });
    const url = `${base}/produkt/${product.slug}`;
    await page.goto(url, { waitUntil: "domcontentloaded" });
    const table = page.locator(".sf-variant-data-table__table");
    const rows = table.locator("tbody tr");
    const links = table.locator(detailLink);
    await page.locator(completeRows).waitFor();
    await links.last().waitFor();
    await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
    await page.evaluate(async () => await document.fonts.ready);
    assert.equal(await rows.count(), product.detail.variants.length);
    assert.equal(await page.getByRole("navigation", { name: "Stránkování variant" }).count(), 0);
    const ids = await links.evaluateAll((items) =>
      items.map((item) => {
        const id = item.dataset.variantDetailLink;
        if (id === undefined) {
          throw new Error("Variant detail link is missing its ID");
        }
        return id;
      }),
    );
    assert.deepEqual(
      ids.toSorted((left, right) => left.localeCompare(right)),
      product.detail.variants
        .map((item) => item.id)
        .toSorted((left, right) => left.localeCompare(right)),
    );
    const variantNames = await table.locator(".sf-variant-table__name").allTextContents();
    assert.ok(variantNames.every((name) => !name.includes(product.name)));
    /** @param {number} width The next viewport, checked in order. */
    const checkReachability = async (width) => {
      await page.setViewportSize({ height: 1000, width });
      await page.waitForFunction(
        (expectedWidth) =>
          window.innerWidth === expectedWidth && document.fonts.status === "loaded",
        width,
      );
      await table.locator("thead").scrollIntoViewIfNeeded();
      const tail = links.last();
      await tail.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await tail.focus();
      assert.equal(await tail.evaluate((element) => document.activeElement === element), true);
      await page.keyboard.press("Escape");
      const bounds = await tail.boundingBox();
      assert.ok(
        bounds !== null &&
          bounds.x >= 0 &&
          bounds.x + bounds.width <= width + 1 &&
          bounds.y >= 0 &&
          bounds.y + bounds.height <= 1001,
        `${width}px: last variant reachable`,
      );
    };
    await checkReachability(1920);
    await checkReachability(1440);
    await checkReachability(1280);
    await checkReachability(1024);
    await checkReachability(768);
    await checkReachability(767);
    await checkReachability(390);
    await checkReachability(320);

    await page.setViewportSize({ height: 1000, width: 1920 });
    const buyable = rows
      .filter({
        has: page.locator(
          ".sf-variant-table__order--minimum .sf-variant-table__buy-button:not(:disabled)",
        ),
      })
      .last();
    const variantId = await buyable.locator(detailLink).getAttribute("data-variant-detail-link");
    const variant = product.detail.variants.find((item) => item.id === variantId);
    assert.ok(variant !== undefined);
    const quantity = buyable.locator(".sf-variant-table__order--minimum input");
    const amount =
      variant.stockCount >= variant.minimumQuantity * 2
        ? variant.minimumQuantity * 2
        : variant.minimumQuantity;
    await quantity.scrollIntoViewIfNeeded();
    await quantity.fill(String(amount));
    await quantity.press("Tab");
    assert.equal(Number(await quantity.inputValue()), amount);
    await buyable
      .locator(".sf-variant-table__order--minimum .sf-variant-table__buy-button")
      .click();
    /**
     * @param {number} remaining The bounded persistence polling attempts.
     * @returns {Promise<void>} Once the purchased line is persisted.
     */
    const waitForCartLine = async (remaining = 300) => {
      const cart = decodeCart(
        await page.evaluate(() => localStorage.getItem("akros-demo-cart-v3") ?? "null"),
      );
      if (
        cart?.lines.some((line) => line.variantId === variant.id && line.quantity === amount) ===
        true
      ) {
        return;
      }
      assert.ok(remaining > 0, `Cart did not persist ${variant.id} with quantity ${amount}`);
      await setTimeout(100);
      await waitForCartLine(remaining - 1);
    };
    await waitForCartLine();

    const [firstId] = ids;
    const lastId = ids.at(-1);
    assert.ok(firstId !== undefined && lastId !== undefined);
    const lastVariant = product.detail.variants.find((item) => item.id === lastId);
    assert.ok(lastVariant !== undefined);
    await links.last().focus();
    await page.keyboard.press("Enter");
    const dialog = page.locator(".sf-variant-detail");
    await dialog.waitFor();
    assert.equal(await dialog.locator("[data-variant-detail-sku]").textContent(), lastVariant.sku);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(
      (id) => document.activeElement?.matches(`[data-variant-detail-link="${id}"]`) === true,
      lastId,
    );
    assert.equal(await rows.count(), ids.length);

    await checkVariantFilterRecovery(page, product);

    await page.setViewportSize({ height: 1000, width: 390 });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.locator(completeRows).waitFor();
    await links.last().waitFor();
    await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
    assert.equal(await rows.count(), ids.length);
    await quantity.scrollIntoViewIfNeeded();
    await quantity.fill(String(amount));
    await quantity.press("Tab");
    assert.equal(Number(await quantity.inputValue()), amount);

    /** @param {number} width The shared-link viewport, checked sequentially. */
    const checkSharedLinks = async (width) => {
      await page.setViewportSize({ height: 1000, width });
      const shared = new URL(url);
      shared.searchParams.set("variantIds", [firstId, lastId].join(","));
      await page.goto(shared.href, { waitUntil: "domcontentloaded" });
      await page.locator(completeRows).waitFor();
      await links.last().waitFor();
      const sharedIds = await links.evaluateAll((items) =>
        items.map((item) => item.dataset.variantDetailLink),
      );
      assert.deepEqual(
        sharedIds.toSorted((left, right) => {
          assert.ok(left !== undefined && right !== undefined);
          return left.localeCompare(right);
        }),
        [firstId, lastId].toSorted((left, right) => left.localeCompare(right)),
      );
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator(completeRows).waitFor();
      await links.last().waitFor();
      assert.equal(await rows.count(), 2);
      const searched = new URL(url);
      searched.searchParams.set("variant", lastVariant.sku);
      await page.goto(searched.href, { waitUntil: "domcontentloaded" });
      await page.locator(completeRows).waitFor();
      await links.first().waitFor();
      assert.equal(await rows.count(), 1);
      assert.equal(await links.first().getAttribute("data-variant-detail-link"), lastId);
    };
    await checkSharedLinks(1920);
    await checkSharedLinks(390);
    process.stdout.write(
      `Variant list: ${product.slug}, purchase, last-row reachability, filter recovery and shared links passed.\n`,
    );
    await context.close();
  };
  await checkProduct(standard);
  await checkProduct(largest);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
