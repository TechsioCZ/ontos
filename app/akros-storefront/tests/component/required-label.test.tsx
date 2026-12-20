import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "@rstest/core";
import { FormInput, FormTextarea } from "@/components/form-controls";
import { MarketProvider } from "@/ontos/market-context";

afterEach(cleanup);
describe.each(["cs", "sk", "en"] as const)("required fields in %s", (locale) => {
  it("marks only mandatory fields as required", () => {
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
    const fields = screen.getAllByRole<HTMLInputElement | HTMLTextAreaElement>("textbox");
    expect(fields).toHaveLength(3);
    for (const field of fields) {
      const label = field.labels?.item(0);
      expect(label).toBeTruthy();
      expect(Boolean(label?.querySelector('[aria-hidden="true"]'))).toBe(field.required);
      expect(Boolean(label?.querySelector(".sr-only"))).toBe(field.required);
    }
    expect(
      fields
        .filter((field) => field.required)
        .map((field) => field.id)
        .toSorted(),
    ).toEqual(["message", "name"]);
  });
});
