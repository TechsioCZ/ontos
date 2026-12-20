import { cleanup, fireEvent, screen } from "@testing-library/react";
import { Schema } from "effect";
import { afterEach, expect, it } from "@rstest/core";
import { ContactForm } from "@/components/contact-form";
import { browserAt, serveHttp } from "../support/http";
import { settleBrowser } from "../support/browser";
import { renderStorefront as render } from "../support/storefront";

afterEach(cleanup);
const fill = (message = "Prosím o ověření dostupnosti.") => {
  for (const [label, value] of [
    ["Jméno", "Zákazník"],
    ["E-mail", "customer@example.test"],
    ["Zpráva", message],
  ]) {
    fireEvent.change(screen.getByRole("textbox", { name: new RegExp(`^${label}`, "u") }), {
      target: { value },
    });
  }
};
const form = () => {
  const element = screen.getByRole("textbox", { name: "Předmět" }).closest("form");
  if (!element) {
    throw new Error("Missing contact form");
  }
  return element;
};
const parseInquiryRequest = Schema.decodeUnknownSync(Schema.Struct({ requestId: Schema.String }));
const sentRequestIds = (requests: readonly Request[]) =>
  Promise.all(
    requests.map(async (request) => {
      const body = parseInquiryRequest(await request.json());
      return body.requestId;
    }),
  );
const unconfirmed = () =>
  Response.json({ message: "Přijetí dotazu se nepodařilo potvrdit." }, { status: 503 });

it("sends the original complaint details only to the governed inquiry endpoint", async () => {
  const network = await serveHttp(() => Response.json({ taskId: "complaint-task" }));
  browserAt(network.origin);
  try {
    render(<ContactForm kind="COMPLAINT" />);
    for (const [label, value] of [
      ["Společnost", "Firma"],
      ["Jméno", "Jan"],
      ["Telefon", "+420123456789"],
      ["E-mail", "jan@example.test"],
      ["Číslo objednávky", "OBJ-1"],
      ["Kód produktu", "A-42"],
      ["Důvod", "Vadný závit"],
    ]) {
      fireEvent.change(screen.getByRole("textbox", { name: new RegExp(`^${label}`, "u") }), {
        target: { value },
      });
    }
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "přijato od zákazníka" } });
    expect(screen.getByRole("spinbutton").getAttribute("min")).toBe("0");
    const send = screen.getByRole("button", { name: "Odeslat reklamaci" });
    expect(send.closest("form")?.checkValidity()).toBe(false);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(send);
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("complaint-task");
    expect(network.requests).toHaveLength(1);
    const [request] = network.requests;
    expect(new URL(request.url).pathname).toBe("/api/ontos/inquiries");
    expect(await request.json()).toMatchObject({
      email: "jan@example.test",
      kind: "COMPLAINT",
      message:
        "Typ reklamace: přijato od zákazníka\nSpolečnost: Firma\nTelefon: +420123456789\nČíslo objednávky: OBJ-1\nKód produktu: A-42\nPočet: 1\nDůvod: Vadný závit\nSouhlas o zpracování osobních údajů pro reklamaci",
      name: "Jan",
    });
  } finally {
    cleanup();
    await network.idle();
    await network.close();
  }
});

it("sends one request for a double submit of the same form", async () => {
  const arrived = Promise.withResolvers<null>();
  const answer = Promise.withResolvers<Response>();
  const network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname !== "/api/ontos/inquiries" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    arrived.resolve(null);
    const response = await answer.promise;
    return response.clone();
  });
  browserAt(network.origin);
  try {
    render(<ContactForm />);
    fill();
    // The second submit arrives while the first request is still unanswered.
    fireEvent.submit(form());
    fireEvent.submit(form());
    await arrived.promise;
    answer.resolve(Response.json({ taskId: "persisted-task" }));
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("persisted-task");
    await settleBrowser();
    expect(network.requests).toHaveLength(1);
  } finally {
    answer.resolve(Response.json({ taskId: "persisted-task" }));
    cleanup();
    await network.idle();
    await network.close();
  }
});

it("keeps the request id of an unchanged submission and renews it for changed content", async () => {
  const network = await serveHttp((request) => {
    if (new URL(request.url).pathname !== "/api/ontos/inquiries" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    return unconfirmed();
  });
  browserAt(network.origin);
  try {
    render(<ContactForm />);
    fill();
    fireEvent.submit(form());
    expect(await screen.findByRole("alert")).not.toBeNull();
    await settleBrowser();
    // The same text again is the same submission: the owner answers its existing task, never a second one.
    fireEvent.submit(form());
    expect(await screen.findByRole("alert")).not.toBeNull();
    await settleBrowser();
    expect(network.requests).toHaveLength(2);
    fill("Jiný dotaz.");
    fireEvent.submit(form());
    expect(await screen.findByRole("alert")).not.toBeNull();
    await settleBrowser();
    expect(network.requests).toHaveLength(3);
    const [first, second, third] = await sentRequestIds(network.requests);
    expect(first).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  } finally {
    cleanup();
    await network.idle();
    await network.close();
  }
});

it("prefills a product inquiry from its resolved owner name", () => {
  render(
    <ContactForm kind="PRODUCT_QUESTION" productId="p1" productName="Kotevní šrouby AN 9003/A4" />,
  );
  expect(screen.getByText("Kotevní šrouby AN 9003/A4")).not.toBeNull();
  expect(screen.getByRole("textbox", { name: "Předmět" })).toHaveProperty(
    "value",
    "Dotaz na produkt: Kotevní šrouby AN 9003/A4",
  );
});

it("prefills the message with the product and the selected variants", () => {
  const defaultMessage =
    "Produkt: Šrouby\nKód produktu: S-1\nVarianta: S-1-20 — M 6 × 20\n\nMůj dotaz:\n";
  render(
    <ContactForm
      defaultMessage={defaultMessage}
      kind="PRODUCT_QUESTION"
      productId="p1"
      productName="Šrouby"
    />,
  );
  expect(screen.getByRole("textbox", { name: /^Zpráva/u })).toHaveProperty("value", defaultMessage);
});
