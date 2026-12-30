import { randomUUID } from "node:crypto";
import {
  StorefrontOrderResultSchema,
  StorefrontPaymentAlternativeSchema,
} from "@app/merchandise-storefront-contracts/storefront-order";
import type {
  StorefrontOrderResult,
  StorefrontPaymentAlternative,
} from "@app/merchandise-storefront-contracts/storefront-order";
import type { Dictionary } from "@/i18n";
import { createOperation } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import { getBrandId } from "@/brand/market-policy";
import { getActiveMarket, getSellingMarket, marketReadsFor } from "@/ontos/active-market";
import { storefrontAction } from "@/ontos/gateway";
import { guard, jsonBody, problem, requestDictionary } from "@/ontos/http";
import { PaymentIdentitySchema, paymentProof } from "@/ontos/payment-proof";
import { storefrontRuntime } from "@/ontos/runtime";

export const dynamic = "force-dynamic";

const decodeChange = Schema.decodeUnknownOption(
  Schema.Struct({
    ...PaymentIdentitySchema.fields,
    confirmation: Schema.optionalKey(StorefrontPaymentAlternativeSchema),
  }),
);
const decodeReceipt = Schema.decodeUnknownOption(StorefrontOrderResultSchema);

const matchesConfirmation = (
  receipt: StorefrontOrderResult,
  orderId: string,
  confirmation: StorefrontPaymentAlternative,
) =>
  receipt.outcome === "PAYMENT_RECORDED" &&
  receipt.orderId === orderId &&
  receipt.payment?.method === confirmation.paymentMethod &&
  receipt.payment.status === "UNPAID" &&
  receipt.payment.priceMinor === confirmation.expectedPaymentPriceMinor &&
  receipt.paymentMinor === confirmation.expectedPaymentPriceMinor &&
  receipt.totalMinor === confirmation.expectedTotalMinor &&
  receipt.paymentStatus === "UNPAID";

const paymentChangeResponse = (
  receipt: StorefrontOrderResult | undefined,
  orderId: string,
  marketId: string,
  confirmation: StorefrontPaymentAlternative | undefined,
  t: Dictionary,
  headers: Headers,
) => {
  const refuse = (status: number, message: string) =>
    Response.json({ message }, { headers, status });
  if (receipt?.outcome === "REJECTED") {
    const code = receipt.issues[0]?.code;
    if (code === "NOT_FOUND") {
      return refuse(404, t.server.payment.notFound);
    }
    return refuse(
      409,
      code === "ORDER_ALREADY_PAID" ? t.server.payment.paid : t.checkout.placed.changeUnavailable,
    );
  }
  if (
    receipt === undefined ||
    receipt.issues.length !== 0 ||
    receipt.market?.marketId !== marketId ||
    receipt.market.currency !== "CZK" ||
    !receipt.market.configured
  ) {
    return refuse(502, t.checkout.placed.changeUnavailable);
  }
  if (confirmation === undefined) {
    const options = receipt.paymentAlternatives;
    if (
      receipt.outcome !== "VALID" ||
      receipt.orderId !== undefined ||
      options === undefined ||
      options.length === 0 ||
      new Set(options.map((option) => option.paymentMethod)).size !== options.length
    ) {
      return refuse(502, t.checkout.placed.changeUnavailable);
    }
    return Response.json({ options, orderId }, { headers });
  }
  if (!matchesConfirmation(receipt, orderId, confirmation)) {
    return refuse(502, t.checkout.placed.changeUnavailable);
  }
  return Response.json({ changed: confirmation, orderId }, { headers });
};

/** This route never starts or cancels a provider transaction. Only Merchandise can offer and book a change. */
export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const headers = new Headers({ "cache-control": "no-store" });
  const refuse = (status: number, message: string) =>
    Response.json({ message }, { headers, status });
  const operation = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    if (getBrandId() !== "akros") {
      return refuse(404, t.server.payment.unavailable);
    }
    const input = Option.getOrUndefined(decodeChange(await jsonBody(request, t, operation)));
    if (input === undefined) {
      return refuse(400, t.server.payment.invalid);
    }
    const { confirmation, orderId } = input;
    const proofRead = paymentProof(request, input.clientRequestId, operation, headers);
    // The offer writes nothing; only a confirmed change needs the market's state as of now.
    const marketRead =
      confirmation === undefined
        ? getActiveMarket(marketReadsFor(operation))
        : getSellingMarket(operation);
    await Promise.allSettled([proofRead, marketRead]);
    const proof = await proofRead;
    if (proof === null) {
      return refuse(404, t.server.payment.notFound);
    }
    const { configured, currency, marketId } = await marketRead;
    if (!configured || currency !== "CZK" || marketId === undefined) {
      return refuse(409, t.server.payment.notPayable);
    }
    const identity = {
      _tag: "ChangeStorefrontPayment" as const,
      ...("clientRequestId" in proof
        ? { clientRequestId: proof.clientRequestId }
        : { customerAccountId: proof.customerAccountId }),

      marketId,
      orderId,
    };
    const command = confirmation === undefined ? identity : { ...identity, confirmation };
    const answer = await storefrontAction(
      "/currency-aware/orders",
      { command, expectedRevision: 0 },
      `sf-pay-change-${randomUUID()}`,
      "shopper" in proof ? { operation, shopper: proof.shopper } : { operation },
    );
    const receipt = Option.getOrUndefined(decodeReceipt(answer));
    return paymentChangeResponse(receipt, orderId, marketId, confirmation, t, headers);
  } catch (error) {
    return problem(error, t.server.outage.payment, headers);
  } finally {
    operation.dispose();
  }
};
