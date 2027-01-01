import { stdout } from "node:process";
import { expect, it, rstest } from "@rstest/core";
import { startShop } from "../support/boot-shop";

it("measures the event loop of a started shop until the operator's window ends", async () => {
  const lines: string[] = [];
  const written = rstest.spyOn(stdout, "write").mockImplementation((chunk) => {
    if (String(chunk).includes("storefront.event-loop.window")) {
      lines.push(String(chunk));
    }
    return true;
  });
  // Shorter than one 10-second line: the only line is the one the window's end writes.
  const until = Date.now() + 6000;
  rstest.stubEnv("AKROS_TIMING_UNTIL_MS", String(until));
  // Without a revision the process observer ends at once, and every measurement with it.
  rstest.stubEnv("ONTOS_SOURCE_REVISION", "a".repeat(40));
  const shop = await startShop("akros", { associations: [], markets: [] }, () => new Response(""));
  try {
    expect(lines).toEqual([]);
    await rstest.waitFor(() => expect(lines).toHaveLength(1), { timeout: 10_000 });
    expect(Date.now()).toBeGreaterThanOrEqual(until - 50);
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      activeMs: expect.any(Number),
      at: expect.any(Number),
      event: "storefront.event-loop.window",
      idleMs: expect.any(Number),
      pid: process.pid,
      utilization: expect.any(Number),
    });
  } finally {
    written.mockRestore();
    await shop.close();
  }
}, 20_000);
