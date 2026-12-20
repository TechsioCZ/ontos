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
  updatedAt: string;
}
let statusPayment: StatusPayment | null;
let startReply: () => Response;

const receiptPolls = () =>
  network.requests.filter((request) => new URL(request.url).pathname === "/api/ontos/order-emails")
    .length;

beforeEach(async () => {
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
      if (statusPayment !== null) {
        status.payment = statusPayment;
      }
      return Response.json(status);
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
