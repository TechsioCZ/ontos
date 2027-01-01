import { cleanup, fireEvent, screen } from "@testing-library/react";
import { Schema } from "effect";
import { afterEach, expect, it } from "@rstest/core";
import { ContactForm } from "@/components/contact-form";
import { browserAt, serveHttp } from "../support/http";
import { settleBrowser } from "../support/browser";
import { renderStorefront as render } from "../support/storefront";

afterEach(cleanup);
const field = (name: string) => {
  const control = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `[name="${name}"]`,
  );
  if (!control) {
    throw new Error(`Missing field ${name}`);
  }
  return control;
};
const fill = (message = "Prosím o ověření dostupnosti.") => {
  for (const [name, value] of [
    ["name", "Zákazník"],
    ["email", "customer@example.test"],
    ["message", message],
  ]) {
    fireEvent.change(field(name), {
      target: { value },
    });
  }
};
const form = () => {
  const element = field("subject").closest("form");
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
    for (const [name, value] of [
      ["company", "Firma"],
      ["name", "Jan"],
      ["phone", "+420123456789"],
      ["email", "jan@example.test"],
      ["order", "OBJ-1"],
      ["code", "A-42"],
      ["reason", "Vadný závit"],
    ]) {
      fireEvent.change(field(name), {
        target: { value },
      });
    }
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "přijato od zákazníka" } });
    expect(screen.getByRole("spinbutton").getAttribute("min")).toBe("0");
    expect(screen.getByRole("link").getAttribute("href")).toBe("/cs/gdpr");
    const send = screen.getByRole("button");
    expect(send.closest("form")?.checkValidity()).toBe(false);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(send);
    await screen.findByRole("status");
    expect(network.requests).toHaveLength(1);
    const [request] = network.requests;
    expect(new URL(request.url).pathname).toBe("/api/ontos/inquiries");
    const body = await request.json();
    expect(body).toMatchObject({
      email: "jan@example.test",
      kind: "COMPLAINT",
      message: expect.any(String),
      name: "Jan",
    });
    for (const value of [
      "Firma",
      "+420123456789",
      "OBJ-1",
      "A-42",
      "Vadný závit",
      "přijato od zákazníka",
    ]) {
      expect(body.message).toContain(value);
    }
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
    await screen.findByRole("status");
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
  expect(field("subject")).toHaveProperty(
    "value",
    expect.stringContaining("Kotevní šrouby AN 9003/A4"),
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
  expect(field("message")).toHaveProperty("value", defaultMessage);
});
