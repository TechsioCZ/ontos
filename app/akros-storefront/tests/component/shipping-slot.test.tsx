import { afterEach, expect, it, rstest } from "@rstest/core";
import { cleanup, render } from "@testing-library/react";
import { ShippingOffers } from "@/components/shipping-slot";
import { en } from "@/sroubshop/i18n/en";

const parcelTariffs = {
  DPD: { codMinor: 234, freeFromMinor: 6789, grossPriceMinor: 700, maxLengthCm: 170 },
  PPL: { codMinor: 123, freeFromMinor: 4567, grossPriceMinor: 600, maxLengthCm: 120 },
};
const offers = (shippingMethodIds: string[], tariffs = true) => {
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
  const options = {
    carrierTrackingAvailable: false,
    paymentAvailable: false,
    paymentMethods: [{ id: "CASH_ON_DELIVERY", priceMinor: 999, shippingMethodIds, title: "COD" }],
    shippingMethods: Object.entries(parcelTariffs).map(([id, tariff]) => ({
      id,
      priceMinor: tariff.grossPriceMinor,
      title: id,
    })),
  };
  return render(
    <ShippingOffers
      locale="en"
      money={{ currency: "EUR", locale: "en-IE" }}
      names={en.checkout.methods}
      options={tariffs ? { ...options, parcelTariffs } : options}
    />,
  );
};
afterEach(() => {
  cleanup();
  rstest.unstubAllEnvs();
});
it("keeps the AKROS footer anchors on the corresponding methods headings", () => {
  const page = offers(["PPL"]);
  expect(page.getByRole("heading", { name: "Delivery methods" }).id).toBe("shipping-methods-title");
  expect(page.getByRole("heading", { name: "Payment" }).id).toBe("payment-methods-title");
});
it("shows each carrier's market fee and inclusive discounted gross threshold", () => {
  const page = offers(["PPL", "DPD"]);
  const [dpd, ppl] = page.getAllByRole("article");
  expect(ppl?.textContent).toContain("Cash on delivery: €1.23");
  expect(ppl?.textContent).toContain(
    "Free delivery and free cash on delivery when the goods total at least €45.67 after discounts, including VAT.",
  );
  expect(dpd?.textContent).toContain("Cash on delivery: €2.34");
  expect(dpd?.textContent).toContain("at least €67.89");
  expect(page.container.textContent).not.toContain("€9.99");
});
it("only mentions COD for compatible carriers", () => {
  const page = offers(["PPL"]);
  const [dpd] = page.getAllByRole("article");
  expect(dpd?.textContent).toContain("Free delivery when the goods total at least €67.89");
  expect(dpd?.textContent).not.toMatch(/cash on delivery/iu);
});
it("omits COD when none of the current carriers accept it", () => {
  expect(offers(["OTHER"]).container.textContent).not.toMatch(/cash on delivery/iu);
});
it("keeps the ordinary payment price without parcel tariffs", () => {
  const page = offers(["PPL"], false);
  expect(page.container.textContent).toContain("€9.99");
  expect(page.container.textContent).not.toContain("Free delivery");
});
