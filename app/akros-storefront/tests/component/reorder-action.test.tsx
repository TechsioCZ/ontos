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
    <output aria-label="Cart contents">
      {cart.lines.map((line) => `${line.variantId}:${line.quantity}:${line.priceMinor}`).join(",")}
    </output>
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
const respond = (body: ReorderResolution | { message: string }, status = 200) => {
  response = Response.json(body, { status });
};

describe("repeat order", () => {
  beforeEach(async () => {
    response = new Response("No reorder response configured", { status: 500 });
    network = await serveHttp((request) => {
      if (
        request.method !== "POST" ||
        new URL(request.url).pathname !== "/api/ontos/account/reorder"
      ) {
        return new Response("Unknown endpoint", { status: 404 });
      }
      return response.clone();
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
    const button = screen.getByRole("button", { name: "Objednat znovu 2026-001" });
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    await user.dblClick(button);
    expect(await screen.findByText("Přidáno položek: 2.")).toBeTruthy();
    await settleBrowser();
    expect(network.requests).toHaveLength(1);
    const [request] = network.requests;
    expect(new URL(request.url).pathname).toBe("/api/ontos/account/reorder");
    expect(await request.json()).toEqual({ orderId: "o1" });
    expect(screen.getByLabelText("Cart contents").textContent).toBe("a:20:121,b:40:121");
    expect(screen.getByRole("link", { name: "Přejít do košíku" }).getAttribute("href")).toBe(
      "/kosik",
    );
    await user.click(button);
    await waitFor(() =>
      expect(screen.getByLabelText("Cart contents").textContent).toBe("a:40:121,b:80:121"),
    );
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
    const button = screen.getByRole("button", { name: "Objednat znovu 2026-002" });
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    await user.click(button);
    expect(await screen.findByText("OLD-1: varianta již není v nabídce.")).toBeTruthy();
    expect(screen.getByText("Přidáno položek: 1.")).toBeTruthy();
    expect(screen.getByLabelText("Cart contents").textContent).toBe("a:20:121");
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
    const button = screen.getByRole("button", { name: "Objednat znovu 2026-003" });
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    await user.click(button);
    expect(await screen.findByText("Objednávku se nepodařilo zopakovat.")).toBeTruthy();
    expect(screen.getByLabelText("Cart contents").textContent).toBe("");
  });

  it("explains an order without lines", async () => {
    render(
      <DemoCart>
        <ReorderAction lineCount={0} orderId="o4" orderNumber="2026-004" />
      </DemoCart>,
    );
    const button = await screen.findByRole("button", { name: "Objednat znovu 2026-004" });
    expect(button).toHaveProperty("disabled", true);
    const descriptionId = button.getAttribute("aria-describedby");
    expect(descriptionId).not.toBeNull();
    expect(document.querySelector(`[id="${descriptionId}"]`)?.textContent).toContain(
      "nejsou dostupné",
    );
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
    const button = screen.getByRole("button", { name: "Objednat znovu #XYZ" });
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    await user.dblClick(button);
    await entered.promise;
    await settleBrowser();
    expect(repeatOrder).toHaveBeenCalledExactlyOnceWith("o5", "default");
    result.resolve({ addedLines: 2, notices: ["Varianta ABC není skladem."] });
    expect(await screen.findByText("Přidáno položek: 2.")).toBeTruthy();
    expect(screen.getByText("Varianta ABC není skladem.")).toBeTruthy();
    await settleBrowser();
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
    await user.click(screen.getByRole("button", { name: "Objednat znovu #ERR" }));
    expect(await screen.findByText("Objednávku se nepodařilo zopakovat.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Objednat znovu #ERR" }));
    expect(await screen.findByText("Přidáno položek: 0.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Přejít do košíku" })).toBeNull();
  });
});
