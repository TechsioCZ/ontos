import { cleanup, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "@rstest/core";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";
import { LiveOrderStatus } from "@/features/checkout/live-order-status";

const orderId = "e12a77c6-c624-46bf-88fe-13d8c386e099";
const clientRequestId = "sf-12345678-1234-4234-8234-123456789abc";

describe("LiveOrderStatus", () => {
  it.each(["CASH_ON_DELIVERY", "BANK_TRANSFER_ADVANCE"])(
    "does not infer settlement or arrears from a delivered %s order",
    async (method) => {
      const network = await serveHttp(() =>
        Response.json({
          final: true,
          payment: { label: method, method, status: "UNPAID" },
          status: "DELIVERED",
          statusLabel: "Done",
          updatedAt: "2026-10-20T21:40:00.000Z",
        }),
      );
      try {
        browserAt(network.origin);
        render(<LiveOrderStatus cardGateway clientRequestId={clientRequestId} orderId={orderId} />);
        const output = screen.getByRole("status");
        await waitFor(() =>
          expect(output.textContent).toContain(
            method === "CASH_ON_DELIVERY" ? "Dobírka" : "Bankovní převod",
          ),
        );
        expect(output.textContent).not.toMatch(/Neuhrazeno|Zaplaceno/u);
      } finally {
        cleanup();
        await network.idle();
        await network.close();
      }
    },
  );

  it("clears the previous order's retry while the next confirmation loads", async () => {
    const late: PromiseWithResolvers<void> = Promise.withResolvers();
    let attempt = 0;
    const network = await serveHttp(async () => {
      attempt += 1;
      if (attempt === 2) {
        await late.promise;
      } else if (attempt > 2) {
        return new Response(null, { status: 404 });
      }
      return Response.json({
        final: false,
        payment: { label: "Card", method: "ONLINE_GATEWAY", status: "FAILED" },
        status: "NEW",
        statusLabel: "New",
        updatedAt: "2026-10-20T21:40:00.000Z",
      });
    });
    try {
      browserAt(network.origin);
      const view = render(
        <LiveOrderStatus cardGateway clientRequestId={clientRequestId} orderId={orderId} />,
      );
      await screen.findByRole("button");
      window.dispatchEvent(new Event("focus"));
      await waitFor(() => expect(network.requests).toHaveLength(2));
      view.rerender(
        <LiveOrderStatus cardGateway clientRequestId="next-request" orderId="next-order" />,
      );
      expect(screen.queryByRole("button")).toBeNull();
      expect(screen.getByRole("status").querySelector("strong")).toBeNull();
      await waitFor(() => expect(network.requests).toHaveLength(3));
      expect(await network.requests.at(-1)?.json()).toEqual({
        clientRequestId: "next-request",
        orderId: "next-order",
      });
      late.resolve();
      await network.idle();
      expect(screen.queryByRole("button")).toBeNull();
      expect(screen.getByRole("status").querySelector("strong")).toBeNull();
    } finally {
      late.resolve();
      cleanup();
      await network.idle();
      await network.close();
    }
  });

  it("requests the current owner status from the BFF", async () => {
    const network = await serveHttp(() =>
      Response.json({
        final: false,
        statusLabel: "Zpracovává se",
        updatedAt: "2026-10-20T21:40:00.000Z",
      }),
    );
    try {
      browserAt(network.origin);
      render(<LiveOrderStatus cardGateway clientRequestId={clientRequestId} orderId={orderId} />);
      const status = screen.getByRole("status");
      expect(status.getAttribute("aria-live")).toBe("polite");
      await waitFor(() => expect(status.querySelector("strong")).not.toBeNull());
      expect(network.requests).toHaveLength(1);
      await network.idle();
      const [request] = network.requests;
      expect(request).toBeDefined();
      if (request === undefined) {
        throw new Error("The rendered status did not send an HTTP request");
      }
      expect(new URL(request.url).pathname).toBe("/api/ontos/order-status");
      expect(request.method).toBe("POST");
      expect(await request.json()).toEqual({ clientRequestId, orderId });
    } finally {
      cleanup();
      await network.idle();
      await network.close();
    }
  });

  it.each([404, 503])("recovers on focus after a %i response", async (status) => {
    let attempts = 0;
    const network = await serveHttp(() => {
      attempts += 1;
      return attempts === 2
        ? Response.json({
            final: true,
            statusLabel: "ready",
            updatedAt: "2026-10-20T21:40:00.000Z",
          })
        : Response.json({}, { status });
    });
    try {
      browserAt(network.origin);
      render(<LiveOrderStatus cardGateway clientRequestId={clientRequestId} orderId={orderId} />);
      const output = screen.getByRole("status");
      await waitFor(() => expect(attempts).toBe(1));
      await network.idle();
      expect(output.querySelector("strong")).toBeNull();
      await waitFor(() => {
        window.dispatchEvent(new Event("focus"));
        expect(output.querySelector("strong")).not.toBeNull();
      });
      expect(network.requests).toHaveLength(2);
    } finally {
      cleanup();
      await network.idle();
      await network.close();
    }
  });
});
