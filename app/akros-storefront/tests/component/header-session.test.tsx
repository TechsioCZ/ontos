import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { useHeaderSession } from "@/features/account/header-session";
import { browserAt, serveHttp } from "../support/http";

let network: Awaited<ReturnType<typeof serveHttp>>;
let answer: () => Response;
beforeEach(async () => {
  answer = () => Response.json({ account: null, state: "anonymous" });
  network = await serveHttp(() => answer());
  browserAt(network.origin);
});
afterEach(async () => {
  cleanup();
  await network.idle();
  await network.close();
});
const comeBack = async () => {
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    await network.idle();
  });
};

it("shows a guest's tab the sign-in made in another tab when the shopper comes back to it", async () => {
  document.body.dataset.sfGuest = "";
  const { result } = renderHook(useHeaderSession);
  expect(result.current).toBe("anonymous");
  expect(network.requests).toHaveLength(0);

  await comeBack();
  expect(result.current).toBe("anonymous");
  // Both events of one return ask once.
  expect(network.requests).toHaveLength(1);

  // What cannot be read changes nothing.
  answer = () => new Response("down", { status: 503 });
  await comeBack();
  expect(result.current).toBe("anonymous");

  answer = () =>
    Response.json({
      account: { email: "buyer@example.invalid", id: "c1" },
      state: "authenticated",
    });
  await comeBack();
  await waitFor(() => expect(result.current).toBe("authenticated"));

  // A customer's tab asks no more: a session that ended is refused by the owner.
  const asked = network.requests.length;
  await comeBack();
  expect(network.requests).toHaveLength(asked);
});
