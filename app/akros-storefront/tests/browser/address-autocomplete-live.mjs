/// <reference types="node" />
import assert from "node:assert/strict";
import { stdout } from "node:process";
import { Schema } from "effect";
import { chromium } from "playwright-core";

const isAddressResponse = Schema.is(Schema.Struct({ suggestions: Schema.Array(Schema.Unknown) }));
const isTargetAddress = Schema.is(
  Schema.Struct({
    address: Schema.Struct({
      city: Schema.Literal("Brno"),
      countryCode: Schema.Literal("CZ"),
      houseNumber: Schema.Literal("8"),
    }),
  }),
);
const isSelectableAddress = Schema.is(
  Schema.Struct({
    address: Schema.Struct({
      city: Schema.String,
      houseNumber: Schema.String,
      line1: Schema.optionalKey(Schema.String),
      orientationNumber: Schema.optionalKey(Schema.String),
      postalCode: Schema.String,
      street: Schema.String,
    }),
  }),
);

// Manual integration proof: use the live catalog, quote and shipping methods, never an old demo draft.
// Adds to a fresh browser cart only; it never submits an order or creates an account.
const base = new URL(process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3000");
const browser = await chromium.launch(
  process.env.AKROS_CHROMIUM_PATH !== undefined && process.env.AKROS_CHROMIUM_PATH !== ""
    ? { executablePath: process.env.AKROS_CHROMIUM_PATH }
    : { channel: "chrome" },
);
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(120_000);
  await page.goto(new URL("/cs", base).href, { waitUntil: "domcontentloaded" });
  await page.locator(".sf-catalog-product-card__image-link").first().click();
  // At least one in-stock, priced item is required on the first featured product.
  const available = page.locator(
    ".sf-variant-table__buy-button:enabled, .sf-purchase-form button:enabled:not(.sf-purchase-form__quantity-trigger)",
  );
  await available.first().click();
  await page.locator("[data-sf-cart-notification] a[href$='/kosik']").waitFor();
  await page.goto(new URL("/cs/kosik", base).href, { waitUntil: "domcontentloaded" });
  await page.locator('[aria-labelledby="checkout-choice"] button[data-sf-checkout-action]').click();
  await page.locator('[data-sf-checkout-method="delivery"]:has(input[value="PPL"])').click();
  await page
    .locator('[data-sf-checkout-method="payment"]:has(input[value="BANK_TRANSFER_ADVANCE"])')
    .click();
  await page.locator('form:has([data-sf-checkout-methods]) button[type="submit"]').click();
  const street = page.locator('[data-address-field="billing-street"] input[role="combobox"]');
  await street.waitFor();
  /** @param {number} width The viewport width checked before moving to the next viewport. */
  const checkViewport = async (width) => {
    await page.setViewportSize({ height: 1000, width });
    const query = width === 1920 ? "Bakalovo nábřeží Brno" : "Bakalovo nábřeží";
    const responsePromise = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/address-suggestions" &&
        new URL(response.url()).searchParams.get("q") === query,
    );
    await street.fill(query);
    const response = await responsePromise;
    assert.equal(response.status(), 200);
    assert.equal(new URL(response.url()).searchParams.get("limit"), "20");
    /** @type {unknown} */
    const result = await response.json();
    assert.ok(isAddressResponse(result), "The live provider must return address suggestions");
    const suggestion = result.suggestions.find((item) => {
      assert.notEqual(item, null, "The live provider must not return a null suggestion");
      return isTargetAddress(item);
    });
    assert.ok(suggestion !== undefined, "The live provider must return Bakalovo nábřeží 8, Brno");
    assert.ok(isSelectableAddress(suggestion), "The matching address must be selectable");
    await page.getByRole("option").nth(result.suggestions.indexOf(suggestion)).click();
    const line = suggestion.address.line1?.trim() ?? "";
    const number = [suggestion.address.houseNumber, suggestion.address.orientationNumber]
      .filter(Boolean)
      .join("/");
    assert.equal(
      await street.inputValue(),
      line === "" ? `${suggestion.address.street} ${number}` : line,
    );
    assert.equal(await page.locator("#billing-city").inputValue(), suggestion.address.city);
    assert.equal(
      await page.locator("#billing-postalCode").inputValue(),
      suggestion.address.postalCode,
    );
  };
  await checkViewport(1920);
  await checkViewport(390);
  stdout.write(
    "Live address provider and checkout completion passed with no interception or order submission.\n",
  );
} finally {
  await browser.close();
}
