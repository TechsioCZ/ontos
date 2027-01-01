import { settleBrowser } from "../support/browser";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";
import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import { OrderConfirmation } from "@/features/checkout/order-confirmation";
import { GuestOrderConfirmation } from "@/features/checkout/guest-order-confirmation";
import type { CustomerOrder } from "@/ontos/order-model";

const savedOrder = {
  contact: { email: "saved.recipient@example.test", name: "Petr Novák" },
  createdAt: "2026-10-27T10:00:00.000Z",
  customerAccountId: "admitted-customer-id",
  id: "saved-order-id",
  lines: [],
  number: "OBJ-2026-0042",
  status: "NEW",
  totalMinor: 12_100,
  totalVatMinor: 2100,
  updatedAt: "2026-10-27T10:00:00.000Z",
} satisfies CustomerOrder;

let network: Awaited<ReturnType<typeof serveHttp>>;
let emailReply: () => Response;
interface StatusPayment {
  label: string;
  method: string;
  status: string;
}
interface StatusBody {
  final: boolean;
  payment?: StatusPayment;
  statusLabel: string;
  toptrans?: { amountMinor: number; currency: string; pending: boolean };
  updatedAt: string;
}
let statusFreight: NonNullable<StatusBody["toptrans"]> | null;
let statusPayment: StatusPayment | null;
let startReply: () => Response;
let changeReply: () => Response;
let comgateReply: (step: string) => Response;

const receiptPolls = () =>
  network.requests.filter((request) => new URL(request.url).pathname === "/api/ontos/order-emails")
    .length;

beforeEach(async () => {
  changeReply = () => Response.json({}, { status: 409 });
  comgateReply = () => Response.json({ paymentStatus: "PENDING" });
  statusFreight = null;
  statusPayment = null;
  startReply = () =>
    Response.json(
      { message: "Tuto objednávku už nelze zaplatit online: je zaplacená nebo stornovaná." },
      { status: 409 },
    );
  emailReply = () =>
    Response.json({
      deliveries: [{ event: "ORDER_CREATED", sentAt: "2026-10-27T10:01:00.000Z", status: "SENT" }],
      enabled: true,
    });
  network = await serveHttp((request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/ontos/order-emails" && request.method === "GET") {
      return emailReply();
    }
    if (path === "/api/ontos/order-status" && request.method === "POST") {
      const status: StatusBody = {
        final: false,
        statusLabel: "Nová",
        updatedAt: "2026-10-27T10:00:00.000Z",
      };
      if (statusFreight !== null) {
        status.toptrans = statusFreight;
      }
      if (statusPayment !== null) {
        status.payment = statusPayment;
      }
      return Response.json(status);
    }
    if (path === "/api/ontos/payments/comgate/change" && request.method === "POST") {
      return changeReply();
    }
    if (/\/payments\/comgate\/(?:start|status)$/u.test(path) && request.method === "POST") {
      return comgateReply(path.slice(path.lastIndexOf("/") + 1));
    }
    if (path === "/api/ontos/payments/mock/start" && request.method === "POST") {
      return startReply();
    }
    return new Response("Unknown endpoint", { status: 404 });
  });
  browserAt(network.origin);
});

afterEach(async () => {
  cleanup();
  rstest.useRealTimers();
  window.sessionStorage.clear();
  await network.idle();
  await network.close();
});

it("mounts one real receipt panel and polls with only the saved recipient and order number", async () => {
  rstest.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  browserAt(
    `${network.origin}/potvrzeni-objednavky?email=query-recipient@example.test&orderNumber=OBJ-QUERY-999`,
  );

  await act(async () => {
    render(<OrderConfirmation cardGateway order={savedOrder} />);
  });

  await act(async () => await network.idle());
  await settleBrowser();
  expect(document.querySelectorAll('[aria-labelledby="order-emails-title"]')).toHaveLength(1);
  expect(network.requests).toHaveLength(1);
  expect(network.requests[0]?.method).toBe("GET");
  expect(network.requests[0]?.url).toBe(
    `${network.origin}/api/ontos/order-emails?email=saved.recipient%40example.test&orderNumber=OBJ-2026-0042`,
  );

  await act(async () => await rstest.advanceTimersByTimeAsync(4000));
  await settleBrowser();

  expect(network.requests).toHaveLength(2);
  expect(network.requests[1]?.method).toBe("GET");
  expect(network.requests[1]?.url).toBe(
    `${network.origin}/api/ontos/order-emails?email=saved.recipient%40example.test&orderNumber=OBJ-2026-0042`,
  );
});

it("tells the customer calmly that the e-mail status will be retried when it cannot be loaded", async () => {
  rstest.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  emailReply = () => Response.json({}, { status: 503 });

  await act(async () => {
    render(<OrderConfirmation cardGateway order={savedOrder} />);
  });

  await act(async () => await network.idle());
  expect(receiptPolls()).toBe(1);
  await act(async () => await rstest.advanceTimersByTimeAsync(4000));
  await network.idle();
  expect(receiptPolls()).toBe(2);
});

it.each([undefined, ""])(
  "does not use a fallback or poll when the saved recipient is %s",
  async (email) => {
    rstest.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    browserAt(
      `${network.origin}/potvrzeni-objednavky?email=query-recipient@example.test&orderNumber=OBJ-QUERY-999`,
    );
    const order: CustomerOrder = {
      ...savedOrder,
      contact: email === undefined ? undefined : { ...savedOrder.contact, email },
    };

    await act(async () => {
      render(<OrderConfirmation cardGateway order={order} />);
    });
    await act(async () => {
      await rstest.advanceTimersByTimeAsync(8100);
    });
    await settleBrowser();

    expect(document.querySelector('[aria-labelledby="order-emails-title"]')).toBeNull();
    expect(network.requests).toHaveLength(0);
  },
);

it("confirms a guest order from this tab's receipt with live status and e-mail receipts", async () => {
  window.sessionStorage.setItem(
    "sf-guest-order",
    JSON.stringify({
      clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
      email: "guest@example.test",
      orderId: "guest-order-1",
      orderNumber: "OBJ-2026-0100",
    }),
  );
  await act(async () => {
    render(<GuestOrderConfirmation cardGateway orderId="guest-order-1" />);
  });

  expect(document.querySelector('[aria-labelledby="order-emails-title"]')).not.toBeNull();
  await settleBrowser();
  expect(network.requests).toHaveLength(2);
  const statusRequest = network.requests.find(
    (request) => new URL(request.url).pathname === "/api/ontos/order-status",
  );
  expect(statusRequest?.method).toBe("POST");
  expect(statusRequest?.headers.get("content-type")).toBe("application/json");
  expect(await statusRequest?.json()).toEqual({
    clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
    orderId: "guest-order-1",
  });
  const emailRequest = network.requests.find(
    (request) => new URL(request.url).pathname === "/api/ontos/order-emails",
  );
  expect(emailRequest?.method).toBe("GET");
  expect(emailRequest?.url).toBe(
    `${network.origin}/api/ontos/order-emails?email=guest%40example.test&orderNumber=OBJ-2026-0100`,
  );
});

it("DOP-14/15: refreshes guest freight from proof only, never from a stale browser receipt", async () => {
  const proof = {
    clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
    orderId: "guest-order-1",
  };
  window.sessionStorage.setItem(
    "sf-guest-order",
    JSON.stringify({
      ...proof,
      email: "guest@example.invalid",
      orderNumber: "OBJ-1",
      toptrans: { amountMinor: 99_900, currency: "CZK", pending: false },
    }),
  );
  statusPayment = { label: "COD", method: "CASH_ON_DELIVERY", status: "UNPAID" };
  statusFreight = { amountMinor: 24_000, currency: "CZK", pending: true };
  const view = render(<GuestOrderConfirmation cardGateway orderId={proof.orderId} />);
  const receipt = () => view.container.querySelector("[data-sf-live-order-status]")?.textContent;
  await waitFor(() => expect(receipt()).toContain("TOPTRANS: od 240 Kč"));
  expect(receipt()).toContain("Zatím je započtena jen cena zboží");
  expect(receipt()).toContain("Přesnou cenu dopravy vám potvrdíme dodatečně");
  expect(receipt()).not.toMatch(/999 Kč|zdarma|k úhradě/iu);
  expect(screen.queryByRole("button")).toBeNull();
  statusFreight = { amountMinor: 36_000, currency: "CZK", pending: false };
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => expect(receipt()).toContain("TOPTRANS: 360 Kč"));
  expect(receipt()?.match(/360 Kč/gu)).toHaveLength(1);
  expect(receipt()).not.toMatch(/999 Kč|240 Kč|dodatečně|600 Kč/u);
  const reads = network.requests.filter(
    (request) => new URL(request.url).pathname === "/api/ontos/order-status",
  );
  expect(await Promise.all(reads.map((request) => request.json()))).toEqual([proof, proof]);
});

it("DOP-14: the signed-in confirmation shows only the goods as booked and no free shipping", () => {
  const order: CustomerOrder = {
    ...savedOrder,
    contact: { ...savedOrder.contact, email: "" },
    lines: [
      {
        productId: "item",
        productName: "Item",
        quantity: 500,
        sku: "A",
        unitPriceMinor: 1000,
        vatRate: 21,
      },
    ],
    payment: { label: "COD", method: "CASH_ON_DELIVERY", priceMinor: 0 },
    pricesIncludeVat: false,
    shipping: {
      fromMinor: 24_000,
      label: "Toptrans",
      method: "TOPTRANS",
      priceMinor: 0,
      vatRate: 21,
    },
    totalMinor: 605_000,
    totalVatMinor: 105_000,
  };
  render(<OrderConfirmation cardGateway order={order} />);
  expect(screen.getByText("od 240 Kč")).toBeTruthy();
  expect(screen.getByText(/Přesnou cenu dopravy vám potvrdíme dodatečně/u)).toBeTruthy();
  expect(screen.getByText("Zboží s DPH bez dopravy").nextElementSibling?.textContent).toMatch(
    /6\s050,00\sKč/u,
  );
  expect(document.body.textContent).not.toMatch(/zdarma|Celkem s DPH|k úhradě|6\s290/iu);
  expect(screen.queryByRole("button")).toBeNull();
});

it("shows a guest the note the order carries", async () => {
  window.sessionStorage.setItem(
    "sf-guest-order",
    JSON.stringify({
      clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
      email: "guest@example.test",
      note: "Zvonit dvakrát.\nVrata jsou ze dvora.",
      orderId: "guest-order-1",
      orderNumber: "OBJ-2026-0100",
    }),
  );
  await act(async () => {
    render(<GuestOrderConfirmation cardGateway orderId="guest-order-1" />);
  });
  expect(document.querySelector("#guest-order-note-title")).not.toBeNull();
  await settleBrowser();
});

it("does not promise a guest e-mail on empty polls and shows a later skipped receipt", async () => {
  rstest.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  emailReply = () => Response.json({ deliveries: [], enabled: true });
  window.sessionStorage.setItem(
    "sf-guest-order",
    JSON.stringify({
      clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
      email: "guest@example.invalid",
      orderId: "guest-order-1",
      orderNumber: "OBJ-2026-0100",
    }),
  );
  render(<GuestOrderConfirmation cardGateway orderId="guest-order-1" />);
  await act(async () => await network.idle());
  expect(receiptPolls()).toBe(1);
  await act(async () => await rstest.advanceTimersByTimeAsync(4000));
  await settleBrowser();

  emailReply = () =>
    Response.json({
      deliveries: [{ event: "ORDER_CREATED", sentAt: null, status: "SKIPPED" }],
      enabled: true,
    });
  await act(async () => await rstest.advanceTimersByTimeAsync(4000));
  await act(async () => await network.idle());
  expect(receiptPolls()).toBe(3);
  await waitFor(() =>
    expect(document.querySelectorAll('[aria-labelledby="order-emails-title"] li')).toHaveLength(1),
  );
});

it("says a shop that sends no order e-mails sends none, and stops asking", async () => {
  rstest.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  emailReply = () => Response.json({ deliveries: [], enabled: false });
  window.sessionStorage.setItem(
    "sf-guest-order",
    JSON.stringify({
      clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
      email: "guest@example.invalid",
      orderId: "guest-order-1",
      orderNumber: "OBJ-2026-0100",
    }),
  );
  render(<GuestOrderConfirmation cardGateway orderId="guest-order-1" />);
  await act(async () => await network.idle());
  expect(receiptPolls()).toBe(1);
  const asked = receiptPolls();
  await act(async () => await rstest.advanceTimersByTimeAsync(12_000));
  await settleBrowser();
  expect(receiptPolls()).toBe(asked);
});

it("shows a loading placeholder before the browser reads its guest receipt", () => {
  const markup = renderToString(<GuestOrderConfirmation cardGateway orderId="guest-order-1" />);
  expect(
    document.createRange().createContextualFragment(markup).querySelector("output"),
  ).not.toBeNull();
  expect(network.requests).toHaveLength(0);
});

it("does not confirm a guest order that this tab did not place", async () => {
  window.sessionStorage.setItem(
    "sf-guest-order",
    JSON.stringify({
      clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
      email: "guest@example.test",
      orderId: "other-order",
      orderNumber: "OBJ-2026-0101",
    }),
  );
  await act(async () => {
    render(<GuestOrderConfirmation cardGateway orderId="guest-order-1" />);
  });
  await settleBrowser();
  expect(network.requests).toHaveLength(0);
});

const cardPayment = (status: "PENDING" | "PAID" | "FAILED" | "CANCELLED") => ({
  label: "Platba kartou (demo)",
  method: "ONLINE_GATEWAY",
  priceMinor: 0,
  status,
});
const storeGuestReceipt = () =>
  window.sessionStorage.setItem(
    "sf-guest-order",
    JSON.stringify({
      clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
      email: "guest@example.test",
      orderId: "guest-order-1",
      orderNumber: "OBJ-2026-0100",
    }),
  );

it.each(["PENDING", "FAILED", "CANCELLED"] as const)(
  "offers a signed-in customer to pay an unpaid card order again (payment %s)",
  async (status) => {
    await act(async () => {
      render(
        <OrderConfirmation cardGateway order={{ ...savedOrder, payment: cardPayment(status) }} />,
      );
    });
    await act(async () => {
      screen.getByRole("button").click();
    });
    await screen.findByRole("alert");
    const start = network.requests.find(
      (request) => new URL(request.url).pathname === "/api/ontos/payments/mock/start",
    );
    expect(await start?.json()).toEqual({ orderId: "saved-order-id" });
  },
);

it("offers no payment for a paid card payment, and says it is paid", async () => {
  await act(async () => {
    render(
      <OrderConfirmation cardGateway order={{ ...savedOrder, payment: cardPayment("PAID") }} />,
    );
  });
  expect(screen.queryByRole("button")).toBeNull();
});

it("offers no payment for a cancelled order, even when its card payment was cancelled", async () => {
  await act(async () => {
    render(
      <OrderConfirmation
        cardGateway
        order={{ ...savedOrder, payment: cardPayment("CANCELLED"), status: "CANCELLED" }}
      />,
    );
  });
  expect(screen.queryByRole("button")).toBeNull();
});

it("offers no card payment where the demo gateway is switched off, even for an unpaid card order", async () => {
  await act(async () => {
    render(
      <OrderConfirmation
        cardGateway={false}
        order={{ ...savedOrder, payment: cardPayment("PENDING") }}
      />,
    );
  });
  expect(screen.queryByRole("button")).toBeNull();
});

it("tells a guest whose card payment was cancelled on the gateway that it was not completed, and offers to pay", async () => {
  statusPayment = { label: "Platba kartou (demo)", method: "ONLINE_GATEWAY", status: "CANCELLED" };
  storeGuestReceipt();
  await act(async () => {
    render(<GuestOrderConfirmation cardGateway orderId="guest-order-1" />);
  });
  await screen.findByRole("button");
});

it("tells a guest the failed card payment was not completed and opens the gateway with the receipt's proof", async () => {
  statusPayment = { label: "Platba kartou (demo)", method: "ONLINE_GATEWAY", status: "FAILED" };
  storeGuestReceipt();
  await act(async () => {
    render(<GuestOrderConfirmation cardGateway orderId="guest-order-1" />);
  });
  await screen.findByRole("button");
  await act(async () => {
    screen.getByRole("button").click();
  });
  await screen.findByRole("alert");
  const start = network.requests.find(
    (request) => new URL(request.url).pathname === "/api/ontos/payments/mock/start",
  );
  expect(await start?.json()).toEqual({
    clientRequestId: "sf-12345678-1234-4234-8234-123456789abc",
    orderId: "guest-order-1",
  });
});

it("PLT-05 resumes a pending Comgate payment without offering another method", async () => {
  await act(async () => {
    render(
      <OrderConfirmation
        cardGateway
        order={{ ...savedOrder, payment: cardPayment("PENDING") }}
        paymentGateway="comgate"
      />,
    );
  });
  expect(screen.getByRole("button").textContent).toContain("Pokračovat v platbě");
  expect(screen.queryByText("Změnit způsob platby")).toBeNull();
});

it("PLT-05 a guest explicitly confirms the fee and new total then refreshes the same order", async () => {
  statusPayment = { label: "Kartou", method: "ONLINE_GATEWAY", status: "FAILED" };
  storeGuestReceipt();
  const orderId = "guest-order-1";
  const confirmation = {
    expectedPaymentPriceMinor: 4000,
    expectedTotalMinor: 117_000,
    paymentMethod: "CASH_ON_DELIVERY",
  };
  changeReply = () => Response.json({ options: [confirmation], orderId });
  await act(async () => {
    render(<GuestOrderConfirmation cardGateway orderId={orderId} paymentGateway="comgate" />);
  });
  const change = await screen.findByRole("button", { name: "Změnit způsob platby" });
  await act(async () => {
    change.click();
  });
  const choice = await screen.findByRole("radio");
  const confirm = screen.getByRole("button", { name: "Potvrdit změnu platby" });
  expect(confirm.hasAttribute("disabled")).toBe(true);
  expect(choice.closest("label")?.textContent?.replaceAll(/\s/gu, "")).toContain("40,00Kč");
  expect(choice.closest("label")?.textContent?.replaceAll(/\s/gu, "")).toContain("1170,00Kč");
  await act(async () => {
    choice.click();
  });
  changeReply = () => {
    statusPayment = { label: "Dobírka", method: "CASH_ON_DELIVERY", status: "UNPAID" };
    return Response.json({ changed: confirmation, orderId });
  };
  await act(async () => {
    confirm.click();
  });
  await waitFor(() =>
    expect(document.querySelector("[data-sf-live-order-status]")?.textContent).toContain("Dobírka"),
  );
  expect(document.querySelector("[data-sf-payment-due]")).toBeNull();
  const changes = network.requests.filter(({ url }) => url.endsWith("/comgate/change"));
  const proof = { clientRequestId: "sf-12345678-1234-4234-8234-123456789abc", orderId };
  expect(await Promise.all(changes.map(async (request) => await request.json()))).toEqual([
    proof,
    { ...proof, confirmation },
  ]);
});

const comgateCalls = () =>
  network.requests
    .map(({ url }) => new URL(url).pathname)
    .filter((path) => /\/comgate\/(?:start|status)$/u.test(path));

it("goes to Comgate by itself right after the order is placed, and only once", async () => {
  statusPayment = { label: "Kartou", method: "ONLINE_GATEWAY", status: "PENDING" };
  storeGuestReceipt();
  browserAt(`${network.origin}/cs/potvrzeni-objednavky?order=guest-order-1&payment=comgate`);
  comgateReply = () => Response.json({ paymentRedirectUrl: `${network.origin}/gateway?id=CG-1` });
  const left = Promise.withResolvers<{ href: string; search: string }>();
  const assign = rstest.spyOn(window.location, "assign").mockImplementation((href) => {
    left.resolve({ href: String(href), search: window.location.search });
  });
  try {
    render(<GuestOrderConfirmation cardGateway orderId="guest-order-1" paymentGateway="comgate" />);
    // The page the shopper returns to no longer starts a payment.
    expect(await left.promise).toEqual({
      href: `${network.origin}/gateway?id=CG-1`,
      search: "?order=guest-order-1",
    });
    await act(async () => await network.idle());
    expect(comgateCalls()).toEqual(["/api/ontos/payments/comgate/start"]);
  } finally {
    assign.mockRestore();
  }
});

it("asks Comgate for the result when a guest returns, and shows it at once", async () => {
  statusPayment = { label: "Kartou", method: "ONLINE_GATEWAY", status: "PENDING" };
  storeGuestReceipt();
  browserAt(`${network.origin}/cs/potvrzeni-objednavky?order=guest-order-1`);
  comgateReply = () => {
    statusPayment = { label: "Kartou", method: "ONLINE_GATEWAY", status: "PAID" };
    return Response.json({ paymentStatus: "PAID" });
  };
  render(<GuestOrderConfirmation cardGateway orderId="guest-order-1" paymentGateway="comgate" />);
  await waitFor(() => expect(comgateCalls()).toEqual(["/api/ontos/payments/comgate/status"]));
  await waitFor(() =>
    expect(document.querySelector("[data-sf-live-order-status]")?.textContent).toContain(
      "Zaplaceno",
    ),
  );
  expect(document.querySelector("[data-sf-payment-due]")).toBeNull();
});

it.each([
  ["still payable", () => Response.json({ paymentStatus: "PENDING" }), "PENDING"],
  ["already paid", () => Response.json({ message: "Zaplaceno" }, { status: 409 }), "PAID"],
] as const)(
  "Back after a retry, now %s, replaces the restored page's cancelled payment",
  async (_state, reply, now) => {
    statusPayment = { label: "Kartou", method: "ONLINE_GATEWAY", status: "CANCELLED" };
    storeGuestReceipt();
    browserAt(`${network.origin}/cs/potvrzeni-objednavky?order=guest-order-1`);
    render(<GuestOrderConfirmation cardGateway orderId="guest-order-1" paymentGateway="comgate" />);
    await screen.findByRole("button", { name: "Změnit způsob platby" });
    expect(comgateCalls()).toEqual([]);
    comgateReply = () => {
      statusPayment = { label: "Kartou", method: "ONLINE_GATEWAY", status: now };
      return reply();
    };
    const restored = new Event("pageshow");
    Object.defineProperty(restored, "persisted", { value: true });
    act(() => {
      window.dispatchEvent(restored);
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Změnit způsob platby" })).toBeNull(),
    );
    expect(comgateCalls()).toEqual(["/api/ontos/payments/comgate/status"]);
  },
);
