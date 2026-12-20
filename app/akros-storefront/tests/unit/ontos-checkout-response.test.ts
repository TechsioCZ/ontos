import { Predicate } from "effect";
import { describe, expect, it } from "@rstest/core";
import {
  CheckoutStockError,
  CheckoutRejectionError,
  CheckoutPriceError,
  CheckoutTermsError,
  checkoutSaveError,
  readCheckoutQuote,
  readOrderResponse,
} from "@/ontos/checkout-response";
import { cs } from "@/i18n/cs";
import { en } from "@/i18n/en";
import { sk } from "@/i18n/sk";

const valid = {
  orderId: "e12a77c6-c624-46bf-88fe-13d8c386e099",
  orderNumber: "OBJ-2026-0020",
  outcome: "PLACED",
  totalMinor: 12_100,
  totalVatMinor: 2100,
};
const readOrderError = async (response: Response) => {
  try {
    await readOrderResponse(response);
  } catch (error) {
    if (Predicate.isError(error)) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected the checkout response to reject");
};

const reject = (code: string, message = "Owner text") =>
  readOrderResponse(
    Response.json({ issues: [{ code, message }] }, { status: 409 }),
    en.checkout.errors,
  );

describe("connected checkout response boundary", () => {
  it("returns a definitive VAT field refusal, not an uncertain submission", async () => {
    const error = await readOrderError(
      Response.json({ issues: [{ code: "INVALID_VAT_ID" }] }, { status: 409 }),
    );
    expect(error).toBeInstanceOf(CheckoutRejectionError);
    expect(error).toMatchObject({ field: "vatId", message: cs.checkout.errors.invalidVatId });
  });
  it.each([
    [503, { error: "unavailable" }],
    [422, { message: "English error" }],
    [200, null],
    [200, []],
    [200, {}],
    [200, { ...valid, orderNumber: "" }],
    [200, { ...valid, outcome: "REJECTED" }],
    [200, { ...valid, totalMinor: "12100" }],
    [200, { ...valid, totalVatMinor: -1 }],
    [200, { ...valid, totalVatMinor: 99_999 }],
  ] satisfies [number, unknown][])(
    "rejects invalid HTTP/shape %j with Czech retry guidance",
    async (status, body) => {
      await expect(readOrderResponse(Response.json(body, { status }))).rejects.toThrow(
        checkoutSaveError,
      );
    },
  );
  it.each([
    ["NOT_OFFERED_IN_MARKET", /není v nabídce tohoto trhu/u],
    ["MARKET_UNAVAILABLE", /nepřijímá/u],
  ])("explains a market rejection %s without placing an order", async (code, message) => {
    const error = await readOrderError(
      Response.json(
        { issues: [{ code, message: "Owner text" }], message: "ignored" },
        { status: 409 },
      ),
    );
    expect(error).toBeInstanceOf(CheckoutRejectionError);
    expect(error).not.toBeInstanceOf(CheckoutStockError);
    expect(String(error)).toMatch(message);
  });
  it.each(["INSUFFICIENT_STOCK", "OUT_OF_STOCK"])(
    "shows the owner %s message when stock ran out after the cart check",
    async (code) => {
      const issue = {
        availableQuantity: 7,
        code,
        message: "Kartáč (dvouřadý): k dispozici je jen 7 ks.",
      };
      const error = await readOrderError(
        Response.json({ issues: [issue], message: "ignored" }, { status: 409 }),
      );
      expect(error).toBeInstanceOf(CheckoutStockError);
      expect(error.message).toBe(
        "Kartáč (dvouřadý): k dispozici je jen 7 ks. Upravte množství v košíku a objednávku odešlete znovu.",
      );
    },
  );
  it("requires fresh price acceptance for PRICE_CHANGED without exposing upstream text", async () => {
    const error = await readOrderError(
      Response.json(
        { issues: [{ code: "PRICE_CHANGED", message: "Raw upstream text" }] },
        { status: 409 },
      ),
    );
    expect(error).toBeInstanceOf(CheckoutPriceError);
    expect(error.message).toContain("Cena zboží nebo dopravy se změnila");
    expect(error.message).not.toContain("Raw upstream text");
  });
  it.each(["SHIPPING_PRICE_CHANGED", "PAYMENT_PRICE_CHANGED", "TOTAL_CHANGED"])(
    "asks to confirm new shipping/payment terms for %s without exposing upstream text",
    async (code) => {
      const error = await readOrderError(
        Response.json({ issues: [{ code, message: "Raw upstream text" }] }, { status: 409 }),
      );
      expect(error).toBeInstanceOf(CheckoutTermsError);
      expect(error.message).toBe(cs.checkout.errors.termsChanged);
    },
  );
  it.each([
    { issues: [{ code: "UNKNOWN_REJECTION", message: "Private upstream text" }] },
    { issues: [{ code: "OUT_OF_STOCK" }, { code: "UNKNOWN_REJECTION" }] },
    { issues: [] },
    { message: "k dispozici je jen 7 ks." },
  ])("keeps other 409 bodies behind the generic retry guidance %j", async (body) => {
    await expect(readOrderResponse(Response.json(body, { status: 409 }))).rejects.toThrow(
      checkoutSaveError,
    );
  });
  it.each([undefined, "", "x".repeat(301)])(
    "retires a recognized stock rejection with safe guidance when its message is invalid: %j",
    async (message) => {
      const error = await readOrderError(
        Response.json({ issues: [{ code: "OUT_OF_STOCK", message }] }, { status: 409 }),
      );
      expect(error).toBeInstanceOf(CheckoutRejectionError);
      expect(error).toBeInstanceOf(CheckoutStockError);
      expect(error.message).toContain("Zboží již není dostupné");
      expect(error.message).not.toContain("x".repeat(301));
    },
  );
  it("keeps the OntOS order id for the live status when the owner returns it", async () => {
    expect(
      await readOrderResponse(
        Response.json({ ...valid, orderId: "e12a77c6-c624-46bf-88fe-13d8c386e099" }),
      ),
    ).toEqual({
      orderId: valid.orderId,
      orderNumber: valid.orderNumber,
      totalMinor: 12_100,
      totalVatMinor: 2100,
    });
  });
  it("rejects non-JSON success without inventing a local order", async () => {
    await expect(readOrderResponse(new Response("<html>error</html>"))).rejects.toThrow(
      checkoutSaveError,
    );
  });
  it.each(["PLACED", "REPLAYED"])("accepts verified %s", async (outcome) => {
    expect(await readOrderResponse(Response.json({ ...valid, outcome }))).toEqual({
      orderId: valid.orderId,
      orderNumber: valid.orderNumber,
      totalMinor: 12_100,
      totalVatMinor: 2100,
    });
  });
  it.each([
    {},
    null,
    { canCheckout: true },
    { canCheckout: true, issues: [], priceChanged: true },
    { canCheckout: true, issues: ["blocked"], priceChanged: false },
  ])("rejects invalid quotes %j", async (body) => {
    await expect(readCheckoutQuote(Response.json(body))).rejects.toThrow(checkoutSaveError);
  });
});

describe("checkout response errors follow the market dictionary", () => {
  it("words an unconfirmed save in the market language", async () => {
    await expect(
      readOrderResponse(Response.json({}, { status: 503 }), en.checkout.errors),
    ).rejects.toThrow(en.checkout.errors.saveUnconfirmed);
    await expect(
      readCheckoutQuote(Response.json({}, { status: 503 }), sk.checkout.errors),
    ).rejects.toThrow(sk.checkout.errors.saveUnconfirmed);
  });
  it("words owner rejections in English", async () => {
    await expect(reject("PRICE_CHANGED")).rejects.toThrow(en.checkout.errors.ownerPriceChanged);
    await expect(reject("MARKET_UNAVAILABLE")).rejects.toThrow(en.checkout.errors.marketClosed);
    await expect(reject("OUT_OF_STOCK", "Vruty: only 3 ks available.")).rejects.toThrow(
      "Vruty: only 3 ks available. Adjust the quantities in your cart and send the order again.",
    );
    await expect(reject("NOT_FOUND")).rejects.toThrow(en.checkout.errors.ownerRejected);
  });
});
