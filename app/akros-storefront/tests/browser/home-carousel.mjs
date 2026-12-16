/// <reference types="node" />
import assert from "node:assert/strict";
import { Predicate, Schema } from "effect";

/**
 * The configured bridge owns the tab lifecycle and exposes a native Playwright page.
 * @typedef {Pick<import("playwright-core").BrowserContext, "close"> & {
 *   page: import("playwright-core").Page
 * }} SharedTab
 */
/**
 * @param {unknown} value The configured browser module's exported entrypoint.
 * @returns {value is (options: Pick<import("playwright-core").BrowserContextOptions, "reducedMotion" | "viewport">) => Promise<SharedTab>} Whether the bridge exports its callable tab factory.
 */
const isOpenTab = (value) => Predicate.isFunction(value);
const decodeClient = Schema.decodeUnknownSync(
  Schema.Struct({ openTab: Schema.declare(isOpenTab) }),
);
// Snap points, scrolling and pointer drags require a layout engine, not jsdom geometry shims.
// Shared browser client module (exports `openTab`); machine-specific, so it is configured, never hard-coded.
assert.ok(
  process.env.AKROS_SHARED_BROWSER_CLIENT !== undefined &&
    process.env.AKROS_SHARED_BROWSER_CLIENT !== "",
  "Set AKROS_SHARED_BROWSER_CLIENT to the shared browser client module (exports openTab)",
);
const { openTab } = decodeClient(await import(process.env.AKROS_SHARED_BROWSER_CLIENT));
const tab = await openTab({
  reducedMotion: "reduce",
  viewport: { height: 1000, width: 1440 },
});
try {
  const { page } = tab;
  const baseUrl = process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3070";
  await page.goto(new URL("/", baseUrl).href, {
    timeout: 120_000,
    waitUntil: "domcontentloaded",
  });
  const carousel = page.locator("[data-sf-home-carousel]");
  await carousel.locator('[data-part=item][data-index="0"][data-inview]').waitFor({
    timeout: 120_000,
  });
  const images = carousel.locator("img");
  const lastIndex = (await carousel.locator("[data-part=indicator]").count()) - 1;
  assert.ok(lastIndex >= 2, "The manual fixture needs at least three banners");
  /**
   * @param {number} index The expected active banner.
   * @returns {Promise<void>} Once the indicator becomes current.
   */
  const active = async (index) => {
    await carousel.locator(`[data-part=indicator][data-index="${index}"][data-current]`).waitFor();
  };
  /**
   * @param {number} index The banner to select.
   * @returns {Promise<void>} Once the selected banner becomes active.
   */
  const select = async (index) => {
    await carousel
      .getByRole("button", { exact: true, name: `Zobrazit banner ${index + 1}` })
      .click();
    await active(index);
  };
  await select(1);
  assert.equal(await carousel.locator("a").nth(0).getAttribute("tabindex"), "0");
  await page.keyboard.press("ArrowRight");
  await active(2);
  assert.equal(await carousel.locator("a").nth(0).getAttribute("tabindex"), "-1");
  assert.equal(await carousel.locator("a").nth(1).getAttribute("tabindex"), "0");
  await select(0);
  /**
   * @param {string} button The directional control to activate.
   * @param {number} index The expected banner after the click.
   * @returns {Promise<void>} Once the directional transition completes.
   */
  const navigate = async (button, index) => {
    await carousel.getByRole("button", { exact: true, name: button }).click();
    await active(index);
  };
  await navigate("Další banner", 1);
  await navigate("Předchozí banner", 0);
  await navigate("Předchozí banner", lastIndex);
  await navigate("Další banner", 0);
  await select(1);
  const image = images.nth(1);
  await image.scrollIntoViewIfNeeded();
  const bounds = await image.boundingBox();
  assert.ok(bounds !== null);
  const start = { x: bounds.x + bounds.width * 0.7, y: bounds.y + bounds.height / 2 };
  const originalUrl = page.url();
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x - bounds.width * 0.35, start.y, { steps: 12 });
  await page.mouse.up();
  assert.equal(page.url(), originalUrl, "dragging a linked banner must not follow its destination");
  process.stdout.write("PASS indicator/keyboard focus, next/previous/wrap, real pointer drag\n");
} finally {
  await tab.close();
}
