import { describe, expect, it } from "@rstest/core";

import { dictionaryFor } from "@/i18n";

const names = (locale: string) => dictionaryFor(locale).checkout.methods;

describe("shipping and payment method names", () => {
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
});
