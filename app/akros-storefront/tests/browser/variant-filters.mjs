/// <reference types="node" />
/// <reference lib="dom" />
/// <reference lib="esnext" />
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { chromium } from "playwright-core";
import { checkVariantFilterRecovery } from "./variant-filter-checks.mjs";

const base = process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3000/cs";
const Product = Schema.Struct({
  detail: Schema.Struct({ variants: Schema.Array(Schema.Struct({ id: Schema.String })) }),
  slug: Schema.String,
});
const decodeCatalog = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ products: Schema.Array(Product) })),
);
const { products } = decodeCatalog(
  await readFile(
    new URL("../../src/catalog-import/generated/catalog.generated.json", import.meta.url),
    "utf-8",
  ),
);
const largest = products.find(
  (p) => p.slug === "srouby-s-valcovou-hlavou-s-vnitrnim-sestihranem-din-912-a2",
);
assert.ok(largest !== undefined);
const sliderQuery = { selector: '[role="slider"]', valueAttribute: "aria-valuenow" };
/** @type {readonly (readonly [typeof Product.Type | undefined, readonly number[]])[]} */
const fixtures = [
  [largest, [1.6, 30, 3, 260]],
  [
    products.find((p) => p.slug === "plechy-brousene-povrch-k-240-s-folii-k-240-f-mat-1-4016"),
    [0.8, 2, 1000, 1250, 2000, 2500],
  ],
  [
    products.find((p) => p.slug === "trubky-ctvercove-brousene-s-folii-mat-1-4301"),
    [15, 60, 15, 60, 1.2, 2],
  ],
  [products.find((p) => p.slug === "trubky-kruhove-bezesve-mat-1-4404"), [4, 88.9, 0.5, 4.55]],
];
const browser = await chromium.launch(
  process.env.AKROS_CHROMIUM_PATH !== undefined && process.env.AKROS_CHROMIUM_PATH !== ""
    ? { executablePath: process.env.AKROS_CHROMIUM_PATH }
    : { channel: "chrome" },
);
try {
  const page = await browser.newPage({ viewport: { height: 1000, width: 1920 } });
  page.setDefaultNavigationTimeout(120_000);
  page.setDefaultTimeout(30_000);
  /** @type {string[]} */
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(message.type());
    }
  });
  /** @param {number} index The next fixture, visited only after the previous checks complete. */
  const checkFixtures = async (index = 0) => {
    const fixture = fixtures[index];
    if (fixture === undefined) {
      return;
    }
    const [product, bounds] = fixture;
    assert.ok(product !== undefined);
    await page.goto(`${base}/produkt/${product.slug}`, { waitUntil: "domcontentloaded" });
    await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
    const form = page.locator("form.sf-variant-purchase__filter-bar");
    await form.waitFor();
    const sliders = form.getByRole("slider");
    await sliders.first().waitFor();
    assert.deepEqual(
      await sliders.evaluateAll((items) =>
        items.map((item) => Number(item.getAttribute("aria-valuenow"))),
      ),
      bounds,
    );
    assert.equal(await form.getByRole("spinbutton").count(), bounds.length);
    assert.equal(await form.getByRole("checkbox").count(), 0);
    await checkFixtures(index + 1);
  };
  await checkFixtures();
  await page.goto(`${base}/produkt/${largest.slug}`, { waitUntil: "domcontentloaded" });
  await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
  const form = page.locator("form.sf-variant-purchase__filter-bar");
  const input = form.getByRole("spinbutton").nth(0);
  await input.fill("");
  assert.equal(await input.inputValue(), "");
  await input.pressSequentially("3,");
  assert.equal(await input.inputValue(), "3,");
  await input.pressSequentially("5");
  await page.waitForFunction(
    ({ selector, valueAttribute }) =>
      document.querySelector(selector)?.getAttribute(valueAttribute) === "3.5",
    sliderQuery,
  );
  assert.equal(await input.inputValue(), "3,5");
  assert.equal(await input.evaluate((element) => element === document.activeElement), true);
  await form.getByRole("button").click();
  await input.fill("");
  await input.pressSequentially("3.5");
  await page.waitForFunction(
    ({ selector, valueAttribute }) =>
      document.querySelector(selector)?.getAttribute(valueAttribute) === "3.5",
    sliderQuery,
  );
  await input.press("Tab");
  const blurredValue = await input.inputValue();
  assert.equal(Number(blurredValue.replace(",", ".")), 3.5);
  await form.getByRole("button").click();
  const slider = form.getByRole("slider").first();
  await slider.focus();
  await slider.press("ArrowRight");
  await page.waitForFunction(
    ({ selector, valueAttribute }) =>
      Number(document.querySelector(selector)?.getAttribute(valueAttribute)) > 1.6,
    sliderQuery,
  );
  assert.equal(await slider.evaluate((element) => element === document.activeElement), true);
  const keyboardValue = await input.inputValue();
  assert.ok(Number(keyboardValue.replace(",", ".")) > 1.6);
  await form.getByRole("button").click();
  const thumb = await slider.boundingBox();
  assert.ok(thumb);
  await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
  await page.mouse.down();
  await page.mouse.move(thumb.x + thumb.width / 2 + 20, thumb.y + thumb.height / 2, { steps: 4 });
  await page.mouse.up();
  const dragged = Number(await slider.getAttribute(sliderQuery.valueAttribute));
  assert.ok(dragged > 1.6, "pointer drag changes the lower bound");
  const pointerValue = await input.inputValue();
  assert.equal(Number(pointerValue.replace(",", ".")), dragged);
  await form.getByRole("button").click();
  await checkVariantFilterRecovery(page, largest.detail.variants.length, [4, 120]);
  assert.deepEqual(errors, []);
  process.stdout.write(
    "Variant filter input, keyboard/pointer slider and empty-result recovery passed.\n",
  );
} finally {
  await browser.close();
}
