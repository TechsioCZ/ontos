import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import {
  refreshHeaderSession,
  useCheckoutAccount,
  useHeaderSession,
} from "@/features/account/header-session";
import { browserAt, serveHttp } from "../support/http";

let network: Awaited<ReturnType<typeof serveHttp>>;
let answer: () => Response | Promise<Response>;
const customer = (id: string) =>
  Response.json({ account: { email: `${id}@example.invalid`, id }, state: "authenticated" });
const nobody = () => Response.json({ account: null, state: "anonymous" });
beforeEach(async () => {
  sessionStorage.clear();
  answer = () => Response.json({ account: null, state: "anonymous" });
  network = await serveHttp(() => answer());
  browserAt(network.origin);
});
afterEach(async () => {
  rstest.useRealTimers();
  Reflect.deleteProperty(document, "visibilityState");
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

  // A customer's tab asks as well: a sign-out elsewhere takes the cookie along, so no owner would ever refuse it.
  const asked = network.requests.length;
  await comeBack();
  expect(network.requests).toHaveLength(asked + 1);
  expect(result.current).toBe("authenticated");
});

/** Without waiting for an answer. */
const lookAgain = () => {
  act(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
};
const signedInAs = async (id: string) => {
  delete document.body.dataset.sfGuest;
  answer = () => customer(id);
  const view = renderHook(() => ({ account: useCheckoutAccount(), session: useHeaderSession() }));
  await waitFor(() => expect(view.result.current.account?.email).toBe(`${id}@example.invalid`));
  await network.idle();
  return view.result;
};

it("shows a customer's tab the sign-out and the other customer from another tab", async () => {
  const result = await signedInAs("a");
  answer = () => customer("b");
  await comeBack();
  expect(result.current.account).toMatchObject({ email: "b@example.invalid" });
  answer = nobody;
  await comeBack();
  expect(result.current).toMatchObject({ account: { email: null }, session: "anonymous" });
});

it("moves nothing on the page when the same customer comes back, or nobody can say who it is", async () => {
  const result = await signedInAs("a");
  const { account } = result.current;
  await comeBack();
  expect(result.current.account).toBe(account);
  answer = () => new Response("down", { status: 503 });
  await comeBack();
  answer = () => new Response("not json");
  await comeBack();
  expect(network.requests).toHaveLength(4);
  expect(result.current.account).toBe(account);
});

it.each([
  ["an unfinished registration", () => Response.json({ account: null, state: "enrollment" })],
  ["an unknown state", () => new Response("down", { status: 503 })],
])("asks again in a tab that shows %s", async (_, first) => {
  delete document.body.dataset.sfGuest;
  answer = first;
  const { result } = renderHook(useHeaderSession);
  await act(async () => {
    await network.idle();
  });
  expect(network.requests).toHaveLength(1);
  answer = () => customer("a");
  await comeBack();
  expect(result.current).toBe("authenticated");
});

it("joins the read of a sign-in under way instead of cutting it short", async () => {
  document.body.dataset.sfGuest = "";
  const { result } = renderHook(useHeaderSession);
  const gate = Promise.withResolvers<null>();
  answer = async () => {
    await gate.promise;
    return customer("a");
  };
  const admission = refreshHeaderSession();
  await waitFor(() => expect(network.requests).toHaveLength(1));
  answer = () => new Response("down", { status: 503 });
  lookAgain();
  gate.resolve(null);
  await act(async () => {
    await network.idle();
  });
  expect(admission.signal.aborted).toBe(false);
  expect(await admission.accountId).toBe("a");
  expect(result.current).toBe("authenticated");
  expect(network.requests).toHaveLength(1);
});

it("asks once however often the shopper switches tabs during one read", async () => {
  document.body.dataset.sfGuest = "";
  renderHook(useHeaderSession);
  const gate = Promise.withResolvers<null>();
  answer = async () => {
    await gate.promise;
    return nobody();
  };
  for (let index = 0; index < 20; index += 1) {
    lookAgain();
  }
  await waitFor(() => expect(network.requests).toHaveLength(1));
  gate.resolve(null);
  await act(async () => {
    await network.idle();
  });
  expect(network.requests).toHaveLength(1);
});

it("asks past a read that hangs, whose late answer then says nothing", async () => {
  const result = await signedInAs("a");
  rstest.useFakeTimers({ toFake: ["performance"] });
  const gate = Promise.withResolvers<null>();
  answer = async () => {
    await gate.promise;
    return customer("a");
  };
  lookAgain();
  await waitFor(() => expect(network.requests).toHaveLength(2));
  answer = nobody;
  rstest.advanceTimersByTime(9999);
  lookAgain();
  expect(result.current.session).toBe("authenticated");
  rstest.advanceTimersByTime(1);
  lookAgain();
  await waitFor(() => expect(result.current.session).toBe("anonymous"));
  expect(network.requests).toHaveLength(3);
  gate.resolve(null);
  await act(async () => {
    await network.idle();
  });
  expect(result.current.session).toBe("anonymous");
});

it("asks nothing for a tab nobody looks at", async () => {
  const result = await signedInAs("a");
  answer = nobody;
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  await comeBack();
  expect(network.requests).toHaveLength(1);
  Reflect.deleteProperty(document, "visibilityState");
  await comeBack();
  expect(result.current.session).toBe("anonymous");
});

const pageShow = (persisted: boolean) => {
  const event = new Event("pageshow");
  Object.defineProperty(event, "persisted", { value: persisted });
  act(() => {
    window.dispatchEvent(event);
  });
};
it("asks for a page the back button restored, even when a read was frozen with it", async () => {
  const result = await signedInAs("a");
  pageShow(false);
  await network.idle();
  expect(network.requests).toHaveLength(1);
  const frozen = Promise.withResolvers<null>();
  answer = async () => {
    await frozen.promise;
    return customer("a");
  };
  lookAgain();
  await waitFor(() => expect(network.requests).toHaveLength(2));
  answer = nobody;
  pageShow(true);
  await waitFor(() => expect(result.current.session).toBe("anonymous"));
  frozen.resolve(null);
});
