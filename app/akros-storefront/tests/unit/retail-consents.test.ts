import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { Option, Schema } from "effect";
import { nextRequest } from "../support/next-request";
import { serveHttp } from "../support/http";
import { stubStorefrontClient } from "../support/owner-relay";
import { storefrontApiDouble } from "../support/storefront-api";
import type { RouteCall } from "../support/storefront-api";
import { decodeRetailConsents, retailConsentChangeInput } from "@/ontos/retail-consent-model";
import { GET, POST } from "@/app/api/ontos/account/consents/route";

const profileId = "11111111-1111-4111-8111-111111111111";
const noticeId = "22222222-2222-4222-8222-222222222222";
const requestId = "33333333-3333-4333-8333-333333333333";
const consentId = "consent-aaaa";
const cookie = "staff.session=private; commerce-portal.session_token=customer";
const routePath = "/api/ontos/account/consents";
const jsonObject = (text: string): Schema.JsonObject =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(text);
const consent = {
  channel: "EMAIL",
  consentId,
  notice: { language: "cs", noticeId, wording: "Souhlasím se zasíláním novinek." },
  purposeMeaning: "Volitelné zasílání novinek e-mailem.",
  revision: 0,
  state: "NOT_GIVEN",
};

describe("retail consent model", () => {
  it("accepts a give with a notice and a withdrawal without one", () => {
    expect(
      retailConsentChangeInput({
        consentId,
        expectedRevision: 0,
        noticeId,
        requestId,
        state: "GIVEN",
      }),
    ).toEqual({
      consentId,
      expectedRevision: 0,
      noticeId,
      requestId,
      state: "GIVEN",
    });
    expect(
      retailConsentChangeInput({
        consentId,
        expectedRevision: 1,
        requestId,
        state: "WITHDRAWN",
        unused: "dropped",
      }),
    ).toEqual({
      consentId,
      expectedRevision: 1,
      requestId,
      state: "WITHDRAWN",
    });
  });

  it("rejects malformed changes and consents", () => {
    for (const malformed of [
      "{}",
      JSON.stringify({ consentId, expectedRevision: 0, requestId, state: "GIVEN" }),
      JSON.stringify({ consentId, expectedRevision: -1, noticeId, requestId, state: "GIVEN" }),
      JSON.stringify({
        consentId,
        expectedRevision: 0,
        noticeId,
        requestId: "invalid",
        state: "GIVEN",
      }),
      JSON.stringify({
        consentId,
        expectedRevision: 0,
        noticeId: "invalid",
        requestId,
        state: "GIVEN",
      }),
    ]) {
      expect(retailConsentChangeInput(jsonObject(malformed))).toBeNull();
    }
    expect(Option.getOrNull(decodeRetailConsents({ consents: [consent] }))).toEqual({
      consents: [consent],
    });
    expect(
      Option.isNone(decodeRetailConsents({ consents: [{ ...consent, state: "UNKNOWN" }] })),
    ).toBe(true);
  });
});

describe("retail consent BFF", () => {
  let network: Awaited<ReturnType<typeof serveHttp>>;
  let calls: {
    readonly call: RouteCall;
    readonly ifMatch: string | null;
    readonly url: string;
  }[];
  let ownerAnswer: ((call: RouteCall) => Response | null) | null;

  beforeEach(async () => {
    calls = [];
    ownerAnswer = null;
    network = await serveHttp(
      storefrontApiDouble((call, request) => {
        calls.push({
          call,
          ifMatch: request.headers.get("if-match"),
          url: request.url,
        });
        const answer = ownerAnswer?.(call);
        if (answer !== null && answer !== undefined) {
          return answer;
        }
        if (call.path === "/me") {
          return Response.json({
            retailProfiles: [{ profileId, state: "ACTIVE" }],
          });
        }
        if (call.path === `/retail-profiles/${profileId}/consents` && call.method === "GET") {
          return Response.json({ consents: [consent], profileId });
        }
        if (
          call.path === `/retail-profiles/${profileId}/consents/${consentId}` &&
          call.method === "PUT"
        ) {
          return Response.json({
            consentId,
            decisionId: "44444444-4444-4444-8444-444444444444",
            effectiveAt: "2026-12-28T08:00:00.000Z",
            state: "GIVEN",
          });
        }
        return Response.json({ code: "unexpected_request", path: call.path }, { status: 404 });
      }),
    );
    rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    stubStorefrontClient();
  });

  afterEach(async () => {
    try {
      await network.idle();
      await network.close();
    } finally {
      rstest.unstubAllEnvs();
    }
  });

  const send = async (
    method: "GET" | "POST",
    options: {
      readonly body?: Schema.Json;
      readonly headers?: Record<string, string>;
      readonly marketLocale?: string;
    } = {},
  ) => {
    const url = `${network.origin}${routePath}`;
    const headers = new Headers({
      cookie,
      host: new URL(network.origin).host,
      "x-akros-market-locale": options.marketLocale ?? "cs",
    });
    if (method === "POST") {
      headers.set("content-type", "application/json");
      headers.set("origin", network.origin);
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      headers.set(name, value);
    }
    const serialized = options.body === undefined ? undefined : JSON.stringify(options.body);
    const init = (): RequestInit => {
      const request: RequestInit = { headers: new Headers(headers), method };
      if (serialized !== undefined) {
        request.body = serialized;
      }
      return request;
    };
    const context = nextRequest(url, init());
    try {
      const request = new Request(url, init());
      return await context.run(() => (method === "POST" ? POST(request) : GET(request)));
    } finally {
      await context.close();
    }
  };

  it("lists consents for the bound retail profile with the market language", async () => {
    const response = await send("GET", { marketLocale: "sk" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ consents: [consent] });
    expect(calls.map(({ call }) => [call.method, call.path])).toEqual([
      ["GET", "/me"],
      ["GET", `/retail-profiles/${profileId}/consents`],
    ]);
    const list = calls.find(({ call }) => call.path.endsWith("/consents"));
    expect(list?.call.cookie).toBe("commerce-portal.session_token=customer");
    expect(list?.call.origin).toBe(network.origin);
    expect(new URL(list?.url ?? "").searchParams.get("language")).toBe("sk");
  });

  it("gives and withdraws a consent with revision, notice and idempotency", async () => {
    const give = await send("POST", {
      body: {
        consentId,
        expectedRevision: 0,
        noticeId,
        requestId,
        state: "GIVEN",
      },
    });
    expect(give.status).toBe(200);
    expect(await give.json()).toEqual({ outcome: "SAVED" });
    const given = calls.find(({ call }) => call.method === "PUT");
    expect(given?.call.path).toBe(`/retail-profiles/${profileId}/consents/${consentId}`);
    expect(given?.call.body).toEqual({ noticeId, state: "GIVEN" });
    expect(given?.call.idempotencyKey).toBe(requestId);
    expect(given?.ifMatch).toBe('"0"');
    expect(given?.call.cookie).toBe("commerce-portal.session_token=customer");

    const withdrawId = "55555555-5555-4555-8555-555555555555";
    const withdraw = await send("POST", {
      body: {
        consentId,
        expectedRevision: 1,
        requestId: withdrawId,
        state: "WITHDRAWN",
      },
    });
    expect(withdraw.status).toBe(200);
    const withdrawn = calls.filter(({ call }) => call.method === "PUT").at(1);
    expect(withdrawn?.call.body).toEqual({ state: "WITHDRAWN" });
    expect(withdrawn?.call.idempotencyKey).toBe(withdrawId);
    expect(withdrawn?.ifMatch).toBe('"1"');
  });

  it("rejects foreign origins and malformed changes before the owner", async () => {
    const foreign = await send("POST", {
      body: {
        consentId,
        expectedRevision: 0,
        noticeId,
        requestId,
        state: "GIVEN",
      },
      headers: { origin: "https://other.example" },
    });
    expect(foreign.status).toBe(403);
    const malformed = await send("POST", {
      body: { consentId, expectedRevision: 0, requestId, state: "GIVEN" },
    });
    expect(malformed.status).toBe(400);
    expect(calls.filter(({ call }) => call.method === "PUT")).toHaveLength(0);
  });

  const mapsRefusal = (status: 404 | 412 | 422, expected: 409 | 422) => async () => {
    ownerAnswer = (call) =>
      call.method === "PUT" ? Response.json({ code: "CONSENT_STALE" }, { status }) : null;
    const response = await send("POST", {
      body: {
        consentId,
        expectedRevision: 0,
        noticeId,
        requestId,
        state: "GIVEN",
      },
    });
    expect(response.status).toBe(expected);
    expect(await response.json()).toEqual({ message: expect.any(String) });
  };

  it("maps the stale consent refusal to the account conflict message", mapsRefusal(412, 409));
  it("maps the missing consent refusal to the account conflict message", mapsRefusal(404, 409));
  it("maps the invalid consent refusal to the account validation message", mapsRefusal(422, 422));
});
