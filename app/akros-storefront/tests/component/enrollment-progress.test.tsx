import { setImmediate } from "node:timers/promises";
import {
  act,
  cleanup,
  fireEvent,
  render as renderComponent,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, rstest } from "@rstest/core";
import type { MockInstance } from "@rstest/core";
import { EnrollmentProgress } from "@/components/enrollment-progress";
import { publicAppRouterInstance as router } from "next/dist/client/components/app-router-instance";
import { flightResponse, NextRouter } from "../support/router";
import { browserAt, serveHttp } from "../support/http";

const disconnect = Symbol("disconnect");
interface HeldResponse {
  response: Promise<Response>;
}
type Answer = Response | HeldResponse | typeof disconnect;
let network: Awaited<ReturnType<typeof serveEnrollment>>;
let answers: Answer[];
let answer: (request: Request) => Answer;
let fetchProgress: MockInstance<typeof fetch>;
let replaceAccount: MockInstance<typeof router.replace>;
let recoveryHistory: unknown;
let accountFlight: Response;

// Keep browser fetch and socket cancellation real; use the shared HTTP fixture.
const serveEnrollment = async () => {
  const aborted = new Set<number>();
  const held = new Set<Promise<Response>>();
  let holdArrival = Promise.withResolvers<null>();
  let active = 0;
  let moves = 0;
  const http = await serveHttp(async (request) => {
    active += 1;
    moves += 1;
    const index = http.requests.length - 1;
    const abort = http.aborts[index];
    if (abort !== undefined) {
      void abort.then(() => aborted.add(index));
    }
    const selected =
      new URL(request.url).pathname === "/muj-ucet"
        ? accountFlight.clone()
        : (answers.shift() ?? answer(request));
    let response: Response;
    if (selected === disconnect) {
      // Release an allocated loopback endpoint before redirecting, so native fetch fails.
      const unavailable = await serveHttp(() => new Response(null));
      await unavailable.close();
      response = new Response(null, {
        headers: { location: `${unavailable.origin}/unavailable` },
        status: 302,
      });
    } else if ("response" in selected) {
      active -= 1;
      moves += 1;
      held.add(selected.response);
      holdArrival.resolve(null);
      response = await selected.response;
      held.delete(selected.response);
      if (held.size === 0) {
        holdArrival = Promise.withResolvers<null>();
      }
      active += 1;
    } else {
      response = selected;
    }
    active -= 1;
    moves += 1;
    response.headers.set("cache-control", "no-store");
    return response;
  });
  const idle = async (): Promise<void> => {
    const before = moves;
    await setImmediate();
    await setImmediate();
    if (active !== 0 || before !== moves) {
      await idle();
    }
  };
  return {
    abortArrivals: http.aborts,
    aborted,
    close: () => http.close(),
    hasHeld: () => held.size !== 0,
    idle,
    origin: http.origin,
    requests: http.requests,
    untilHeld: () => holdArrival.promise,
  };
};

const progressRequests = () =>
  network.requests.filter((request) => new URL(request.url).pathname === "/api/ontos/enrollment");
const accountRequests = () =>
  network.requests.filter((request) => new URL(request.url).pathname === "/muj-ucet");

const render = (ui: React.ReactNode) => {
  // Without a selected market, the real MarketContext deliberately uses Czech copy
  // and unprefixed links, matching a registration recovery outside a market route.
  const view = renderComponent(<NextRouter>{ui}</NextRouter>);
  recoveryHistory = window.history.state;
  return view;
};

const settle = async () => {
  await act(async () => {
    await network.idle();
    if (!network.hasHeld()) {
      await Promise.race([window.happyDOM.waitUntilComplete(), network.untilHeld()]);
    }
  });
};

// Only the component's timeout clock is virtual; native fetch and loopback IO stay real.
const advance = async (milliseconds: number): Promise<void> => {
  await settle();
  if (milliseconds > 0) {
    const step = Math.min(1000, milliseconds);
    await act(async () => {
      await rstest.advanceTimersByTimeAsync(step);
    });
    await advance(milliseconds - step);
  }
};

beforeAll(async () => {
  accountFlight = await flightResponse("Přihlášený účet");
});
beforeEach(async () => {
  // Observation only: every request still executes happy-dom's native fetch.
  fetchProgress = rstest.spyOn(globalThis, "fetch");
  replaceAccount = rstest.spyOn(router, "replace");
  answers = [];
  answer = () => Response.json({ message: "Unexpected enrollment request" }, { status: 500 });
  network = await serveEnrollment();
  browserAt(`${network.origin}/prihlaseni`);
});
afterEach(async () => {
  // Exercise Next's native Back/Forward restoration before the singleton router is reused.
  await act(async () => {
    window.history.replaceState(recoveryHistory, "", `${network.origin}/prihlaseni`);
    window.dispatchEvent(new PopStateEvent("popstate", { state: recoveryHistory }));
  });
  cleanup();
  fetchProgress.mockRestore();
  replaceAccount.mockRestore();
  rstest.useRealTimers();
  await network.close();
});

it("recovers pending registration after a reload and resumes only on explicit request", async () => {
  answer = () => Response.json({ revision: 10, state: "RECONCILIATION_REQUIRED" });
  const view = render(<EnrollmentProgress />);
  const resume = await screen.findByRole("button", { name: "Obnovit registraci" });
  await settle();
  expect(progressRequests()).toHaveLength(1);
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
  fireEvent.click(resume);
  await waitFor(() => expect(progressRequests()).toHaveLength(2));
  await settle();
  expect(progressRequests()[1]?.method).toBe("POST");
  expect(await progressRequests()[1]?.text()).toBe("{}");
  view.unmount();
  render(<EnrollmentProgress />);
  await screen.findByRole("button", { name: "Obnovit registraci" });
  await settle();
  expect(progressRequests()).toHaveLength(3);
  expect(progressRequests()[2]?.method).toBe("GET");
  expect(fetchProgress.mock.calls[2]?.[1]).toMatchObject({ cache: "no-store", method: "GET" });
});

it.each(["FAILED", "TERMINATED", "COMPLETE"])(
  "does not offer to replay a terminal native Attempt (%s)",
  async (state) => {
    rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    answer = () => Response.json({ state });
    render(<EnrollmentProgress />);
    await advance(10_000);
    expect(screen.getByRole("button", { name: "Ověřit stav" }).hasAttribute("disabled")).toBe(
      false,
    );
    expect(progressRequests().every((request) => request.method === "GET")).toBe(true);
    expect(screen.queryByRole("button", { name: "Obnovit registraci" })).toBeNull();
    await settle();
    expect(accountRequests()).toHaveLength(0);
    expect(replaceAccount).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain(
      new Map([
        ["COMPLETE", "přístup"],
        ["FAILED", "nové přijetí"],
        ["TERMINATED", "nelze ji obnovit"],
      ]).get(state),
    );
  },
);

it("opens the account only after real admission, not merely COMPLETE or SESSION_CREATED", async () => {
  answer = () => Response.json({ state: "ADMITTED" });
  render(<EnrollmentProgress />);
  await waitFor(() => expect(window.location.pathname).toBe("/muj-ucet"));
  await settle();
  expect(replaceAccount).toHaveBeenCalledWith("/muj-ucet");
});

it("shows owner authentication/outage refusals without automatic retry loops", async () => {
  answer = () => Response.json({ message: "Přihlaste se ověřeným účtem." }, { status: 401 });
  render(<EnrollmentProgress />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Přihlaste se");
  await settle();
  expect(progressRequests()).toHaveLength(1);
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
});

it("starts a new enrollment only on explicit FAILED restart, never repeating signup or the old Attempt", async () => {
  answer = (request) =>
    Response.json({ revision: 2, state: request.method === "PUT" ? "IN_PROGRESS" : "FAILED" });
  render(<EnrollmentProgress />);
  const restart = await screen.findByRole("button", { name: "Zahájit nové přijetí účtu" });
  await settle();
  expect(progressRequests()).toHaveLength(1);
  fireEvent.click(restart);
  await screen.findByRole("button", { name: "Obnovit registraci" });
  expect(progressRequests()[1]?.method).toBe("PUT");
  expect(await progressRequests()[1]?.text()).toBe("{}");
  expect(screen.queryByRole("button", { name: "Zahájit nové přijetí účtu" })).toBeNull();
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
});

it.each(["IN_PROGRESS", "VERIFICATION_REQUIRED"])(
  "automatically resumes %s once after login and checks real account admission before routing",
  async (state) => {
    answers.push(
      Response.json({ revision: 3, state }),
      Response.json({ revision: 12, state: "COMPLETE" }),
      Response.json({ state: "ADMITTED" }),
    );
    render(<EnrollmentProgress />);
    await waitFor(() => expect(window.location.pathname).toBe("/muj-ucet"));
    await settle();
    expect(replaceAccount).toHaveBeenCalledWith("/muj-ucet");
    await settle();
    expect(progressRequests()).toHaveLength(3);
    expect(progressRequests().map((request) => request.method)).toEqual(["GET", "POST", "GET"]);
    expect(await progressRequests()[1]?.text()).toBe("{}");
    expect(fetchProgress.mock.calls[1]?.[1]).toMatchObject({ body: "{}", cache: "no-store" });
  },
);

it("bounds read-only rechecks without treating persistent COMPLETE as admission or replaying resume", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answer = () => Response.json({ revision: 12, state: "COMPLETE" });
  answers.push(
    Response.json({ revision: 3, state: "IN_PROGRESS" }),
    Response.json({ revision: 12, state: "COMPLETE" }),
  );
  render(<EnrollmentProgress />);
  await advance(10_000);
  await settle();
  expect(progressRequests()).toHaveLength(13);
  expect(progressRequests().filter((request) => request.method === "POST")).toHaveLength(1);
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Obnovit registraci" })).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("přístup k účtu nyní není povolen");
  expect(screen.getByRole("button", { name: "Ověřit stav" }).hasAttribute("disabled")).toBe(false);
  await advance(60_000);
  await settle();
  expect(progressRequests()).toHaveLength(13);
});

it("observes accepted pending progress beyond worker discovery and routes only on real admission", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answers.push(
    Response.json({ revision: 3, state: "IN_PROGRESS" }),
    Response.json({ revision: 3, state: "IN_PROGRESS" }),
  );
  for (let read = 0; read < 6; read += 1) {
    answers.push(Response.json({ revision: 3, state: "IN_PROGRESS" }));
  }
  answers.push(
    Response.json({ revision: 12, state: "COMPLETE" }),
    Response.json({ revision: 12, state: "COMPLETE" }),
    Response.json({ state: "ADMITTED" }),
  );
  render(<EnrollmentProgress />);
  // The automatic checks back off: 2, 3, 5, 10, 20, 30 and 30 s apart, eight reads in 100 s instead of twenty.
  await advance(95_000);
  await settle();
  expect(progressRequests()).toHaveLength(8);
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
  // Waiting for the next automatic check never holds the controls.
  expect(screen.getByRole("button", { name: "Ověřit stav" }).hasAttribute("disabled")).toBe(false);
  expect(screen.getByRole("button", { name: "Obnovit registraci" }).hasAttribute("disabled")).toBe(
    false,
  );
  await advance(6000);
  await settle();
  expect(replaceAccount).toHaveBeenCalledExactlyOnceWith("/muj-ucet");
  expect(window.location.pathname).toBe("/muj-ucet");
  expect(progressRequests().map((request) => request.method)).toEqual([
    "GET",
    "POST",
    ...Array.from({ length: 9 }, () => "GET"),
  ]);
});

it("waits out a throttled automatic check instead of showing the shopper a rate-limit error", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answers.push(
    Response.json({ revision: 3, state: "IN_PROGRESS" }),
    Response.json({ revision: 3, state: "IN_PROGRESS" }),
    Response.json(
      { message: "Příliš mnoho pokusů. Zkuste to prosím později." },
      { headers: { "retry-after": "20" }, status: 429 },
    ),
    Response.json({ revision: 4, state: "FAILED" }),
  );
  render(<EnrollmentProgress />);
  await advance(2000);
  await settle();
  expect(progressRequests()).toHaveLength(3);
  expect(screen.queryByRole("alert")).toBeNull();
  // The next check waits the 20 s the server asked for, not the 3 s of the schedule.
  await advance(19_000);
  await settle();
  expect(progressRequests()).toHaveLength(3);
  await advance(1000);
  await settle();
  expect(progressRequests()).toHaveLength(4);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("nové přijetí");
  expect(
    screen.getByRole("button", { name: "Zahájit nové přijetí účtu" }).hasAttribute("disabled"),
  ).toBe(false);
});

it("lets the shopper act between two automatic checks, replacing the observation", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answers.push(
    Response.json({ revision: 3, state: "IN_PROGRESS" }),
    Response.json({ revision: 3, state: "IN_PROGRESS" }),
    Response.json({ revision: 3, state: "IN_PROGRESS" }),
  );
  answer = () => Response.json({ revision: 3, state: "IN_PROGRESS" });
  render(<EnrollmentProgress />);
  await advance(2500);
  await settle();
  expect(progressRequests()).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "Obnovit registraci" }));
  await advance(0);
  await settle();
  expect(progressRequests().map((request) => request.method)).toEqual([
    "GET",
    "POST",
    "GET",
    "POST",
  ]);
});

it("bounds pending observation at 100 seconds and preserves manual read-only recovery", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answer = () => Response.json({ revision: 3, state: "IN_PROGRESS" });
  render(<EnrollmentProgress />);
  await advance(99_999);
  await settle();
  expect(progressRequests()).toHaveLength(8);
  expect(screen.getByRole("button", { name: "Ověřit stav" }).hasAttribute("disabled")).toBe(false);
  await advance(1);
  await settle();
  expect(progressRequests()).toHaveLength(9);
  expect(progressRequests().filter((request) => request.method === "POST")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Obnovit registraci" }).hasAttribute("disabled")).toBe(
    false,
  );
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
  await advance(120_000);
  await settle();
  expect(progressRequests()).toHaveLength(9);
  fireEvent.click(screen.getByRole("button", { name: "Ověřit stav" }));
  await advance(120_000);
  await settle();
  expect(progressRequests()).toHaveLength(10);
  expect(progressRequests()[9]?.method).toBe("GET");
  expect(fetchProgress.mock.calls[9]?.[1]).toMatchObject({ cache: "no-store", method: "GET" });
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
});

it("keeps both pending and existing COMPLETE admission observation finite", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  for (let read = 0; read < 8; read += 1) {
    answers.push(Response.json({ state: "IN_PROGRESS" }));
  }
  answer = () => Response.json({ state: "COMPLETE" });
  render(<EnrollmentProgress />);
  await advance(109_999);
  await settle();
  expect(progressRequests()).toHaveLength(19);
  expect(screen.getByRole("status").textContent).toContain("Ověřuji přístup");
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
  await advance(60_001);
  await settle();
  expect(progressRequests()).toHaveLength(20);
  expect(progressRequests().filter((request) => request.method === "POST")).toHaveLength(1);
  expect(progressRequests().filter((request) => request.method === "GET")).toHaveLength(19);
  expect(screen.getByRole("status").textContent).toContain("přístup k účtu nyní není povolen");
  expect(screen.getByRole("button", { name: "Ověřit stav" }).hasAttribute("disabled")).toBe(false);
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
});

it.each([
  "FAILED",
  "TERMINATED",
  "RECONCILIATION_REQUIRED",
  "VERIFICATION_REQUIRED",
  "SESSION_CREATED",
  "UNKNOWN",
  undefined,
])("stops pending observation on %s without replay or admission", async (state) => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answers.push(
    Response.json({ state: "IN_PROGRESS" }),
    Response.json({ state: "IN_PROGRESS" }),
    Response.json({ state }),
  );
  render(<EnrollmentProgress />);
  await advance(120_000);
  expect(progressRequests().map((request) => request.method)).toEqual(["GET", "POST", "GET"]);
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Ověřit stav" }).hasAttribute("disabled")).toBe(false);
  expect(screen.queryByRole("button", { name: "Obnovit registraci" }) !== null).toBe(
    state !== undefined && state !== "FAILED" && state !== "TERMINATED",
  );
});

it("does not observe or replay when the accepted resume still requires verification", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answers.push(
    Response.json({ state: "VERIFICATION_REQUIRED" }),
    Response.json({ state: "VERIFICATION_REQUIRED" }),
  );
  render(<EnrollmentProgress />);
  await advance(120_000);
  expect(progressRequests().map((request) => request.method)).toEqual(["GET", "POST"]);
  expect(screen.getByRole("button", { name: "Obnovit registraci" }).hasAttribute("disabled")).toBe(
    false,
  );
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
});

// A throttled automatic check (429) waits and keeps observing: see the rate-limit test above.
it.each([401, 403, 503])(
  "stops pending observation on an authoritative refusal or error (%s)",
  async (status) => {
    rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    answers.push(
      Response.json({ state: "IN_PROGRESS" }),
      Response.json({ state: "IN_PROGRESS" }),
      Response.json({ message: "Přístup není dostupný." }, { status }),
    );
    render(<EnrollmentProgress />);
    await advance(120_000);
    expect(progressRequests().map((request) => request.method)).toEqual(["GET", "POST", "GET"]);
    expect(screen.getByRole("alert").textContent).toContain("Přístup není dostupný.");
    expect(
      screen.getByRole("button", { name: "Obnovit registraci" }).hasAttribute("disabled"),
    ).toBe(false);
    await settle();
    expect(accountRequests()).toHaveLength(0);
    expect(replaceAccount).not.toHaveBeenCalled();
  },
);

it.each(["http", "transport"])(
  "does not observe or automatically retry an uncertain resume (%s)",
  async (failure) => {
    rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    answers.push(Response.json({ state: "IN_PROGRESS" }));
    if (failure === "transport") {
      answers.push(disconnect);
    } else {
      answers.push(Response.json({ message: "Dočasně nedostupné." }, { status: 503 }));
    }
    render(<EnrollmentProgress />);
    await advance(120_000);
    expect(progressRequests().map((request) => request.method)).toEqual(["GET", "POST"]);
    expect(screen.getByRole("alert").textContent).toContain(
      failure === "transport" ? "fetch" : "Dočasně nedostupné.",
    );
    expect(
      screen.getByRole("button", { name: "Obnovit registraci" }).hasAttribute("disabled"),
    ).toBe(false);
    await settle();
    expect(accountRequests()).toHaveLength(0);
    expect(replaceAccount).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "does not restart pending observation after COMPLETE regresses during admission, delayed=%s",
  async (delayed) => {
    rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    answers.push(
      Response.json({ state: "IN_PROGRESS" }),
      Response.json({ state: "IN_PROGRESS" }),
      Response.json({ state: "COMPLETE" }),
    );
    if (delayed) {
      answers.push(Response.json({ state: "COMPLETE" }));
    }
    answers.push(Response.json({ state: "IN_PROGRESS" }));
    render(<EnrollmentProgress />);
    await advance(120_000);
    await settle();
    expect(progressRequests()).toHaveLength(delayed ? 5 : 4);
    expect(progressRequests().filter((request) => request.method === "POST")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Obnovit registraci" }).hasAttribute("disabled"),
    ).toBe(false);
    await settle();
    expect(accountRequests()).toHaveLength(0);
    expect(replaceAccount).not.toHaveBeenCalled();
  },
);

it.each(["IN_PROGRESS", "VERIFICATION_REQUIRED"])(
  "keeps confirmed %s progress and allows explicit recovery after an uncertain automatic resume",
  async (state) => {
    answers.push(
      Response.json({ revision: 3, state }),
      Response.json({ message: "Dočasně nedostupné." }, { status: 503 }),
      Response.json({ revision: 12, state: "COMPLETE" }),
      Response.json({ state: "ADMITTED" }),
    );
    render(<EnrollmentProgress />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Dočasně nedostupné.");
    await settle();
    expect(progressRequests()).toHaveLength(2);
    await settle();
    expect(accountRequests()).toHaveLength(0);
    expect(replaceAccount).not.toHaveBeenCalled();
    const resume = await screen.findByRole("button", { name: "Obnovit registraci" });
    await waitFor(() => expect(resume.hasAttribute("disabled")).toBe(false));
    fireEvent.click(resume);
    await waitFor(() => expect(window.location.pathname).toBe("/muj-ucet"));
    await settle();
    expect(replaceAccount).toHaveBeenCalledWith("/muj-ucet");
    expect(progressRequests().map((request) => request.method)).toEqual([
      "GET",
      "POST",
      "POST",
      "GET",
    ]);
  },
);

it("keeps confirmed completion when admission is unavailable and recovers with a read only", async () => {
  answers.push(
    Response.json({ revision: 3, state: "IN_PROGRESS" }),
    Response.json({ revision: 12, state: "COMPLETE" }),
    Response.json({ message: "Dočasně nedostupné." }, { status: 503 }),
    Response.json({ state: "ADMITTED" }),
  );
  render(<EnrollmentProgress />);
  await screen.findByRole("alert");
  expect(screen.getByRole("status").textContent).toContain("Registrace byla dokončena");
  expect(screen.queryByRole("button", { name: "Obnovit registraci" })).toBeNull();
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Ověřit stav" }));
  await waitFor(() => expect(window.location.pathname).toBe("/muj-ucet"));
  await settle();
  expect(replaceAccount).toHaveBeenCalledWith("/muj-ucet");
  expect(progressRequests().map((request) => request.method)).toEqual([
    "GET",
    "POST",
    "GET",
    "GET",
  ]);
});

it("waits for actual delayed admission after one resume, without displaying a premature denial", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answers.push(
    Response.json({ state: "IN_PROGRESS" }),
    Response.json({ state: "COMPLETE" }),
    Response.json({ state: "COMPLETE" }),
    Response.json({ state: "COMPLETE" }),
    Response.json({ state: "ADMITTED" }),
  );
  render(<EnrollmentProgress />);
  await advance(1000);
  await settle();
  expect(progressRequests()).toHaveLength(4);
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
  expect(screen.getByRole("status").textContent).toContain("Ověřuji přístup");
  await advance(1000);
  await settle();
  expect(replaceAccount).toHaveBeenCalledExactlyOnceWith("/muj-ucet");
  expect(window.location.pathname).toBe("/muj-ucet");
  expect(progressRequests().map((request) => request.method)).toEqual([
    "GET",
    "POST",
    "GET",
    "GET",
    "GET",
  ]);
});

it("rechecks actual admission when a reload initially reads COMPLETE", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answers.push(Response.json({ state: "COMPLETE" }), Response.json({ state: "ADMITTED" }));
  render(<EnrollmentProgress />);
  await advance(1000);
  await settle();
  expect(replaceAccount).toHaveBeenCalledExactlyOnceWith("/muj-ucet");
  expect(window.location.pathname).toBe("/muj-ucet");
  expect(progressRequests().map((request) => request.method)).toEqual(["GET", "GET"]);
});

it.each([
  "FAILED",
  "TERMINATED",
  "RECONCILIATION_REQUIRED",
  "IN_PROGRESS",
  "VERIFICATION_REQUIRED",
])("stops read-only rechecks on %s without automatically mutating it", async (state) => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answers.push(Response.json({ state: "COMPLETE" }), Response.json({ state }));
  render(<EnrollmentProgress />);
  await advance(60_000);
  await settle();
  expect(progressRequests()).toHaveLength(2);
  expect(progressRequests().map((request) => request.method)).toEqual(["GET", "GET"]);
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Ověřit stav" }).hasAttribute("disabled")).toBe(false);
});

it.each([401, 403, 503])(
  "stops on an authoritative refusal or error (%s) during rechecks",
  async (status) => {
    rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    answers.push(
      Response.json({ state: "COMPLETE" }),
      Response.json({ message: "Přístup není dostupný." }, { status }),
    );
    render(<EnrollmentProgress />);
    await advance(60_000);
    await settle();
    expect(progressRequests()).toHaveLength(2);
    await settle();
    expect(accountRequests()).toHaveLength(0);
    expect(replaceAccount).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("Přístup není dostupný.");
  },
);

it("uses the same read-only rechecks after an explicit reconciliation resume", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answers.push(
    Response.json({ state: "RECONCILIATION_REQUIRED" }),
    Response.json({ state: "COMPLETE" }),
    Response.json({ state: "COMPLETE" }),
    Response.json({ state: "ADMITTED" }),
  );
  render(<EnrollmentProgress />);
  await advance(0);
  fireEvent.click(screen.getByRole("button", { name: "Obnovit registraci" }));
  await advance(1000);
  await settle();
  expect(replaceAccount).toHaveBeenCalledExactlyOnceWith("/muj-ucet");
  expect(window.location.pathname).toBe("/muj-ucet");
  expect(progressRequests().map((request) => request.method)).toEqual([
    "GET",
    "POST",
    "GET",
    "GET",
  ]);
});

it("observes accepted pending progress after an explicit reconciliation resume", async () => {
  rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  answers.push(
    Response.json({ state: "RECONCILIATION_REQUIRED" }),
    Response.json({ state: "IN_PROGRESS" }),
    Response.json({ state: "COMPLETE" }),
    Response.json({ state: "COMPLETE" }),
    Response.json({ state: "ADMITTED" }),
  );
  render(<EnrollmentProgress />);
  await advance(0);
  fireEvent.click(screen.getByRole("button", { name: "Obnovit registraci" }));
  await advance(2000);
  await settle();
  expect(progressRequests()).toHaveLength(4);
  expect(screen.getByRole("status").textContent).toContain("Ověřuji přístup");
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
  await advance(1000);
  await settle();
  expect(replaceAccount).toHaveBeenCalledExactlyOnceWith("/muj-ucet");
  expect(window.location.pathname).toBe("/muj-ucet");
  expect(progressRequests().map((request) => request.method)).toEqual([
    "GET",
    "POST",
    "GET",
    "GET",
    "GET",
  ]);
});

it.each(["COMPLETE", "IN_PROGRESS"])(
  "cancels the %s waiting timer on unmount without issuing another read",
  async (state) => {
    rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    answers.push(Response.json({ state }));
    if (state === "IN_PROGRESS") {
      answers.push(Response.json({ state }));
    }
    const view = render(<EnrollmentProgress />);
    await advance(0);
    const signal = fetchProgress.mock.calls[0]?.[1]?.signal;
    view.unmount();
    await advance(120_000);
    expect(signal?.aborted).toBe(true);
    await settle();
    expect(progressRequests()).toHaveLength(state === "IN_PROGRESS" ? 2 : 1);
    await settle();
    expect(accountRequests()).toHaveLength(0);
    expect(replaceAccount).not.toHaveBeenCalled();
  },
);

it.each(["COMPLETE", "IN_PROGRESS"])(
  "aborts an in-flight %s recheck and ignores late admission after unmount",
  async (state) => {
    rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const read = Promise.withResolvers<Response>();
    answers.push(Response.json({ state }));
    if (state === "IN_PROGRESS") {
      answers.push(Response.json({ state }));
    }
    answers.push({
      response: read.promise,
    });
    const view = render(<EnrollmentProgress />);
    await advance(state === "IN_PROGRESS" ? 5000 : 1000);
    const requestCount = state === "IN_PROGRESS" ? 3 : 2;
    await settle();
    expect(progressRequests()).toHaveLength(requestCount);
    const requestIndex = network.requests.indexOf(progressRequests()[requestCount - 1]);
    const signal = fetchProgress.mock.calls[requestCount - 1]?.[1]?.signal;
    view.unmount();
    await network.abortArrivals[requestIndex];
    await act(async () => {
      read.resolve(Response.json({ state: "ADMITTED" }));
    });
    await advance(120_000);
    expect(network.aborted.has(requestIndex)).toBe(true);
    expect(signal?.aborted).toBe(true);
    await settle();
    expect(progressRequests()).toHaveLength(requestCount);
    await settle();
    expect(accountRequests()).toHaveLength(0);
    expect(replaceAccount).not.toHaveBeenCalled();
  },
);

it("does not reread or route after an unmounted automatic resume resolves late", async () => {
  const resume = Promise.withResolvers<Response>();
  answers.push(Response.json({ state: "IN_PROGRESS" }), {
    response: resume.promise,
  });
  const view = render(<EnrollmentProgress />);
  await waitFor(() => expect(progressRequests()).toHaveLength(2));
  await settle();
  const requestIndex = network.requests.indexOf(progressRequests()[1]);
  const signal = fetchProgress.mock.calls[1]?.[1]?.signal;
  view.unmount();
  await network.abortArrivals[requestIndex];
  await act(async () => {
    resume.resolve(Response.json({ state: "COMPLETE" }));
  });
  await settle();
  expect(network.aborted.has(requestIndex)).toBe(true);
  expect(signal?.aborted).toBe(true);
  await settle();
  expect(progressRequests()).toHaveLength(2);
  await settle();
  expect(accountRequests()).toHaveLength(0);
  expect(replaceAccount).not.toHaveBeenCalled();
});
