import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";

import { marketRequestHeaders } from "@/ontos/market-locale";
import { StaffSessionBanner, StaffSessionWatch } from "@/components/staff-session-banner";
import { browserAt, serveHttp } from "../support/http";

const acting = {
  customerName: "Jan Zákazník",
  expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
  staffName: "Eva Obsluha",
  testOrders: true,
};
let network: Awaited<ReturnType<typeof serveHttp>>;
let status: number;
let left: PromiseWithResolvers<string>;
let assigned: string[];

beforeEach(async () => {
  status = 200;
  assigned = [];
  left = Promise.withResolvers();
  network = await serveHttp(() => new Response("{}", { status }));
  browserAt(`${network.origin}/cs`);
  rstest.spyOn(window.location, "assign").mockImplementation((url) => {
    assigned.push(String(url));
    left.resolve(String(url));
  });
  window.localStorage.setItem("akros-demo-cart-v3:CZ", "customer cart");
});

afterEach(async () => {
  cleanup();
  rstest.restoreAllMocks();
  window.localStorage.clear();
  await network.close();
});

it("names the customer, the staff member and the test orders", () => {
  render(<StaffSessionBanner acting={acting} />);
  const banner = screen.getByRole("alert");
  expect(banner.textContent).toContain(
    "Jste přihlášen jako zákazník Jan Zákazník (zástup obsluhy Eva Obsluha)",
  );
  expect(banner.textContent).toContain("TESTOVACÍ OBJEDNÁVKA");
});

it("still warns when the owner could not say who acts", () => {
  render(<StaffSessionBanner />);
  expect(screen.getByRole("alert").textContent).toContain("zástup obsluhy");
});

it("signs out on Ukončit and leaves nothing of the customer in the browser", async () => {
  render(<StaffSessionBanner acting={acting} />);
  await userEvent.click(screen.getByRole("button", { name: "Ukončit" }));
  expect(await left.promise).toBe("/cs");
  const [request] = network.requests;
  expect(await request.json()).toEqual({ operation: "logout" });
  expect(window.localStorage.getItem("akros-demo-cart-v3:CZ")).toBeNull();
});

it("stays when the sign-out failed", async () => {
  status = 503;
  render(<StaffSessionBanner acting={acting} />);
  await userEvent.click(screen.getByRole("button", { name: "Ukončit" }));
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain("Ukončení se nepodařilo"),
  );
  expect(assigned).toEqual([]);
});

it("leaves the customer by itself when the session's time is up", async () => {
  render(
    <StaffSessionBanner
      acting={{ ...acting, expiresAt: new Date(Date.now() + 50).toISOString() }}
    />,
  );
  expect(await left.promise).toBe("/cs");
});

describe("a session all tabs share", () => {
  const cookie = "akros-staff-session";
  beforeEach(() => {
    browserAt("https://shop.example/cs");
    window.localStorage.setItem("akros-demo-cart-v3:CZ", "customer cart");
  });
  afterEach(async () => {
    await window.cookieStore.delete(cookie);
  });

  it("loads a tab again once another staff session replaced the one it shows", async () => {
    await window.cookieStore.set(cookie, "first");
    render(<StaffSessionWatch shown="first" />);
    window.dispatchEvent(new Event("focus"));
    expect(assigned).toEqual([]);
    await window.cookieStore.set(cookie, "second");
    expect(await left.promise).toBe("/cs");
    expect(window.localStorage.getItem("akros-demo-cart-v3:CZ")).toBeNull();
    // Until it has loaded again, the tab still names the session it shows, so the server refuses its writes.
    expect(marketRequestHeaders()).toMatchObject({ "x-akros-staff-session": "first" });
  });

  it("loads an ordinary tab again once a staff session started", async () => {
    render(<StaffSessionWatch shown="" />);
    expect(marketRequestHeaders()).not.toHaveProperty("x-akros-staff-session");
    window.dispatchEvent(new Event("focus"));
    expect(assigned).toEqual([]);
    await window.cookieStore.set(cookie, "first");
    expect(await left.promise).toBe("/cs");
  });
});
