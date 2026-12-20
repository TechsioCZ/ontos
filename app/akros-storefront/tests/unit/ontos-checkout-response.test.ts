import { Predicate } from "effect";
import { describe, expect, it } from "@rstest/core";
import {
  CheckoutStockError,
  CheckoutRejectionError,
  CheckoutPriceError,
  CheckoutTermsError,
  CheckoutRequestRefusedError,
  readCheckoutQuote,
  readOrderResponse,
} from "@/ontos/checkout-response";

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

const expectUnconfirmed = async (
  response: Response,
  read: typeof readOrderResponse | typeof readCheckoutQuote = readOrderResponse,
) => {
  const [result] = await Promise.allSettled([read(response)]);
  expect(response.bodyUsed).toBe(response.ok || response.status === 409);
  expect(result.status).toBe("rejected");
  if (result.status === "rejected") {
    expect(Object.getPrototypeOf(result.reason)).toBe(Error.prototype);
    expect(result.reason).not.toBeInstanceOf(CheckoutRejectionError);
    expect(result.reason).not.toBeInstanceOf(CheckoutRequestRefusedError);
    expect(result.reason).not.toBeInstanceOf(SyntaxError);
  }
};

describe("connected checkout response boundary", () => {
  it("returns a definitive VAT field refusal, not an uncertain submission", async () => {
    const error = await readOrderError(
      Response.json({ issues: [{ code: "INVALID_VAT_ID" }] }, { status: 409 }),
    );
    expect(error).toBeInstanceOf(CheckoutRejectionError);
    expect(error).toMatchObject({ field: "vatId" });
  });
  it("distinguishes a refused request from an uncertain submission", async () => {
    expect(await readOrderError(new Response(null, { status: 400 }))).toBeInstanceOf(
      CheckoutRequestRefusedError,
    );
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
  ] satisfies [number, unknown][])("rejects invalid HTTP/shape %j", async (status, body) => {
    await expectUnconfirmed(Response.json(body, { status }));
  });
  it.each(["NOT_OFFERED_IN_MARKET", "MARKET_UNAVAILABLE", "NOT_FOUND"])(
    "explains a market rejection %s without placing an order",
    async (code) => {
      const error = await readOrderError(
        Response.json(
          { issues: [{ code, message: "Owner text" }], message: "ignored" },
          { status: 409 },
        ),
      );
      expect(error).toBeInstanceOf(CheckoutRejectionError);
      expect(error).not.toBeInstanceOf(CheckoutStockError);
    },
  );
  it.each(["INSUFFICIENT_STOCK", "OUT_OF_STOCK"])(
    "classifies %s when stock ran out after the cart check",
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
    },
  );
  it("requires fresh price acceptance for PRICE_CHANGED", async () => {
    const error = await readOrderError(
      Response.json(
        { issues: [{ code: "PRICE_CHANGED", message: "Raw upstream text" }] },
        { status: 409 },
      ),
    );
    expect(error).toBeInstanceOf(CheckoutPriceError);
  });
  it.each(["SHIPPING_PRICE_CHANGED", "PAYMENT_PRICE_CHANGED", "TOTAL_CHANGED"])(
    "asks to confirm new shipping/payment terms for %s",
    async (code) => {
      const error = await readOrderError(
        Response.json({ issues: [{ code, message: "Raw upstream text" }] }, { status: 409 }),
      );
      expect(error).toBeInstanceOf(CheckoutTermsError);
    },
  );
  it.each([
    { issues: [{ code: "UNKNOWN_REJECTION", message: "Private upstream text" }] },
    { issues: [{ code: "OUT_OF_STOCK" }, { code: "UNKNOWN_REJECTION" }] },
    { issues: [] },
    { message: "k dispozici je jen 7 ks." },
  ])("keeps other 409 bodies behind the generic retry guidance %j", async (body) => {
    await expectUnconfirmed(Response.json(body, { status: 409 }));
  });
  it.each([undefined, "", "x".repeat(301)])(
    "retires a recognized stock rejection when its message is invalid: %j",
    async (message) => {
      const error = await readOrderError(
        Response.json({ issues: [{ code: "OUT_OF_STOCK", message }] }, { status: 409 }),
      );
      expect(error).toBeInstanceOf(CheckoutRejectionError);
      expect(error).toBeInstanceOf(CheckoutStockError);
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
    await expectUnconfirmed(new Response("<html>error</html>"));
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
    await expectUnconfirmed(Response.json(body), readCheckoutQuote);
  });
});
