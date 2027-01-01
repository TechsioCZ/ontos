import { describe, expect, it } from "@rstest/core";
import { DateTime } from "effect";
import {
  evaluateWithdrawalDeadline,
  nextCzechWorkingDay,
  withdrawalDeclarationText,
  withdrawalTimestampLabel,
} from "@app/merchandise-storefront-contracts/withdrawal";
import type { WithdrawalOrderFacts } from "@app/merchandise-storefront-contracts/withdrawal";

const parcel = (date: string) => ({ deliveredAt: DateTime.makeUnsafe(`${date}T10:00:00.000Z`) });

const deliveredOrder = (overrides: Partial<WithdrawalOrderFacts> = {}): WithdrawalOrderFacts => ({
  channel: "STOREFRONT",
  erpState: { shipments: [parcel("2026-12-10")] },
  lines: [{}],
  status: "DELIVERED",
  withdrawalInstructionProvided: true,
  ...overrides,
});

describe("withdrawal statutory deadline", () => {
  it("moves the last day to the next working day across weekends and Czech public holidays", () => {
    expect(nextCzechWorkingDay("2026-07-05")).toBe("2026-07-07");
    expect(nextCzechWorkingDay("2026-07-04")).toBe("2026-07-07");
    expect(nextCzechWorkingDay("2026-12-24")).toBe("2026-12-28");
    expect(nextCzechWorkingDay("2026-04-03")).toBe("2026-04-07");
    expect(nextCzechWorkingDay("2026-12-19")).toBe("2026-12-21");
  });

  it("counts 14 days from taking delivery, including the last day and following working days", () => {
    expect(evaluateWithdrawalDeadline(deliveredOrder(), "2026-12-28T10:00:00.000Z")).toMatchObject({
      deadlineAt: "2026-12-28",
      deadlineState: "TIMELY",
      deliveryDate: "2026-12-10",
    });
    expect(evaluateWithdrawalDeadline(deliveredOrder(), "2026-12-29T10:00:00.000Z")).toMatchObject({
      deadlineAt: "2026-12-28",
      deadlineState: "EXPIRED",
    });
  });

  it("lets an older order be withdrawn when the goods were taken over within the period", () => {
    const order = deliveredOrder({
      erpState: { shipments: [parcel("2026-12-26")] },
    });
    expect(evaluateWithdrawalDeadline(order, "2026-12-29T10:00:00.000Z")).toMatchObject({
      deadlineAt: "2027-01-11",
      deadlineState: "TIMELY",
    });
  });

  it("uses the last part for partial deliveries", () => {
    const order = deliveredOrder({
      erpState: { shipments: [parcel("2026-12-10"), parcel("2026-12-01")] },
    });
    expect(evaluateWithdrawalDeadline(order, "2026-12-29T10:00:00.000Z")).toMatchObject({
      deadlineState: "EXPIRED",
      deliveryDate: "2026-12-10",
    });
  });

  it("keeps a split delivery for review if any parcel lacks a receipt date", () => {
    const order = deliveredOrder({ erpState: { shipments: [{}, parcel("2026-12-01")] } });
    expect(evaluateWithdrawalDeadline(order, "2026-12-29T10:00:00.000Z")).toEqual({
      deadlineReason: "DELIVERY_DATE_UNAVAILABLE",
      deadlineState: "UNKNOWN_DELIVERY_DATE",
    });
  });

  it("allows submission before delivery and when the delivery date is unavailable", () => {
    expect(evaluateWithdrawalDeadline({ status: "SHIPPED" }, "2026-12-29T10:00:00.000Z")).toEqual({
      deadlineReason: "NOT_YET_DELIVERED",
      deadlineState: "TIMELY",
    });
    expect(evaluateWithdrawalDeadline({ status: "DELIVERED" }, "2026-12-29T10:00:00.000Z")).toEqual(
      {
        deadlineReason: "DELIVERY_DATE_UNAVAILABLE",
        deadlineState: "UNKNOWN_DELIVERY_DATE",
      },
    );
  });

  it("applies the one-year extension of section 1829(4) when the instruction was not proved", () => {
    const delivery = deliveredOrder({
      erpState: { shipments: [parcel("2026-01-12")] },
      withdrawalInstructionProvided: false,
    });
    expect(evaluateWithdrawalDeadline(delivery, "2026-06-01T10:00:00.000Z")).toMatchObject({
      deadlineAt: "2027-01-26",
      deadlineState: "TIMELY",
    });
    expect(evaluateWithdrawalDeadline(delivery, "2027-02-01T10:00:00.000Z")).toMatchObject({
      deadlineState: "EXPIRED",
    });
    const proved = { ...delivery, withdrawalInstructionProvided: true };
    expect(evaluateWithdrawalDeadline(proved, "2026-06-01T10:00:00.000Z").deadlineState).toBe(
      "EXPIRED",
    );
  });

  it("marks business and customised-goods orders as legal exceptions instead of auto-expiring them", () => {
    expect(
      evaluateWithdrawalDeadline(
        deliveredOrder({ billingCompany: { ico: "00536792" } }),
        "2027-02-01T10:00:00.000Z",
      ),
    ).toEqual({ deadlineReason: "BUSINESS_CONTRACT", deadlineState: "LEGAL_EXCEPTION" });
    expect(
      evaluateWithdrawalDeadline(
        deliveredOrder({ lines: [{ cut: { pieceCount: 2 } }] }),
        "2027-02-01T10:00:00.000Z",
      ),
    ).toEqual({ deadlineReason: "CUSTOMISED_GOODS", deadlineState: "LEGAL_EXCEPTION" });
    expect(
      evaluateWithdrawalDeadline(deliveredOrder({ channel: "STAFF" }), "2027-02-01T10:00:00.000Z"),
    ).toEqual({ deadlineReason: "NOT_ONLINE_ORDER", deadlineState: "LEGAL_EXCEPTION" });
  });
});

describe("withdrawal declaration text", () => {
  it("formats the submission instant in Prague time and copies the exact declaration", () => {
    expect(withdrawalTimestampLabel("2026-12-29T23:30:00.000Z")).toBe("30. 12. 2026 00:30");
    const declaration = withdrawalDeclarationText({
      customerEmail: "jana@example.cz",
      customerName: "Jana Nováková",
      orderNumber: "OBJ-2026-0030",
      submittedAtLabel: "29. 12. 2026 10:00",
    });
    expect(declaration).toBe(
      [
        "Jméno a příjmení: Jana Nováková",
        "Číslo objednávky: OBJ-2026-0030",
        "E-mail: jana@example.cz",
        "Datum a čas odeslání: 29. 12. 2026 10:00",
        "",
        "Tímto odstupuji od kupní smlouvy vztahující se k výše uvedené objednávce.",
      ].join("\n"),
    );
  });
});
