import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SubmitEvent } from "react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { AddressFields } from "@/features/checkout/address-fields";
import type { CheckoutAddress } from "@/features/checkout/checkout-state";
import { AddressAutocomplete } from "@/features/checkout/address-autocomplete";
import { browserAt, serveHttp } from "../support/http";
import { settleBrowser } from "../support/browser";
import { renderStorefront as render } from "../support/storefront";

let network: Awaited<ReturnType<typeof serveHttp>>;
const emptySuggestions = async (_query: string): Promise<Response> =>
  Response.json({ suggestions: [] });
let answer: (query: string) => Promise<Response> = emptySuggestions;
beforeEach(async () => {
  answer = emptySuggestions;
  network = await serveHttp(async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== "/api/address-suggestions") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    return await answer(url.searchParams.get("q") ?? "");
  });
  browserAt(network.origin);
});
afterEach(async () => {
  cleanup();
  rstest.useRealTimers();
  await network.idle();
  await network.close();
});

const queries = () =>
  network.requests
    .map((request) => new URL(request.url))
    .filter((url) => url.pathname === "/api/address-suggestions")
    .map((url) => url.searchParams.get("q"));

const AddressField = ({ country = "CZ" }: { country?: string }) => {
  const [street, setStreet] = useState("");
  return (
    <AddressAutocomplete
      country={country}
      id="billing-street"
      onInput={setStreet}
      onSelect={(parts) => setStreet(parts.street ?? street)}
      value={street}
    />
  );
};

describe("checkout address suggestions", () => {
  it("selects the requested address from multiple suggestions", async () => {
    answer = async () =>
      Response.json({
        suggestions: [1, 2].map((number) => ({
          address: {
            city: "Brno",
            countryCode: "CZ",
            houseNumber: String(number),
            street: "Bakalovo nábřeží",
          },
          displayLabel: `Bakalovo nábřeží ${number}, Brno`,
          id: `address-${number}`,
        })),
      });
    render(<AddressField />);
    const user = userEvent.setup();
    await user.type(screen.getByRole("combobox"), "Bakalovo");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    await user.click(screen.getAllByRole("option")[1]);
    expect(screen.getByRole("combobox")).toHaveProperty("value", "Bakalovo nábřeží 2");
  });

  it("keeps manual entry without contacting the provider for an uncovered address country", async () => {
    rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    render(<AddressField country="SK" />);
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Obchodná 10" },
    });
    await act(async () => await rstest.advanceTimersByTimeAsync(300));
    await settleBrowser();
    expect(screen.getByRole("textbox")).toHaveProperty("value", "Obchodná 10");
    expect(queries()).toEqual([]);
  });
});

const address: CheckoutAddress = {
  city: "Praha",
  country: "CZ",
  firstName: "Jan",
  lastName: "Test",
  phone: "+420777123456",
  postalCode: "110 00",
  street: "Old street 1",
};
const AddressPair = () => {
  const [billing, setBilling] = useState(address);
  const [delivery, setDelivery] = useState({ ...address, street: "Delivery street 2" });
  return (
    <>
      <section aria-label="Billing">
        <AddressFields address={billing} errors={{}} onChange={setBilling} prefix="billing" />
      </section>
      <section aria-label="Delivery">
        <AddressFields address={delivery} errors={{}} onChange={setDelivery} prefix="delivery" />
      </section>
    </>
  );
};

const suggestion = {
  address: { city: "Brno", countryCode: "CZ" },
  displayLabel: "Brno",
  id: "brno",
};

// These cover the module-specific behavior formerly buried in the obsolete account/checkout browser sweep.
describe("address completion behavior", () => {
  it("applies partial suggestions to billing only, preserving entered fields and delivery", async () => {
    answer = async () => Response.json({ suggestions: [suggestion] });
    render(<AddressPair />);
    const user = userEvent.setup();
    const street = document.querySelector(
      '[data-address-field="billing-street"] [role="combobox"]',
    );
    if (!street) {
      throw new Error("Missing billing street");
    }

    await user.clear(street);
    await user.type(street, "Brno");
    await user.click(await screen.findByRole("option"));
    expect(document.querySelector("#billing-city")).toHaveProperty("value", "Brno");
    expect(document.querySelector("#billing-postalCode")).toHaveProperty("value", "110 00");
    expect(document.querySelector("#billing-firstName")).toHaveProperty("value", "Jan");
    expect(
      document.querySelector('[data-address-field="delivery-street"] [role="combobox"]'),
    ).toHaveProperty("value", "Delivery street 2");
    expect(document.querySelector("#delivery-city")).toHaveProperty("value", "Praha");
  });
  it("keeps manual input on outage and retries without submitting the surrounding form", async () => {
    answer = async () => {
      answer = async () => Response.json({ suggestions: [suggestion] });
      return new Response("offline", { status: 503 });
    };
    const submit = rstest.fn<(event: SubmitEvent<HTMLFormElement>) => void>(
      (event: SubmitEvent<HTMLFormElement>) => event.preventDefault(),
    );
    render(
      <form onSubmit={submit}>
        <AddressField />
      </form>,
    );
    const user = userEvent.setup();
    const input = screen.getByRole("combobox");
    await user.type(input, "Manual street 1");
    const popup = await screen.findByRole("listbox");
    const content = popup.closest<HTMLElement>('[data-part="content"]');
    if (!content) {
      throw new Error("Missing suggestions popup");
    }
    const retry = await within(content).findByRole("button");
    expect(retry.getAttribute("type")).toBe("button");
    expect(input).toHaveProperty("value", "Manual street 1");
    await user.click(retry);
    expect(await screen.findAllByRole("option")).toHaveLength(1);
    await settleBrowser();
    expect(queries()).toEqual(["Manual street 1", "Manual street 1"]);
    expect(submit).not.toHaveBeenCalled();
  });
  it("does not replace newer empty results with a late response to an old query", async () => {
    const { promise: old, resolve: resolveOld } = Promise.withResolvers<Response>();
    const { promise: oldArrived, resolve: signalOldArrival } = Promise.withResolvers<null>();
    answer = async (query) => {
      if (query !== "Old street") {
        return Response.json({ suggestions: [] });
      }
      signalOldArrival(null);
      return await old;
    };
    render(<AddressField />);
    const user = userEvent.setup();
    const input = screen.getByRole("combobox");
    try {
      await user.type(input, "Old street");
      await oldArrived;
      expect(queries()).toEqual(["Old street"]);
      expect(network.aborts).toHaveLength(1);
      await user.clear(input);
      // The old client's real HTTP socket must close before it can be called absent.
      await network.aborts[0];
      await user.type(input, "New street");
      await waitFor(() => expect(queries()).toEqual(["Old street", "New street"]));
    } finally {
      await act(async () => {
        resolveOld(Response.json({ suggestions: [suggestion] }));
        await old;
      });
      await settleBrowser();
    }
    expect(input).toHaveProperty("value", "New street");
    expect(screen.queryByRole("option")).toBeNull();
  });
});
