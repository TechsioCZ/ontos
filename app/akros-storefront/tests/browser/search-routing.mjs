/// <reference types="node" />
/// <reference lib="dom" />
/// <reference lib="esnext" />
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { chromium } from "playwright-core";

const base = process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3000";
// Storefront links carry the market prefix; unprefixed requests redirect into the Czech market.
const market = "/cs";
const Product = Schema.Struct({
  detail: Schema.Struct({
    variants: Schema.Array(
      Schema.Struct({ id: Schema.String, priceMinor: Schema.Number, sku: Schema.String }),
    ),
  }),
  name: Schema.String,
  slug: Schema.String,
});
const decodeCatalog = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ products: Schema.Array(Product) })),
);
const decodeRowIds = Schema.decodeUnknownSync(Schema.Array(Schema.String));
const { products } = decodeCatalog(
  await readFile(
    new URL("../../src/catalog-import/generated/catalog.generated.json", import.meta.url),
    "utf-8",
  ),
);
const fixtures = [
  {
    ids: ["item-9025"],
    sku: "10197200040300",
    slug: "matice-nytovaci-se-zapustnou-hlavou-an-1972-a2",
  },
  { ids: ["item-10997"], sku: "10908200100180", slug: "zavitove-vruty-an-9082-a2" },
  {
    ids: ["item-2238", "item-37855"],
    sku: "3dn31028000000025",
    slug: "dvojniply-typ-310-mat-1-4404",
  },
  {
    ids: ["item-33477", "item-37123"],
    sku: "3typts21000005030",
    slug: "tyce-ploche-tazene-za-studena-h-11-mat-1-4301",
  },
  {
    ids: ["item-4709"],
    sku: "10799700050025",
    slug: "vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2",
  },
];
/** @param {string} text The rendered text to compare. */
const normalize = (text) => text.replaceAll(/\s/gu, " ").trim();
/** @param {number} minor The catalog price in minor currency units. */
const price = (minor) =>
  normalize(
    new Intl.NumberFormat("cs-CZ", {
      currency: "CZK",
      minimumFractionDigits: 2,
      style: "currency",
    }).format(minor / 100),
  );
/** @param {import("playwright-core").Locator} locator The unique element whose rendered text is asserted. */
const renderedText = async (locator) => {
  await locator.waitFor({ state: "attached" });
  const texts = await locator.allInnerTexts();
  assert.equal(texts.length, 1, "Expected one rendered text element");
  const [text] = texts;
  assert.ok(text !== undefined);
  return text;
};
const browser = await chromium.launch(
  process.env.AKROS_CHROMIUM_PATH !== undefined && process.env.AKROS_CHROMIUM_PATH !== ""
    ? { executablePath: process.env.AKROS_CHROMIUM_PATH }
    : { channel: "chrome" },
);
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  /** @type {string[]} */
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && /hydrat/iu.test(message.text())) {
      errors.push(message.text());
    }
  });
  const search = page
    .locator("form[data-sf-hydrated]")
    .getByRole("combobox", { name: "Vyhledat v katalogu" });
  /** @param {readonly string[]} ids The exact expected variant rows. */
  const assertRows = async (ids) => {
    const rows = page.locator("[data-variant-detail-link]");
    await rows.first().waitFor();
    const rowIds = decodeRowIds(
      await rows.evaluateAll((links) => links.map((link) => link.dataset.variantDetailLink)),
    );
    assert.deepEqual(
      rowIds.toSorted((left, right) => left.localeCompare(right)),
      ids.toSorted((left, right) => left.localeCompare(right)),
    );
  };
  /**
   * @param {string | null} href The rendered product destination.
   * @param {(typeof fixtures)[number]} fixture The expected SKU routing identity.
   */
  const checkHref = (href, fixture) => {
    assert.ok(href !== null, "Product destination must have an href");
    const url = new URL(href, base);
    assert.equal(url.pathname, `${market}/produkt/${fixture.slug}`);
    if (fixture.ids.length === 1) {
      assert.equal(url.searchParams.get("variantIds"), fixture.ids[0]);
      assert.equal(url.searchParams.has("variant"), false);
    } else {
      assert.equal(url.searchParams.get("variant"), fixture.sku);
      assert.equal(url.searchParams.has("variantIds"), false);
    }
  };
  /**
   * @param {(typeof fixtures)[number]} fixture The SKU and variants exercised in sequence.
   * @param {number} width The current viewport width.
   */
  const checkFixture = async (fixture, width) => {
    const product = products.find((item) => item.slug === fixture.slug);
    assert.ok(product !== undefined, `Missing catalog fixture: ${fixture.slug}`);
    const variant = product.detail.variants.find((item) => item.id === fixture.ids[0]);
    assert.ok(variant !== undefined, `Missing catalog variant: ${fixture.ids[0]}`);
    const expectedPrice =
      fixture.ids.length === 1 ? price(variant.priceMinor) : "Cena dle varianty";
    await page.goto(`${base}${market}`, { waitUntil: "domcontentloaded" });
    await search.fill(fixture.sku);
    const option = page
      .getByRole("group", { exact: true, name: "Produkty" })
      .getByRole("option")
      .filter({ hasText: product.name });
    await option.waitFor();
    assert.equal(await option.count(), 1);
    assert.equal(normalize(await renderedText(option.locator("strong"))), expectedPrice);
    const href = await option.getAttribute("href");
    checkHref(href, fixture);
    if (width >= 1024) {
      const optionId = await option.getAttribute("id");
      /** @param {number} index The number of ArrowDown presses already sent. */
      const selectOption = async (index) => {
        if (index >= 12 || (await search.getAttribute("aria-activedescendant")) === optionId) {
          return;
        }
        await search.press("ArrowDown");
        await selectOption(index + 1);
      };
      await selectOption(0);
      assert.equal(await search.getAttribute("aria-activedescendant"), optionId);
      await search.press("Enter");
    } else {
      await option.click();
    }
    await page.waitForURL((url) => `${url.pathname}${url.search}${url.hash}` === href);
    await assertRows(fixture.ids);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator(".sf-product-actions__watch:not(:disabled)").waitFor();
    await assertRows(fixture.ids);
    await page.locator(`[data-variant-detail-link="${variant.id}"]`).click();
    const dialog = page.locator(".sf-variant-detail");
    await dialog.waitFor();
    assert.equal(new URL(page.url()).searchParams.get("variantDetail"), variant.id);
    assert.equal(await renderedText(dialog.locator("[data-variant-detail-sku]")), variant.sku);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await assertRows(fixture.ids);

    await page.goto(`${base}${market}`, { waitUntil: "domcontentloaded" });
    await search.fill(fixture.sku);
    await page.getByRole("link", { name: /Zobrazit všechny produkty/u }).click();
    await page.waitForURL(
      (url) =>
        url.pathname === `${market}/vyhledavani` && url.searchParams.get("q") === fixture.sku,
    );
    const selector = `.sf-catalog-product-card__image-link[href^="${market}/produkt/${fixture.slug}"]`;
    const resultLink = page.locator(selector);
    await resultLink.waitFor();
    const resultHref = await resultLink.getAttribute("href");
    checkHref(resultHref, fixture);
    const card = page.locator("article").filter({ has: page.locator(selector) });
    assert.equal(
      normalize(await renderedText(card.locator("[data-sf-product-price]"))),
      expectedPrice,
    );
    await resultLink.click();
    await page.waitForURL((url) => `${url.pathname}${url.search}${url.hash}` === resultHref);
    await assertRows(fixture.ids);
  };
  /**
   * @param {number} width The current viewport width.
   * @param {number} index The next fixture to exercise after the previous one completes.
   */
  const checkFixtures = async (width, index = 0) => {
    const fixture = fixtures[index];
    if (fixture === undefined) {
      return;
    }
    await checkFixture(fixture, width);
    await checkFixtures(width, index + 1);
  };
  /** @param {number} width The viewport to exercise before advancing to the next one. */
  const checkViewport = async (width) => {
    await page.setViewportSize({ height: 1000, width });
    await checkFixtures(width);
    process.stdout.write(
      `Search routing passed ${width}px: exact and prefix-colliding SKUs, duplicate SKUs, prices, results, reload and modal identity.\n`,
    );
  };
  await checkViewport(1920);
  await checkViewport(1024);
  await checkViewport(390);
  await checkViewport(320);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
