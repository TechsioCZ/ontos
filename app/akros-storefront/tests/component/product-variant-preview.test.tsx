import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "@rstest/core";
import userEvent from "@testing-library/user-event";
import { Button } from "@techsio/ui-kit/atoms/button";
import { ProductVariantLink } from "@/components/product-variant-link";
import { browserAt } from "../support/http";
import { renderStorefront } from "../support/storefront";

afterEach(cleanup);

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
  const link = screen.getByRole("link", { name: "Řetěz" });
  // The dialog routes are covered by the browser test; here exercise its focus handoff.
  link.addEventListener("click", (event) => event.preventDefault());
  await act(async () => link.focus());
  await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeNull());
  fireEvent.click(link);
  await act(async () => screen.getByRole("button", { name: "Další prvek" }).focus());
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
