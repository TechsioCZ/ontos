import { setTimeout as delay } from "node:timers/promises";
import { settleBrowser } from "../support/browser";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { Toaster, toaster } from "@techsio/ui-kit/molecules/toast";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import type { CartLine } from "@/features/cart/cart-state";
import { ReorderAction } from "@/features/account/reorder-action";
import type { ReorderResult, RepeatOrder } from "@/features/account/reorder-action";
import type { ReorderResolution } from "@/ontos/reorder";
import { browserAt, serveHttp } from "../support/http";

const CurrentCart = () => {
  const { cart } = useCart();
  return (
    <data
      data-testid="lines"
      value={JSON.stringify(
        cart.lines.map(({ priceMinor, quantity, variantId }) => ({
          priceMinor,
          quantity,
          variantId,
        })),
      )}
    />
  );
};

const DemoCart = ({ children }: { children: ReactNode }) => (
  <CartProvider storage={null}>
    {children}
    <Toaster />
  </CartProvider>
);

const line = (variantId: string, quantity: number): CartLine => ({
  imageAlt: "Šrouby",
  imageSrc: "/srouby.png",
  minimumQuantity: 10,
  name: "Šrouby",
  priceMinor: 121,
  productId: "p",
  quantity,
  sku: `SKU-${variantId}`,
  slug: "srouby",
  stockCount: 1000,
  unit: "ks",
  variantId,
});
let network: Awaited<ReturnType<typeof serveHttp>>;
let response: Response;
let answer: (request: Request) => Response | Promise<Response>;
const respond = (body: ReorderResolution | { message: string }, status = 200) => {
  response = Response.json(body, { status });
};

describe("repeat order", () => {
  beforeEach(async () => {
    response = new Response("No reorder response configured", { status: 500 });
    answer = () => response.clone();
    network = await serveHttp((request) => {
      if (
        request.method !== "POST" ||
        new URL(request.url).pathname !== "/api/ontos/account/reorder"
      ) {
        return new Response("Unknown endpoint", { status: 404 });
      }
      return answer(request);
    });
    browserAt(network.origin);
  });
  afterEach(async () => {
    act(() => toaster.remove("sf-reorder-feedback"));
    cleanup();
    await network.idle();
    await network.close();
  });

  it("puts the resolved OntOS order lines into the active cart and merges a repeat", async () => {
    const resolution = { items: [line("a", 20), line("b", 40)], skipped: [] };
    respond(resolution);
    render(
      <DemoCart>
        <ReorderAction lineCount={2} orderId="o1" orderNumber="2026-001" />
        <CurrentCart />
      </DemoCart>,
    );
    const user = userEvent.setup();
    const button = screen.getByRole("button");
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    await user.dblClick(button);
    await screen.findByRole("link");
    await settleBrowser();
    expect(network.requests).toHaveLength(1);
    const [request] = network.requests;
    expect(new URL(request.url).pathname).toBe("/api/ontos/account/reorder");
    expect(await request.json()).toEqual({ orderId: "o1" });
    expect(JSON.parse(screen.getByTestId<HTMLDataElement>("lines").value)).toEqual([
      { priceMinor: 121, quantity: 20, variantId: "a" },
      { priceMinor: 121, quantity: 40, variantId: "b" },
    ]);
    expect(screen.getByRole("link").getAttribute("href")).toBe("/kosik");
    await user.click(button);
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId<HTMLDataElement>("lines").value)).toEqual([
        { priceMinor: 121, quantity: 40, variantId: "a" },
        { priceMinor: 121, quantity: 80, variantId: "b" },
      ]),
    );
  });

  it("adds the reordered lines when the response arrives after more than ten seconds", async () => {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = rstest
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((milliseconds) =>
        nativeTimeout(Math.max(1, Math.ceil(milliseconds / 50))),
      );
    answer = async () => {
      await delay(250);
      return Response.json({ items: [line("slow", 20)], skipped: [] });
    };
    try {
      render(
        <DemoCart>
          <ReorderAction lineCount={1} orderId="slow" orderNumber="2026-010" />
          <CurrentCart />
        </DemoCart>,
      );
      const user = userEvent.setup();
      const button = screen.getByRole("button");
      await waitFor(() => expect(button).toHaveProperty("disabled", false));
      await user.click(button);
      await screen.findByRole("link");
      expect(JSON.parse(screen.getByTestId<HTMLDataElement>("lines").value)).toEqual([
        { priceMinor: 121, quantity: 20, variantId: "slow" },
      ]);
      expect(document.querySelector('[data-type="error"]')).toBeNull();
    } finally {
      timeout.mockRestore();
    }
  });

  it("reports lines OntOS no longer offers and adds the rest", async () => {
    respond({ items: [line("a", 20)], skipped: [{ reason: "not-offered", sku: "OLD-1" }] });
    render(
      <DemoCart>
        <ReorderAction orderId="o2" orderNumber="2026-002" />
        <CurrentCart />
      </DemoCart>,
    );
    const user = userEvent.setup();
    const button = screen.getByRole("button");
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    await user.click(button);
    await screen.findByRole("link");
    expect(screen.getByRole("listitem").textContent).toContain("OLD-1");
    expect(JSON.parse(screen.getByTestId<HTMLDataElement>("lines").value)).toEqual([
      { priceMinor: 121, quantity: 20, variantId: "a" },
    ]);
  });

  it("never changes the cart when OntOS cannot resolve the order", async () => {
    respond({ message: "outage" }, 503);
    render(
      <DemoCart>
        <ReorderAction orderId="o3" orderNumber="2026-003" />
        <CurrentCart />
      </DemoCart>,
    );
    const user = userEvent.setup();
    const button = screen.getByRole("button");
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    await user.click(button);
    await waitFor(() => expect(network.requests).toHaveLength(1));
    await waitFor(() => expect(document.querySelector('[data-type="error"]')).not.toBeNull());
    expect(JSON.parse(screen.getByTestId<HTMLDataElement>("lines").value)).toEqual([]);
    expect(screen.getByText("Objednávku se nepodařilo zopakovat.")).toBeTruthy();
    expect(screen.getByText("Zkuste to znovu.")).toBeTruthy();
    expect(button).toHaveProperty("disabled", false);
    await act(async () => await network.idle());
  });

  it("explains an order without lines", async () => {
    render(
      <DemoCart>
        <ReorderAction lineCount={0} orderId="o4" orderNumber="2026-004" />
      </DemoCart>,
    );
    const button = await screen.findByRole("button");
    expect(button).toHaveProperty("disabled", true);
    const descriptionId = button.getAttribute("aria-describedby");
    expect(descriptionId).not.toBeNull();
    expect(document.querySelector(`[id="${descriptionId}"]`)).not.toBeNull();
  });

  it("passes the exact order and cart once to an injected service and shows its restrictions", async () => {
    const entered = Promise.withResolvers<boolean>();
    const result = Promise.withResolvers<ReorderResult>();
    const repeatOrder = rstest.fn<RepeatOrder>(() => {
      entered.resolve(true);
      return result.promise;
    });
    render(
      <DemoCart>
        <ReorderAction orderId="o5" orderNumber="#XYZ" repeatOrder={repeatOrder} />
      </DemoCart>,
    );
    const user = userEvent.setup();
    const button = screen.getByRole("button");
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    await user.dblClick(button);
    await entered.promise;
    await settleBrowser();
    expect(repeatOrder).toHaveBeenCalledExactlyOnceWith("o5", "default");
    result.resolve({ addedLines: 2, notices: ["Varianta ABC není skladem."] });
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    await screen.findByRole("listitem");
    expect(screen.getByRole("link").getAttribute("href")).toBe("/kosik");
    expect(network.requests).toHaveLength(0);
  });

  it("offers retry after service failure without claiming success", async () => {
    const repeatOrder = rstest
      .fn<RepeatOrder>()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValue({ addedLines: 0, notices: ["Zboží již není v nabídce."] });
    render(
      <DemoCart>
        <ReorderAction orderId="o6" orderNumber="#ERR" repeatOrder={repeatOrder} />
      </DemoCart>,
    );
    const user = userEvent.setup();
    const retry = screen.getByRole("button");
    await user.click(retry);
    await waitFor(() => expect(document.querySelector('[data-type="error"]')).not.toBeNull());
    expect(repeatOrder).toHaveBeenCalledTimes(1);
    await user.click(retry);
    await screen.findByRole("listitem");
    expect(repeatOrder).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("link")).toBeNull();
  });
});
