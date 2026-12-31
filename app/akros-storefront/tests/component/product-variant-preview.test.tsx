import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "@rstest/core";
import userEvent from "@testing-library/user-event";
import { Button } from "@techsio/ui-kit/atoms/button";
import { ProductVariantLink } from "@/components/product-variant-link";
import { browserAt } from "../support/http";
import { renderStorefront } from "../support/storefront";

afterEach(cleanup);
const leftToBrowser = (event: Event) => {
  expect(event.defaultPrevented).toBe(false);
  event.preventDefault();
};

it("does not reopen the image preview when the detail restores focus to its link", async () => {
  browserAt("http://localhost:3072/cs/produkt/retez");
  renderStorefront(
    <>
      <ProductVariantLink
        imageSrc="/akros/logo-akros.png"
        label="Řetěz"
        slug="retez"
        variant={{ id: "chain", label: "Řetěz" }}
      />
      <Button type="button">Další prvek</Button>
    </>,
  );
  const link = screen.getByRole("link");
  // The dialog routes are covered by the browser test; here exercise its focus handoff.
  link.addEventListener("click", (event) => event.preventDefault());
  await act(async () => link.focus());
  await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeNull());
  fireEvent.click(link);
  await act(async () => screen.getByRole("button").focus());
  await act(async () => link.focus());
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  await userEvent.hover(link);
  await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeNull());
  await userEvent.unhover(link);
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  await userEvent.tab();
  await userEvent.tab({ shift: true });
  await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeNull());
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  expect(document.activeElement).toBe(link);
  await userEvent.tab();
  await userEvent.tab({ shift: true });
  await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeNull());
});

it("opens the detail in the page's own history, leaving modified clicks to the browser", () => {
  browserAt("http://localhost:3072/cs/produkt/retez");
  renderStorefront(
    <ProductVariantLink
      imageSrc="/akros/logo-akros.png"
      label="Řetěz"
      slug="retez"
      variant={{ id: "chain", label: "Řetěz" }}
    />,
  );
  const link = screen.getByRole("link");
  const entries = window.history.length;
  // Without an app router a route navigation would throw here; the URL alone must change.
  expect(fireEvent.click(link)).toBe(false);
  expect(new URL(window.location.href).searchParams.get("variantDetail")).toBe("chain");
  expect(window.history).toHaveLength(entries + 1);
  browserAt("http://localhost:3072/cs/produkt/retez");
  window.addEventListener("click", leftToBrowser, { once: true });
  fireEvent.click(link, { metaKey: true });
  expect(window.location.search).toBe("");
});
