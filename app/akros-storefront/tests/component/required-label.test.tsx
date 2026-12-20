import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "@rstest/core";
import { FormInput, FormTextarea } from "@/components/form-controls";
import { MarketProvider } from "@/ontos/market-context";

afterEach(cleanup);

describe.each([
  ["cs", "(povinné)"],
  ["sk", "(povinné)"],
  ["en", "(required)"],
])("required labels in the %s market", (locale, requiredLabel) => {
  const requiredName = (label: string) => (name: string) =>
    name.replaceAll(/\s/gu, "") === `${label}${requiredLabel}`;

  it("announces a required field in the market language but not an optional field", () => {
    render(
      <MarketProvider
        market={{
          configured: true,
          countries: [],
          currency: "EUR",
          formatLocale: locale,
          live: [],
          locale,
          marketCode: `TEST-${locale}`,
        }}
      >
        <FormInput id="name" label="Name" required />
        <FormTextarea id="message" label="Message" required />
        <FormInput id="optional" label="Optional" />
      </MarketProvider>,
    );
    expect(screen.getByRole("textbox", { name: requiredName("Name") })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: requiredName("Message") })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Optional" })).toBeTruthy();
  });
});
