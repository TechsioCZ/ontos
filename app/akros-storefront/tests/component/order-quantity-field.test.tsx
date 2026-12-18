import { useState } from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import { OrderQuantityField } from "@/features/cart/order-quantity-field";
import { quantityRule } from "@/features/cart/order-quantity";
import type { QuantityRuleSource } from "@/features/cart/order-quantity";

import { renderStorefront as render } from "../support/storefront";

afterEach(cleanup);

const by10: QuantityRuleSource = {
  minimumQuantity: 10,
  packageQuantity: 500,
  quantityStep: 10,
  stockCount: 2707,
  unit: "ks",
};

const Harness = ({
  initial,
  source = by10,
  startsAtMinimum = true,
}: {
  initial?: number;
  source?: QuantityRuleSource;
  startsAtMinimum?: boolean;
}) => {
  const rule = quantityRule(source);
  const [quantity, setQuantity] = useState(initial ?? rule.minimum);
  return (
    <>
      <OrderQuantityField
        label="M 3"
        onValueChange={setQuantity}
        rule={rule}
        startsAtMinimum={startsAtMinimum}
        totalFor={(value) => `Celkem ${value * 2} Kč`}
        value={quantity}
      />
      <output aria-label="Zvoleno">{quantity}</output>
    </>
  );
};

const field = (unit = "ks") =>
  screen.getByRole<HTMLInputElement>("spinbutton", { name: `Množství M 3 (${unit})` });
const chosen = () => screen.getByLabelText("Zvoleno").textContent;
const status = () => document.querySelector(".sf-quantity__status");

describe("OrderQuantityField", () => {
  it("shows the rule before the shopper acts and starts at the minimum", () => {
    render(<Harness />);
    expect(field().value).toBe("10");
    expect(status()?.textContent).toBe("Po 10 ks");
    expect(field().getAttribute("aria-describedby")).toContain(status()?.id);
    expect(field().getAttribute("inputmode")).toBe("numeric");
    expect(status()?.getAttribute("aria-live")).toBe("polite");
    expect(screen.getByText("Celkem 20 Kč")).toBeTruthy();
  });

  it("shows no hint for an ordinary product", () => {
    render(
      <Harness source={{ minimumQuantity: 1, quantityStep: 1, stockCount: 50, unit: "ks" }} />,
    );
    expect(status()?.textContent).toBe("");
  });

  it("steps by the multiple and never below the minimum", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const minus = screen.getByRole("button", { name: "Snížit množství: M 3" });
    expect(minus.hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Zvýšit množství: M 3" }));
    expect(chosen()).toBe("20");
    expect(field().value).toBe("20");
    await user.click(minus);
    expect(chosen()).toBe("10");
  });

  it.each([
    { expected: "20", note: "Upraveno na 20 ks. Prodává se po 10 ks.", typed: "15" },
    { expected: "10", note: "Upraveno na 10 ks. Minimální odběr je 10 ks.", typed: "2" },
    { expected: "10", note: "Upraveno na 10 ks. Minimální odběr je 10 ks.", typed: "0" },
    {
      expected: "2700",
      note: "Upraveno na 2 700 ks. Skladem je 2 707 ks. Prodává se po 10 ks.",
      typed: "5000",
    },
  ])(
    "corrects a typed $typed on leaving the field and says why",
    async ({ expected, note, typed }) => {
      const user = userEvent.setup();
      render(<Harness />);
      await user.clear(field());
      await user.type(field(), typed);
      await user.tab();
      expect(chosen()).toBe(expected);
      expect(field().value.replaceAll(/\s/gu, "")).toBe(expected);
      expect(status()?.textContent?.replaceAll("\u00A0", " ")).toBe(note);
      expect(field().getAttribute("aria-invalid")).toBeNull();
    },
  );

  it("returns an emptied field to the minimum on Enter", async () => {
    const user = userEvent.setup();
    render(<Harness initial={40} />);
    await user.clear(field());
    await user.keyboard("{Enter}");
    expect(chosen()).toBe("10");
    expect(status()?.textContent).toBe("Upraveno na 10 ks. Minimální odběr je 10 ks.");
  });

  it("keeps a valid typed quantity without a note", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.clear(field());
    await user.type(field(), "30{Enter}");
    expect(chosen()).toBe("30");
    expect(status()?.textContent).toBe("Po 10 ks");
  });

  it("steps with the arrow keys onto valid quantities", async () => {
    const user = userEvent.setup();
    render(<Harness initial={20} />);
    field().focus();
    await user.keyboard("{ArrowUp}");
    expect(chosen()).toBe("30");
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(chosen()).toBe("10");
  });

  it("adds whole packs and shows packs plus pieces", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const pack = screen.getByRole("button", { name: "Přidat 1 celé balení, 500 ks" });
    expect(pack.textContent).toBe("+ 1 balení (500 ks)");
    await user.click(pack);
    expect(chosen()).toBe("500");
    expect(screen.getByText("1 balení = 500 ks")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Zvýšit množství: M 3" }));
    await user.click(screen.getByRole("button", { name: "Zvýšit množství: M 3" }));
    expect(screen.getByText("1 balení + 20 ks = 520 ks")).toBeTruthy();
    await user.click(pack);
    expect(chosen()).toBe("1020");
    expect(screen.getByText("2 balení + 20 ks = 1 020 ks")).toBeTruthy();
  });

  it("offers no pack the stock cannot hold", () => {
    render(<Harness source={{ ...by10, packageQuantity: 200, stockCount: 138 }} />);
    expect(screen.queryByRole("button", { name: /balení/u })).toBeNull();
  });

  it("offers a one-tap fix for an off-rule quantity, with the reason", async () => {
    const user = userEvent.setup();
    render(<Harness initial={2} startsAtMinimum={false} />);
    expect(screen.getByText(/2 ks nelze objednat\. Minimální odběr je 10 ks\./u)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Upravit na 10 ks" }));
    expect(chosen()).toBe("10");
    expect(screen.queryByRole("button", { name: /Upravit na/u })).toBeNull();
  });

  it("steps an off-rule quantity onto the first valid one", async () => {
    const user = userEvent.setup();
    render(<Harness initial={2} startsAtMinimum={false} />);
    await user.click(screen.getByRole("button", { name: "Zvýšit množství: M 3" }));
    expect(chosen()).toBe("10");
  });

  it("fixes a quantity above the stock down to the highest valid one", () => {
    render(<Harness initial={150} source={{ ...by10, stockCount: 138 }} startsAtMinimum={false} />);
    expect(
      screen.getByText(/150 ks nelze objednat\. Skladem je 138 ks\. Prodává se po 10 ks\./u),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Upravit na 130 ks" }));
    expect(chosen()).toBe("130");
  });

  it("keeps decimals for a unit sold by length", async () => {
    const user = userEvent.setup();
    render(
      <Harness source={{ minimumQuantity: 0.5, quantityStep: 0.5, stockCount: 3.68, unit: "m" }} />,
    );
    expect(field("m").getAttribute("inputmode")).toBe("decimal");
    await user.clear(field("m"));
    await user.type(field("m"), "0,7");
    await user.tab();
    expect(chosen()).toBe("1");
    expect(status()?.textContent).toBe("Upraveno na 1 m. Prodává se po 0,5 m.");
  });
});
