import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "@rstest/core";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { publicAppRouterInstance } from "next/dist/client/components/app-router-instance";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { HeaderSearch } from "@/components/header-search";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront } from "../support/storefront";

it("stops automatic retries with usable hits but missing content, and lets the next search recover", async () => {
  let asks = 0;
  const network = await serveHttp((request) => {
    if (new URL(request.url).pathname !== "/api/ontos/search") {
      return Response.json({ state: "anonymous" });
    }
    asks += 1;
    const categories = [{ id: "c", name: "DIN", slug: "din", trail: "" }];
    return Response.json({
      categories,
      items: [],
      total: 0,
      ...(asks <= 9
        ? { partial: true }
        : { content: [{ kind: "article", name: "DIN guide", path: "/blog/din" }] }),
    });
  });
  try {
    browserAt(`${network.origin}/cs`);
    const user = userEvent.setup();
    renderStorefront(
      <AppRouterContext.Provider value={publicAppRouterInstance}>
        <HeaderSearch />
      </AppRouterContext.Provider>,
    );
    const input = screen.getByRole("combobox");
    await user.type(input, "di");
    await waitFor(() => expect(asks).toBe(9), { timeout: 8000 });
    // Let another retry interval elapse. A tenth automatic ask would falsely complete the old query.
    await act(async () => await delay(500));
    expect(asks).toBe(9);
    expect(screen.getByRole("option").textContent).toBe("DIN");
    expect(screen.queryByRole("link")).toBeNull();
    await user.type(input, "n");
    expect(await screen.findByText("DIN guide")).toBeTruthy();
    expect(screen.getByRole("link").getAttribute("href")).toBe("/cs/vyhledavani?q=din");
    expect(asks).toBe(10);
  } finally {
    cleanup();
    await network.idle();
    await network.close();
  }
}, 12_000);
