import { describe, expect, it } from "@rstest/core";
import { isOnlinePaymentDue } from "@/ontos/order-model";

const paymentStatuses = ["UNPAID", "PENDING", "FAILED", "CANCELLED", "PAID"] as const;
const payable = [true, true, true, true, false];
const closed = [false, false, false, false, false];

describe("an order payable online", () => {
  it.each([
    [undefined, payable],
    ["NEW", payable],
    ["CONFIRMED", payable],
    ["PACKING", payable],
    ["SHIPPED", closed],
    ["DELIVERED", closed],
    ["CANCELLED", closed],
    ["UNKNOWN", closed],
  ] as const)(
    "offers card payment only for eligible attempts at order status %s",
    (status, expected) => {
      const due = paymentStatuses.map((attempt) =>
        isOnlinePaymentDue({ payment: { method: "ONLINE_GATEWAY", status: attempt }, status }),
      );
      expect(due).toEqual(expected);
    },
  );

  it("is never an order paid otherwise or without a payment", () => {
    expect(isOnlinePaymentDue({ payment: { method: "CASH_ON_DELIVERY", status: "UNPAID" } })).toBe(
      false,
    );
    expect(isOnlinePaymentDue({ status: "NEW" })).toBe(false);
  });
});
