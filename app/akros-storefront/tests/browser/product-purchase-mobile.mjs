/// <reference types="node" />
/// <reference lib="dom" />
/// <reference lib="esnext" />
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { chromium } from "playwright-core";

const base = process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3000/cs";
const decodeCatalog = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      products: Schema.Array(Schema.Struct({ slug: Schema.String })),
    }),
  ),
);
const { products } = decodeCatalog(
  await readFile(
    new URL("../../src/catalog-import/generated/catalog.generated.json", import.meta.url),
    "utf-8",
  ),
);
const slug = "srouby-kaliskove-becher-an-500-a4";
assert.ok(products.some((item) => item.slug === slug));
const browser = await chromium.launch(
  process.env.AKROS_CHROMIUM_PATH !== undefined && process.env.AKROS_CHROMIUM_PATH !== ""
    ? { executablePath: process.env.AKROS_CHROMIUM_PATH }
    : { channel: "chrome" },
);
/** @type {string[]} */
const errors = [];
try {
  const page = await browser.newPage({ viewport: { height: 900, width: 1920 } });
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(120_000);
  page.on("pageerror", (error) => errors.push(error.name));
  await page.goto(`${base}/produkt/${slug}`, { waitUntil: "domcontentloaded" });
  await page.locator(".sf-variant-table__order--package").first().waitFor();
  /** @param {number} width The next viewport, checked sequentially. */
  const layoutAt = async (width) => {
    await page.setViewportSize({ height: 900, width });
    await page.waitForFunction((expected) => window.innerWidth === expected, width);
    return await page.evaluate(() => {
      const root = document.querySelector(".sf-variant-table__order--package");
      const control = root?.querySelector(".sf-variant-table__quantity-control");
      const button = root?.querySelector(".sf-variant-table__buy-button--package");
      if (!root || !control || !button) {
        throw new Error("Missing packaged purchase control");
      }
      return {
        buttonWidth: button.getBoundingClientRect().width,
        controlDisplay: getComputedStyle(control).display,
        controlWidth: control.getBoundingClientRect().width,
        rootWidth: root.getBoundingClientRect().width,
      };
    });
  };
  const mobile = await layoutAt(390);
  assert.equal(mobile.controlDisplay, "none", "the package stepper is hidden on mobile");
  assert.equal(mobile.controlWidth, 0, "the hidden package stepper takes no space");
  assert.ok(
    Math.abs(mobile.buttonWidth - mobile.rootWidth) <= 1,
    `mobile package button spans the box: ${JSON.stringify(mobile)}`,
  );
  /** @param {number} width Checked viewport width. */
  const assertWideLayout = async (width) => {
    const layout = await layoutAt(width);
    assert.notEqual(layout.controlDisplay, "none", `package stepper stays visible at ${width}px`);
    assert.ok(layout.controlWidth > 0, `package stepper keeps its width at ${width}px`);
    assert.ok(
      layout.buttonWidth < layout.rootWidth,
      `package stepper and button share the row at ${width}px: ${JSON.stringify(layout)}`,
    );
  };
  await assertWideLayout(768);
  await assertWideLayout(1920);
  assert.deepEqual(errors, []);
  process.stdout.write(
    "Product purchase mobile passed: package stepper hidden and full-width button at 390px; tablet/desktop unchanged.\n",
  );
} finally {
  await browser.close();
}
