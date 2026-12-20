import { cleanup, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "@rstest/core";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";
import { LiveOrderStatus } from "@/features/checkout/live-order-status";

const orderId = "e12a77c6-c624-46bf-88fe-13d8c386e099";
const clientRequestId = "sf-12345678-1234-4234-8234-123456789abc";

const statusTextOf = (container: HTMLElement) =>
  container.querySelector("[data-sf-live-order-status]")?.textContent?.trim() ?? "";

describe("LiveOrderStatus", () => {
  it("shows the current owner status label from the BFF", async () => {
    const network = await serveHttp(() =>
      Response.json({
        final: false,
        statusLabel: "Zpracovává se",
        updatedAt: "2026-10-20T21:40:00.000Z",
      }),
    );
    try {
      browserAt(network.origin);
      const { container } = render(
        <LiveOrderStatus cardGateway clientRequestId={clientRequestId} orderId={orderId} />,
      );
      expect(statusTextOf(container)).toBeTruthy();
      await waitFor(() => expect(screen.getByText("Zpracovává se")).toBeDefined());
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

  it("handles a not-yet-known order and a failed read", async () => {
    let status = 404;
    const network = await serveHttp(() => Response.json({}, { status }));
    try {
      browserAt(network.origin);
      const first = render(
        <LiveOrderStatus cardGateway clientRequestId={clientRequestId} orderId={orderId} />,
      );
      const loading = statusTextOf(first.container);
      expect(loading).toBeTruthy();
      await waitFor(() => expect(statusTextOf(first.container)).not.toBe(loading));
      const missing = statusTextOf(first.container);
      expect(missing).toBeTruthy();
      cleanup();
      await network.idle();

      status = 503;
      const second = render(
        <LiveOrderStatus cardGateway clientRequestId={clientRequestId} orderId={orderId} />,
      );
      const nextLoading = statusTextOf(second.container);
      await waitFor(() => expect(statusTextOf(second.container)).not.toBe(nextLoading));
      const failed = statusTextOf(second.container);
      expect(failed).toBeTruthy();
      expect(failed).not.toBe(missing);
    } finally {
      cleanup();
      await network.idle();
      await network.close();
    }
  });
});
