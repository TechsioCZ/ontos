// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isOnlinePaymentDue, orderStatuses } from "@/ontos/order-model";

const paymentStatuses = ["UNPAID", "PENDING", "FAILED", "CANCELLED", "PAID"] as const;
const card = (status: (typeof paymentStatuses)[number]) => ({ method: "ONLINE_GATEWAY", status });

describe("an order payable online", () => {
  it.each(
    paymentStatuses.flatMap((payment) => orderStatuses.map((order) => [payment, order] as const)),
  )("card payment %s, order %s", (payment, order) => {
    expect(isOnlinePaymentDue({ payment: card(payment), status: order })).toBe(
      payment !== "PAID" && order !== "CANCELLED",
    );
  });

  it.each(paymentStatuses)("card payment %s of a just placed order (no status yet)", (payment) => {
    expect(isOnlinePaymentDue({ payment: card(payment) })).toBe(payment !== "PAID");
  });

  it("is never an order paid otherwise or without a payment", () => {
    expect(isOnlinePaymentDue({ payment: { method: "CASH_ON_DELIVERY", status: "UNPAID" } })).toBe(
      false,
    );
    expect(isOnlinePaymentDue({ status: "NEW" })).toBe(false);
  });
});
