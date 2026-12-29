import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { CustomerAddressBook } from "@/features/account/customer-address-book";
import type { AddressBook, AddressBookCommand } from "@/ontos/address-book-model";
import { renderStorefront as render } from "../support/storefront";
import { browserAt, serveHttp } from "../support/http";

const addressId = "44444444-4444-4444-8444-444444444444";
const newAddressId = "66666666-6666-4666-8666-666666666666";
const initialBook: AddressBook = {
  addresses: [
    {
      addressId,
      label: "Domov",
      postalAddress: {
        addressLine1: "Hlavní 1",
        city: "Praha",
        countryCode: "CZ",
        postalCode: "110 00",
      },
      purposes: ["BILLING", "DELIVERY"],
      revision: 1,
      source: "STOREFRONT",
    },
  ],
  defaults: { revision: 2 },
};
const input = (id: string) => {
  const element = document.querySelector<HTMLInputElement>(`#${id}`);
  if (element === null) {
    throw new Error(`Missing ${id}`);
  }
  return element;
};

describe("customer address book UI", () => {
  let network: Awaited<ReturnType<typeof serveHttp>>;
  let book: AddressBook;
  let posts: AddressBookCommand[];

  beforeEach(async () => {
    book = { addresses: [...initialBook.addresses], defaults: { ...initialBook.defaults } };
    posts = [];
    network = await serveHttp(async (request) => {
      if (new URL(request.url).pathname !== "/api/ontos/account/address-book") {
        return new Response("Not found", { status: 404 });
      }
      if (request.method === "GET") {
        return Response.json({ book });
      }
      const body: AddressBookCommand = await request.json();
      posts.push(body);
      if (body.operation === "add") {
        book = {
          ...book,
          addresses: [
            ...book.addresses,
            {
              addressId: newAddressId,
              label: body.label,
              postalAddress: body.postalAddress,
              purposes: body.purposes,
              revision: 1,
              source: "STOREFRONT",
            },
          ],
        };
      } else if (body.operation === "setDefaultBilling") {
        book = { ...book, defaults: { ...book.defaults, billing: body.addressId } };
      } else if (body.operation === "remove") {
        book = {
          ...book,
          addresses: book.addresses.filter(({ addressId: savedId }) => savedId !== body.addressId),
        };
      }
      return Response.json({ outcome: "SAVED" });
    });
    browserAt(network.origin);
  });

  afterEach(async () => {
    cleanup();
    await network.idle();
    await network.close();
  });

  it("validates and saves an address, sets its default and removes it through the BFF", async () => {
    const user = userEvent.setup();
    render(<CustomerAddressBook initial={{ book, state: "ready" }} />);
    expect(screen.getByText("Domov")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Přidat adresu" }));
    await user.click(screen.getByRole("button", { name: "Uložit adresu" }));
    await waitFor(() =>
      expect(screen.getAllByText("Vyplňte prosím toto pole.").length).toBeGreaterThan(0),
    );
    expect(posts).toHaveLength(0);

    await user.type(input("account-address-line1"), "Nová 2");
    await user.type(input("account-address-city"), "Brno");
    await user.type(input("account-address-postal-code"), "602 00");
    await user.type(input("account-address-label"), "Práce");
    await user.click(screen.getByRole("button", { name: "Uložit adresu" }));
    await waitFor(() => expect(screen.getByText("Práce")).toBeTruthy());
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      label: "Práce",
      operation: "add",
      postalAddress: {
        addressLine1: "Nová 2",
        city: "Brno",
        countryCode: "CZ",
        postalCode: "602 00",
      },
      purposes: ["BILLING", "DELIVERY"],
    });
    expect(posts[0]?.operationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );

    const setDefault = screen.getAllByRole("button", { name: "Nastavit jako výchozí fakturační" });
    const [firstDefault] = setDefault;
    if (firstDefault === undefined) {
      throw new Error("Missing default billing action");
    }
    await user.click(firstDefault);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Zrušit výchozí fakturační" })).toBeTruthy(),
    );
    expect(posts[1]).toMatchObject({
      addressId,
      defaultsRevision: 2,
      operation: "setDefaultBilling",
    });

    const firstCard = screen.getByText("Domov").closest("li");
    if (firstCard === null) {
      throw new Error("Missing first address card");
    }
    await user.click(within(firstCard).getByRole("button", { name: "Smazat" }));
    await user.click(within(firstCard).getByRole("button", { name: "Opravdu smazat?" }));
    await waitFor(() => expect(screen.getByText("Adresa byla smazána.")).toBeTruthy());
    expect(posts[2]).toMatchObject({ addressId, operation: "remove", revision: 1 });
  });
});
