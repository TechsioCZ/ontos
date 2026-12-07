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
  detail: Schema.Struct({ variants: Schema.Array(Schema.Struct({ label: Schema.String })) }),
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
const [largest] = products.toSorted((a, b) => b.detail.variants.length - a.detail.variants.length);
assert.ok(largest !== undefined);
const wallThicknessLabel = "Tloušťka stěny (mm)";
const resetLabel = "Obnovit filtry";
const sliderQuery = { selector: '[role="slider"]', valueAttribute: "aria-valuenow" };
/** @type {readonly (readonly [typeof Product.Type | undefined, string])[]} */
const fixtures = [
  [largest, "Průměr (mm)"],
  [
    products.find((p) => p.slug.startsWith("plechy-brousene-") && p.detail.variants.length > 4),
    "Tloušťka (mm)",
  ],
  [
    products.find((p) => p.slug.startsWith("trubky-ctvercove-") && p.detail.variants.length > 4),
    wallThicknessLabel,
  ],
  [
    products.find(
      (p) =>
        p.slug.startsWith("trubky-") &&
        !/ctvercov|obdelnikov/u.test(p.slug) &&
        p.detail.variants.length > 4,
    ),
    wallThicknessLabel,
  ],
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
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && /hydrat/iu.test(message.text())) {
      errors.push(message.text());
    }
  });
  /** @param {number} index The next fixture, visited only after the previous checks complete. */
  const checkFixtures = async (index = 0) => {
    const fixture = fixtures[index];
    if (fixture === undefined) {
      return;
    }
    const [product, expectedLabel] = fixture;
    assert.ok(product !== undefined);
    await page.goto(`${base}/produkt/${product.slug}`, { waitUntil: "domcontentloaded" });
    await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
    const form = page.getByRole("form", { name: "Filtrování variant" });
    await form.waitFor();
    assert.equal(
      await form.getByRole("spinbutton", { name: `Minimum – ${expectedLabel}` }).count(),
      1,
    );
    const labels = await form
      .getByRole("spinbutton", { name: /^Minimum/u })
      .evaluateAll((inputs) => inputs.map((input) => input.getAttribute("aria-label")));
    assert.equal(await form.getByRole("checkbox").count(), 0);
    assert.equal(await form.getByRole("spinbutton", { name: /Cena/u }).count(), 0);
    if (product !== largest) {
      assert.ok(labels.every((label) => label !== null && !label.includes("Minimum – Průměr")));
    }
    await checkFixtures(index + 1);
  };
  await checkFixtures();
  await page.goto(`${base}/produkt/${largest.slug}`, { waitUntil: "domcontentloaded" });
  await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
  const form = page.getByRole("form", { name: "Filtrování variant" });
  const input = form.getByRole("spinbutton", { name: "Minimum – Průměr (mm)" });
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
  await form.getByRole("button", { name: resetLabel }).click();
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
  await form.getByRole("button", { name: resetLabel }).click();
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
  await form.getByRole("button", { name: resetLabel }).click();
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
  await form.getByRole("button", { name: resetLabel }).click();
  await checkVariantFilterRecovery(page, largest);
  assert.deepEqual(errors, []);
  process.stdout.write(
    "Variant filter input, keyboard/pointer slider and empty-result recovery passed.\n",
  );
} finally {
  await browser.close();
}
