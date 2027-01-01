import { Match } from "effect";
import { describe, expect, it } from "@rstest/core";
import type { ComgateConfig } from "@/ontos/config";
import {
  ComgateUnavailableError,
  createComgatePayment,
  mapComgateStatus,
  readComgateStatus,
  verifyComgatePush,
  verifyComgateStatus,
} from "@/ontos/comgate";
import type {
  ComgateCreateAnswer,
  ComgateLookup,
  ComgateStatusFound,
  ComgateVerdict,
} from "@/ontos/comgate";
import { serveHttp } from "../support/http";

const config: ComgateConfig = { merchant: "123456", secret: "shop-secret-value", test: true };
const transId = "AB12-CD34-EF56";
const orderNumber = "OBJ-2026-0042";
const totalMinor = 13_425;

const pushJson = (
  overrides: Partial<Record<"merchant" | "secret" | "status" | "test", string>> = {},
) =>
  JSON.stringify({
    curr: "CZK",
    merchant: overrides.merchant ?? "123456",
    price: "13425",
    refId: orderNumber,
    secret: overrides.secret ?? "shop-secret-value",
    status: overrides.status ?? "PAID",
    test: overrides.test ?? "true",
    transId,
  });

const statusFound = (overrides: Partial<ComgateStatusFound> = {}): ComgateStatusFound => ({
  code: 0,
  curr: "CZK",
  merchant: "123456",
  message: "OK",
  price: "13425",
  refId: orderNumber,
  status: "PAID",
  test: "true",
  transId,
  ...overrides,
});

const verdictOf = (verdict: ComgateVerdict) =>
  Match.value(verdict).pipe(
    Match.tag("OUTCOME", ({ outcome }) => ({ outcome })),
    Match.tag("MISMATCH", ({ reason }) => ({ reason })),
    Match.exhaustive,
  );

const createAnswerOf = (answer: ComgateCreateAnswer) =>
  Match.value(answer).pipe(
    Match.tag("CREATED", ({ redirect, transId: createdTransId }) => ({
      kind: "CREATED",
      redirect,
      transId: createdTransId,
    })),
    Match.tag("REFUSED", ({ code, message }) => ({ code, kind: "REFUSED", message })),
    Match.exhaustive,
  );

const lookupOf = (lookup: ComgateLookup) =>
  Match.value(lookup).pipe(
    Match.tag("FOUND", ({ payment }) => ({ kind: "FOUND", payment })),
    Match.tag("PROVIDER_ERROR", ({ code }) => ({ code, kind: "PROVIDER_ERROR" })),
    Match.exhaustive,
  );

describe("Comgate status mapping", () => {
  it.each([
    ["PAID", "PAID"],
    ["CANCELLED", "CANCELLED"],
    ["PENDING", "PENDING"],
    ["AUTHORIZED", "PENDING"],
    ["FAILED", "FAILED"],
  ])("maps %s to %s", (status, outcome) => {
    expect(mapComgateStatus(status)).toBe(outcome);
  });
  it.each(["SOMETHING_NEW", "paid"])("does not unlock another payment on %s", (status) => {
    expect(mapComgateStatus(status)).toBeUndefined();
  });
});

describe("Comgate push verification", () => {
  it("accepts a JSON push with the shop secret, merchant and mode", () => {
    const verdict = verifyComgatePush(
      { contentType: "application/json; charset=utf-8", text: pushJson() },
      config,
    );
    expect(verdict.ok).toBe(true);
  });

  it("accepts a form push (v1 payments) with the same fields", () => {
    const text = new URLSearchParams({
      curr: "CZK",
      merchant: "123456",
      price: "13425",
      refId: orderNumber,
      secret: "shop-secret-value",
      status: "PAID",
      test: "true",
      transId,
    }).toString();
    const verdict = verifyComgatePush(
      { contentType: "application/x-www-form-urlencoded", text },
      config,
    );
    expect(verdict.ok).toBe(true);
  });

  it("refuses a push with a bad secret", () => {
    const verdict = verifyComgatePush(
      { contentType: "application/json", text: pushJson({ secret: "forged" }) },
      config,
    );
    expect(verdict).toEqual({ ok: false, reason: "SECRET_MISMATCH" });
  });

  it("refuses a push of another merchant", () => {
    const verdict = verifyComgatePush(
      { contentType: "application/json", text: pushJson({ merchant: "999" }) },
      config,
    );
    expect(verdict).toEqual({ ok: false, reason: "MERCHANT_MISMATCH" });
  });

  it("refuses a production push to a test storefront", () => {
    const verdict = verifyComgatePush(
      { contentType: "application/json", text: pushJson({ test: "false" }) },
      config,
    );
    expect(verdict).toEqual({ ok: false, reason: "ENVIRONMENT_MISMATCH" });
  });

  it("refuses an unknown content type, invalid JSON and a repeated form key", () => {
    expect(verifyComgatePush({ contentType: "text/plain", text: pushJson() }, config)).toEqual({
      ok: false,
      reason: "MALFORMED",
    });
    expect(verifyComgatePush({ contentType: "application/json", text: "{" }, config)).toEqual({
      ok: false,
      reason: "MALFORMED",
    });
    expect(
      verifyComgatePush(
        {
          contentType: "application/x-www-form-urlencoded",
          text: `${new URLSearchParams({ secret: "shop-secret-value" })}&secret=other`,
        },
        config,
      ),
    ).toEqual({ ok: false, reason: "MALFORMED" });
  });
});

describe("Comgate status verification for one order", () => {
  const expected = { currency: "CZK" as const, orderNumber, totalMinor, transId };

  it("records PAID only for the order's transaction, reference, merchant, mode and amount", () => {
    expect(verdictOf(verifyComgateStatus(statusFound(), expected, config))).toEqual({
      outcome: "PAID",
    });
  });

  it("rejects a matching PAID status outside the supported currencies", () => {
    const payment = statusFound({ curr: "USD" });
    expect(
      verdictOf(verifyComgateStatus(payment, { ...expected, currency: "USD" }, config)),
    ).toEqual({
      reason: "AMOUNT",
    });
  });

  it("refuses PAID for a different amount, currency, order or transaction", () => {
    expect(verdictOf(verifyComgateStatus(statusFound({ price: "100" }), expected, config))).toEqual(
      {
        reason: "AMOUNT",
      },
    );
    expect(verdictOf(verifyComgateStatus(statusFound({ curr: "EUR" }), expected, config))).toEqual({
      reason: "AMOUNT",
    });
    expect(
      verdictOf(verifyComgateStatus(statusFound({ refId: "OBJ-2026-0043" }), expected, config)),
    ).toEqual({
      reason: "ORDER",
    });
    expect(
      verdictOf(verifyComgateStatus(statusFound({ transId: "ZZ99-ZZ99" }), expected, config)),
    ).toEqual({
      reason: "TRANSACTION",
    });
  });

  it("does not check the amount of a status that is not PAID", () => {
    expect(
      verdictOf(
        verifyComgateStatus(statusFound({ price: "100", status: "CANCELLED" }), expected, config),
      ),
    ).toEqual({
      outcome: "CANCELLED",
    });
  });
});

const returnUrls = {
  cancelled: "https://shop.test/potvrzeni-objednavky?order=1&state=cancelled",
  paid: "https://shop.test/potvrzeni-objednavky?order=1",
  pending: "https://shop.test/potvrzeni-objednavky?order=1&state=pending",
};

const createInput = {
  amountMinor: totalMinor,
  currency: "CZK" as const,
  email: "shopper@example.test",
  fullName: "Test Shopper",
  orderNumber,
  returnUrls,
};

describe("Comgate server-to-server calls", () => {
  it("refuses unsupported currencies before sending a request", async () => {
    const result = await createComgatePayment(
      config,
      { ...createInput, currency: "USD" },
      "invalid:",
    );
    expect(result).toMatchObject({ code: -1 });
  });

  it("creates a payment with the order amount, reference, test flag and basic authorization", async () => {
    const network = await serveHttp(() =>
      Response.json({
        code: 0,
        message: "OK",
        redirect: "https://payments.comgate.cz/client/instructions/index?id=AB12-CD34-EF56",
        transId,
      }),
    );
    try {
      const answer = await createComgatePayment(config, createInput, network.origin);
      expect(createAnswerOf(answer)).toEqual({
        kind: "CREATED",
        redirect: "https://payments.comgate.cz/client/instructions/index?id=AB12-CD34-EF56",
        transId,
      });
      const [sent] = network.requests;
      expect(sent?.method).toBe("POST");
      expect(new URL(sent?.url ?? "").pathname).toBe("/v2.0/payment.json");
      expect(sent?.headers.get("authorization")).toBe(
        `Basic ${Buffer.from("123456:shop-secret-value").toString("base64")}`,
      );
      const payload: unknown = JSON.parse((await sent?.text()) ?? "");
      expect(payload).toMatchObject({
        country: "CZ",
        curr: "CZK",
        method: "CARD_ALL",
        price: totalMinor,
        refId: orderNumber,
        test: true,
        url_paid: returnUrls.paid,
      });
    } finally {
      await network.close();
    }
  });

  it("reports a refused create as a refusal, not as a payment", async () => {
    const network = await serveHttp(() =>
      Response.json({ code: 1100, message: "Unknown merchant" }),
    );
    try {
      const answer = await createComgatePayment(config, createInput, network.origin);
      expect(createAnswerOf(answer)).toMatchObject({ code: 1100, kind: "REFUSED" });
    } finally {
      await network.close();
    }
  });

  it("reads the status of a transaction with the merchant authorization", async () => {
    const network = await serveHttp(() =>
      Response.json({
        code: 0,
        curr: "CZK",
        message: "OK",
        price: "13425",
        refId: orderNumber,
        status: "PAID",
        test: "true",
        transId,
      }),
    );
    try {
      const lookup = await readComgateStatus(config, transId, network.origin);
      expect(lookupOf(lookup)).toMatchObject({
        kind: "FOUND",
        payment: { refId: orderNumber, status: "PAID" },
      });
      const [sent] = network.requests;
      expect(sent?.method).toBe("GET");
      expect(new URL(sent?.url ?? "").pathname).toBe(`/v2.0/payment/transId/${transId}.json`);
    } finally {
      await network.close();
    }
  });

  it("never accepts a PAID body from an unsuccessful status request", async () => {
    const network = await serveHttp(() => Response.json(statusFound(), { status: 403 }));
    try {
      await expect(readComgateStatus(config, transId, network.origin)).rejects.toBeInstanceOf(
        ComgateUnavailableError,
      );
    } finally {
      await network.close();
    }
  });

  it("reports a missing transaction as a provider error", async () => {
    const network = await serveHttp(() =>
      Response.json({ code: 1400, message: "Payment not found" }),
    );
    try {
      const lookup = await readComgateStatus(config, transId, network.origin);
      expect(lookupOf(lookup)).toEqual({
        code: 1400,
        kind: "PROVIDER_ERROR",
      });
    } finally {
      await network.close();
    }
  });

  it("treats a server error or an unreadable answer as unavailable, never as an answer", async () => {
    const down = await serveHttp(() => new Response("<html>gateway</html>", { status: 502 }));
    try {
      await expect(readComgateStatus(config, transId, down.origin)).rejects.toBeInstanceOf(
        ComgateUnavailableError,
      );
      await expect(createComgatePayment(config, createInput, down.origin)).rejects.toBeInstanceOf(
        ComgateUnavailableError,
      );
      expect(down.requests).toHaveLength(2);
    } finally {
      await down.close();
    }
    const garbled = await serveHttp(() => new Response("<html>ok</html>"));
    try {
      await expect(readComgateStatus(config, transId, garbled.origin)).rejects.toBeInstanceOf(
        ComgateUnavailableError,
      );
      expect(garbled.requests).toHaveLength(1);
    } finally {
      await garbled.close();
    }
  });
});
