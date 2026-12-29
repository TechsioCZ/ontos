import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { customerConsentInput, isCustomerNewsletterConsent } from "@/ontos/consent-model";
import { GET, POST } from "@/app/api/ontos/account/consent/route";
import { serveHttp } from "../support/http";
import { stubStorefrontClient } from "../support/owner-relay";
import { routeCalls, storefrontApiDouble } from "../support/storefront-api";
import { nextRequest } from "../support/next-request";

const routePath = "/api/ontos/account/consent";
const consentPath = "/portal-account/consent";
let network: Awaited<ReturnType<typeof serveHttp>>;
let ownerResponse: () => Response;

/** The Storefront API's consent routes, as the edge answers them. */
const portalRealm = storefrontApiDouble((call) =>
  call.path === consentPath ? ownerResponse() : new Response("Not found", { status: 404 }),
);

const openRouteFixture = async () => {
  ownerResponse = () => Response.json({}, { status: 503 });
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === routePath) {
      const init: RequestInit = { headers: request.headers, method: request.method };
      if (request.method === "POST") {
        init.body = await request.text();
      }
      const context = nextRequest(request.url, init);
      try {
        return await context.run(() =>
          request.method === "POST" ? POST(context.request) : GET(context.request),
        );
      } finally {
        await context.close();
      }
    }
    return await portalRealm(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
};
const closeRouteFixture = async () => {
  try {
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
};

const ownerRequests = async () =>
  await routeCalls(network.requests, (call) => call.path === consentPath);

const input = {
  decision: "GRANTED",
  expectedRevision: 0,
  noticeAcknowledged: true,
  noticeVersionId: "demo-newsletter.cs.v1",
  requestId: "33333333-3333-4333-8333-333333333333",
};
const missingInputFields: Partial<typeof input> = {};
const projection = {
  decision: "ABSENT",
  notice: {
    language: "cs",
    noticeVersionId: input.noticeVersionId,
    wording: "Skutečné informace od vlastníka souhlasu.",
  },
  revision: 0,
};

describe("customer newsletter consent boundary", () => {
  it("permits only a choice with explicit acknowledgement and exact owner versions", () => {
    expect(customerConsentInput(input)).toEqual(input);
    expect(customerConsentInput({ ...input, decision: "WITHDRAWN" })).toEqual({
      ...input,
      decision: "WITHDRAWN",
    });
    expect(
      customerConsentInput({ ...input, decision: "WITHDRAWN", noticeAcknowledged: false }),
    ).toEqual({
      ...input,
      decision: "WITHDRAWN",
      noticeAcknowledged: false,
    });
    for (const malformed of [
      null,
      [],
      {},
      { ...input, decision: "ABSENT" },
      { ...input, decision: "REFUSED" },
      { ...input, noticeAcknowledged: false },
      { ...input, noticeAcknowledged: missingInputFields.noticeAcknowledged },
      { ...input, noticeVersionId: "" },
      { ...input, noticeVersionId: " " },
      { ...input, expectedRevision: -1 },
      { ...input, expectedRevision: 0.5 },
      { ...input, expectedRevision: missingInputFields.expectedRevision },
      { ...input, requestId: "invalid" },
      { ...input, requestId: "33333333-3333-0333-8333-333333333333" },
      { ...input, requestId: "33333333-3333-4333-3333-333333333333" },
    ]) {
      expect(customerConsentInput(malformed)).toBeNull();
    }
  });
  it("never forwards browser-selected customer identities, authority or proof", () => {
    expect(
      customerConsentInput({
        ...input,
        actor: "privileged",
        credentialRef: "credential",
        noticeEvidenceRefs: ["fabricated"],
        partyId: "another-party",
        proof: "fabricated",
        providerSubjectId: "another-account",
        scope: { scopeRef: "another-scope" },
        sessionRef: "session",
        tenantId: "another-tenant",
      }),
    ).toEqual(input);
  });
  it("requires an actual complete owner projection instead of a consent default", () => {
    expect(isCustomerNewsletterConsent(projection)).toBe(true);
    for (const malformed of [
      undefined,
      null,
      {},
      { ...projection, decision: "UNKNOWN" },
      { ...projection, decision: "GRANTED" },
      { ...projection, decision: "WITHDRAWN" },
      { ...projection, revision: 1 },
      { ...projection, notice: { ...projection.notice, wording: " " } },
      { ...projection, notice: { ...projection.notice, noticeVersionId: "" } },
      { ...projection, notice: { ...projection.notice, noticeVersionId: " " } },
      { ...projection, notice: { ...projection.notice, language: " " } },
      { ...projection, revision: -1 },
      { ...projection, revision: missingInputFields.expectedRevision },
      { ...projection, notice: { ...projection.notice, language: "" } },
    ]) {
      expect(isCustomerNewsletterConsent(malformed)).toBe(false);
    }
  });
});

describe("customer newsletter consent HTTP route", () => {
  beforeEach(openRouteFixture);
  afterEach(closeRouteFixture);

  it("rejects cross-origin or malformed input before requesting the owner", async () => {
    await Promise.all(
      [undefined, "https://other.example", network.origin].map(async (origin) => {
        const headers = new Headers({ "content-type": "application/json" });
        if (origin !== undefined) {
          headers.set("origin", origin);
        }
        const response = await fetch(`${network.origin}${routePath}`, {
          body: JSON.stringify(origin === network.origin ? { partyId: "forged" } : input),
          headers,
          method: "POST",
        });
        expect(response.status).toBe(origin === network.origin ? 400 : 403);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }),
    );
    await network.idle();
    expect(await ownerRequests()).toEqual([]);
  });

  it("reads the current choice again after an explicit read-admission failure", async () => {
    let reads = 0;
    ownerResponse = () => {
      reads += 1;
      return reads === 1
        ? Response.json(
            { retryable: true, type: "https://ontos.dev/problems/gateway-unavailable" },
            { status: 503 },
          )
        : Response.json(projection);
    };
    const response = await fetch(`${network.origin}${routePath}`, {
      headers: { cookie: "commerce-portal.session_token=customer" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ consent: projection });
    await network.idle();
    const owners = await ownerRequests();
    expect(owners.map((owner) => [owner.path, owner.method])).toEqual([
      ["/portal-account/consent", "GET"],
      ["/portal-account/consent", "GET"],
    ]);
  });

  it("confirms only the requested decision, next revision and acknowledged notice", async () => {
    const { origin } = network;
    const submit = (choice: typeof input) =>
      fetch(`${origin}${routePath}`, {
        body: JSON.stringify(choice),
        headers: { "content-type": "application/json", origin },
        method: "POST",
      });
    const granted = { ...projection, decision: "GRANTED", revision: 1 };
    const inconsistent = [
      { ...granted, decision: "WITHDRAWN" },
      { ...granted, revision: 2 },
      { ...granted, notice: { ...granted.notice, noticeVersionId: "another-version" } },
    ];
    ownerResponse = () => Response.json(inconsistent.shift());
    const responses = await Promise.all(inconsistent.map(() => submit(input)));
    expect(responses.map((response) => response.status)).toEqual([503, 503, 503]);
    ownerResponse = () => Response.json(granted);
    const first = await submit(input);
    const replay = await submit(input);
    expect(await first.json()).toEqual({ consent: granted });
    expect(await replay.json()).toEqual({ consent: granted });
    const withdrawn = { ...granted, decision: "WITHDRAWN", revision: 2 };
    ownerResponse = () => Response.json(withdrawn);
    const response = await submit({
      ...input,
      decision: "WITHDRAWN",
      expectedRevision: 1,
      noticeAcknowledged: false,
      requestId: "44444444-4444-4444-8444-444444444444",
    });
    expect(await response.json()).toEqual({ consent: withdrawn });
  });

  it("never repeats a choice after an owner outage", async () => {
    const { origin } = network;
    const response = await fetch(`${origin}${routePath}`, {
      body: JSON.stringify(input),
      headers: { "content-type": "application/json", origin },
      method: "POST",
    });
    expect(response.status).toBe(503);
    await network.idle();
    const owners = await ownerRequests();
    expect(owners).toHaveLength(1);
    expect(owners[0]?.body).toEqual(input);
  });
});
