import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "@rstest/core";
import { Option, Schema } from "effect";
import {
  WITHDRAWAL_EXPIRED_WARNING,
  WITHDRAWAL_SUCCESS_TEXT,
} from "@app/merchandise-storefront-contracts/withdrawal";
import { WithdrawalSection } from "@/components/withdrawal-section";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";

afterEach(cleanup);

const field = (name: string) => {
  const control = document.querySelector<HTMLInputElement>(`[name="${name}"]`);
  if (!control) {
    throw new Error(`Missing field ${name}`);
  }
  return control;
};

const profileAnswer = (request: Request) =>
  new URL(request.url).pathname === "/api/ontos/account/profile"
    ? Response.json(
        {
          profile: {
            contactEmail: "jana@example.cz",
            displayName: "Jana Nováková",
            phone: "",
            version: "a".repeat(64),
          },
        },
        { headers: { "cache-control": "no-store" } },
      )
    : null;

it("opens the modal without creating a record and closes it with X or Zrušit", async () => {
  const network = await serveHttp((request) => {
    const profile = profileAnswer(request);
    return profile ?? new Response("Unexpected request", { status: 404 });
  });
  browserAt(network.origin);
  try {
    render(<WithdrawalSection />);
    fireEvent.click(screen.getByRole("button", { name: "Odstoupit od smlouvy" }));
    expect(screen.getByRole("dialog")).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Odstoupení od smlouvy" })).not.toBeNull();
    expect(screen.getByLabelText(/Jméno a příjmení/u).hasAttribute("required")).toBe(true);
    expect(screen.getByLabelText(/Číslo objednávky/u).hasAttribute("required")).toBe(true);
    expect(screen.getByLabelText(/E-mail pro potvrzení/u).hasAttribute("required")).toBe(true);
    expect(screen.getByText(/Tímto odstupuji od kupní smlouvy/u)).not.toBeNull();
    expect(network.requests.some((request) => request.method === "POST")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Zrušit" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Odstoupit od smlouvy" }));
    fireEvent.click(screen.getByRole("button", { name: "Zavřít" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(network.requests.some((request) => request.method === "POST")).toBe(false);
  } finally {
    cleanup();
    await network.idle();
    await network.close();
  }
});

it("prefills verified customer details and submits only after the confirmation button", async () => {
  const network = await serveHttp((request) => {
    if (new URL(request.url).pathname === "/api/ontos/account/profile") {
      return profileAnswer(request) ?? new Response(null, { status: 500 });
    }
    if (new URL(request.url).pathname === "/api/ontos/withdrawals" && request.method === "POST") {
      return Response.json({
        deadlineState: "TIMELY",
        outcome: "RECORDED",
        submittedAt: "2026-12-29T10:00:00.000Z",
        withdrawalId: "withdrawal-1",
      });
    }
    return new Response("Unexpected request", { status: 404 });
  });
  browserAt(network.origin);
  try {
    render(<WithdrawalSection />);
    fireEvent.click(screen.getByRole("button", { name: "Odstoupit od smlouvy" }));
    await waitFor(() => expect(field("customerName").value).toBe("Jana Nováková"));
    expect(field("customerEmail").value).toBe("jana@example.cz");
    fireEvent.change(field("orderNumber"), { target: { value: "OBJ-2026-0030" } });
    fireEvent.click(screen.getByRole("button", { name: "Potvrdit odstoupení od smlouvy" }));
    expect(await screen.findByRole("status")).toHaveProperty(
      "textContent",
      WITHDRAWAL_SUCCESS_TEXT,
    );
    const posts = network.requests.filter((request) => request.method === "POST");
    expect(posts).toHaveLength(1);
    const sent: unknown = await posts[0]?.json();
    expect(sent).toMatchObject({
      customerEmail: "jana@example.cz",
      customerName: "Jana Nováková",
      orderNumber: "OBJ-2026-0030",
    });
    const request = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String }))(sent);
    expect(Option.isSome(request)).toBe(true);
    if (Option.isSome(request)) {
      expect(request.value.requestId).toMatch(
        /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
      );
    }
  } finally {
    cleanup();
    await network.idle();
    await network.close();
  }
});

it("shows the statutory warning when the server proves the deadline expired", async () => {
  const network = await serveHttp((request) => {
    if (new URL(request.url).pathname === "/api/ontos/account/profile") {
      return new Response(null, { status: 401 });
    }
    if (new URL(request.url).pathname === "/api/ontos/withdrawals") {
      return Response.json({ deadlineState: "EXPIRED", outcome: "RECORDED" });
    }
    return new Response("Unexpected request", { status: 404 });
  });
  browserAt(network.origin);
  try {
    render(<WithdrawalSection />);
    fireEvent.click(screen.getByRole("button", { name: "Odstoupit od smlouvy" }));
    fireEvent.change(field("customerName"), { target: { value: "Jan Novák" } });
    fireEvent.change(field("customerEmail"), { target: { value: "jan@example.cz" } });
    fireEvent.change(field("orderNumber"), { target: { value: "OBJ-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Potvrdit odstoupení od smlouvy" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      WITHDRAWAL_EXPIRED_WARNING,
    );
  } finally {
    cleanup();
    await network.idle();
    await network.close();
  }
});

it("keeps the form open and shows the generic refusal for an unverified order", async () => {
  const network = await serveHttp((request) => {
    if (new URL(request.url).pathname === "/api/ontos/account/profile") {
      return new Response(null, { status: 401 });
    }
    return Response.json(
      { code: "NOT_VERIFIED", message: "Údaje neodpovídají žádné objednávce." },
      { status: 422 },
    );
  });
  browserAt(network.origin);
  try {
    render(<WithdrawalSection />);
    fireEvent.click(screen.getByRole("button", { name: "Odstoupit od smlouvy" }));
    fireEvent.change(field("customerName"), { target: { value: "Jan Novák" } });
    fireEvent.change(field("customerEmail"), { target: { value: "jan@example.cz" } });
    fireEvent.change(field("orderNumber"), { target: { value: "CIZI-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Potvrdit odstoupení od smlouvy" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Údaje neodpovídají žádné objednávce.",
    );
    expect(screen.getByRole("dialog")).not.toBeNull();
  } finally {
    cleanup();
    await network.idle();
    await network.close();
  }
});
