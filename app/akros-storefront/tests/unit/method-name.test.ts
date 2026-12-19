import { describe, expect, it } from "vitest";

import { methodName } from "@/features/checkout/method-name";
import { dictionaryFor } from "@/i18n";

const names = (locale: string) => dictionaryFor(locale).checkout.methods;

describe("shipping and payment method names", () => {
  it("names each method in the market's language by its code, not by the Czech owner name", () => {
    expect(methodName(names("sk"), "shipping", "PPL", "PPL – doručení na adresu")).toBe(
      "PPL – doručenie na adresu",
    );
    expect(methodName(names("en"), "shipping", "PPL", "PPL – doručení na adresu")).toBe(
      "PPL – delivery to address",
    );
    expect(
      methodName(names("en"), "shipping", "CESKA_POSTA", "Česká pošta – doručení na adresu"),
    ).toBe("Czech Post – delivery to address");
    expect(methodName(names("sk"), "shipping", "DPD", "DPD – doručení na adresu")).toBe(
      "DPD – doručenie na adresu",
    );
    expect(
      methodName(
        names("en"),
        "shipping",
        "TOPTRANS",
        "Toptrans – doručení na adresu (paletová a nadrozměrná zásilka)",
      ),
    ).toBe("Toptrans – delivery to address (pallet and oversized freight)");
    expect(methodName(names("sk"), "payment", "BANK_TRANSFER_ADVANCE", "Bankovní převod")).toBe(
      "Bankový prevod",
    );
    expect(methodName(names("en"), "payment", "BANK_TRANSFER_ADVANCE", "Bankovní převod")).toBe(
      "Bank transfer",
    );
    expect(
      methodName(names("en"), "payment", "CASH_ON_DELIVERY", "Dobírka (platba při převzetí)"),
    ).toBe("Cash on delivery (pay on receipt)");
    expect(methodName(names("cs"), "payment", "ONLINE_GATEWAY", "Platba kartou (demo)")).toBe(
      "Platba kartou (demo)",
    );
  });

  it("knows every method the owner offers in every market language", () => {
    for (const locale of ["cs", "sk", "en"]) {
      expect(Object.keys(names(locale).shipping).toSorted()).toEqual([
        "CESKA_POSTA",
        "DPD",
        "OSOBNI_ODBER",
        "PPL",
        "TOPTRANS",
        "ZASILKOVNA",
      ]);
      expect(Object.keys(names(locale).payment).toSorted()).toEqual([
        "BANK_TRANSFER_ADVANCE",
        "CASH_AT_STORE",
        "CASH_ON_DELIVERY",
        "ONLINE_GATEWAY",
      ]);
    }
  });

  it("shows the owner's name only for a method the dictionary does not know", () => {
    expect(methodName(names("en"), "shipping", "GLS", "GLS – doručení")).toBe("GLS – doručení");
    expect(methodName(names("en"), "payment", "toString", "Jiná platba")).toBe("Jiná platba");
  });
});
