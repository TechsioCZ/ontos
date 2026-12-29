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
    const required = locale === "en" ? "(required)" : "(povinné)";
    for (const name of ["Name", "Message"]) {
      const field = screen.getByRole<HTMLInputElement | HTMLTextAreaElement>("textbox", {
        name: `${name} ${required}`,
      });
      expect(field.required).toBe(true);
      expect(field.labels?.item(0)?.textContent).toContain("*");
    }
    const optional = screen.getByRole<HTMLInputElement>("textbox", { name: "Optional" });
    expect(optional.required).toBe(false);
    expect(optional.labels?.item(0)?.textContent).toBe("Optional");
  });
});
