import { expect, it } from "@rstest/core";
import { en } from "@/i18n/en";
import { ownerIssueText } from "@/ontos/owner-issues";

it("uses the localized rejection when the owner sends an issue without a code", () => {
  expect(
    ownerIssueText({ message: "Not for display" }, undefined, en, {
      currency: "EUR",
      locale: "en-GB",
    }),
  ).toBe(en.server.cart.ownerRejected(en.server.cart.fallbackItem));
});
