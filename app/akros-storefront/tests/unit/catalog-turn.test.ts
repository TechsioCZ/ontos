import { afterEach, describe, expect, it } from "@rstest/core";
import { inCatalogTurn, searchMemoryFilled, START_LIMIT_MS } from "@/ontos/catalog-turn";
import { catalogWorkCause, observeCatalogWork } from "@/ontos/shopper-requests";
import type { CatalogWorkWindow } from "@/ontos/shopper-requests";

afterEach(() => {
  Reflect.deleteProperty(globalThis, "ontosSearchAnswered");
});

describe("catalogue pages of one process", () => {
  it("run one after another, also behind one that failed", async () => {
    let running = 0;
    let most = 0;
    const walk = async (fails: boolean) => {
      running += 1;
      most = Math.max(most, running);
      await Promise.resolve();
      running -= 1;
      if (fails) {
        throw new Error("walk failed");
      }
      return "done";
    };
    const results = await Promise.allSettled(
      [false, true, false].map(
        async (fails) => await inCatalogTurn("crawler", async () => await walk(fails)),
      ),
    );
    expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(most).toBe(1);
  });

  it("of the search go before every crawler page that waits", async () => {
    const order: string[] = [];
    const page = (reader: "crawler" | "search", name: string) =>
      inCatalogTurn(reader, async () => {
        await Promise.resolve();
        order.push(name);
      });
    await Promise.all([
      page("crawler", "feed 1"),
      page("crawler", "feed 2"),
      page("search", "search 1"),
      page("search", "search 2"),
    ]);
    expect(order).toEqual(["feed 1", "search 1", "search 2", "feed 2"]);
  });

  it("are measured by their reader, the wait apart from the read", async () => {
    const windows: CatalogWorkWindow[] = [];
    const stop = observeCatalogWork((window) => {
      windows.push(window);
    });
    const causes = await Promise.allSettled([
      inCatalogTurn("crawler", async () => catalogWorkCause()),
      inCatalogTurn("search", async () => catalogWorkCause()),
      inCatalogTurn("search", async () => {
        throw new Error("page failed");
      }),
    ]);
    stop();
    expect(causes).toMatchObject([
      { value: { origin: "detached", reason: "crawler" } },
      { value: { origin: "detached", reason: "search" } },
      { status: "rejected" },
    ]);
    expect(catalogWorkCause()).toBeUndefined();
    const counted = windows.flatMap(({ work }) =>
      work.map(({ count, outcome, phase, reason }) => [phase, reason, outcome, count]),
    );
    expect(counted).toHaveLength(5);
    expect(counted).toEqual(
      expect.arrayContaining([
        ["turn", "crawler", "ok", 1],
        ["page", "crawler", "ok", 1],
        ["turn", "search", "ok", 2],
        ["page", "search", "ok", 1],
        ["page", "search", "failed", 1],
      ]),
    );
  });

  it("wait for the search memory only up to the start limit", async () => {
    let looks = 0;
    await searchMemoryFilled(() => {
      looks += 1;
      return looks < 3 ? START_LIMIT_MS - 1 : START_LIMIT_MS;
    });
    expect(looks).toBe(3);
  });
});
