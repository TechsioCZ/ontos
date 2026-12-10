import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Schema } from "effect";
import type { resolveStorefrontMarket, storefrontMarketKind } from "@/ontos/market";
import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { TEST_ACCESS_TOKEN, ownerDouble, stubStorefrontClient } from "../support/owner-relay";

// Regression: a denied commerce.market-catalog read must not be mistaken for proof of a pre-market
// installation. The unrestricted /cs catalogue (no marketId, so no assortment filter in
// catalog-server.readCatalog) is only legitimate when the owner proves emptiness — a 200 with no
// markets and no associations — or when the module is not part of the approved Application
// Composition at all (400 GatewayAudienceInvalidProblem; see
// apps/shell-super-app/api/auth/gateway-issuer.ts). A 403/404 from the composed owner means markets
// may exist and be restricted: the storefront must surface the denial, never widen the catalogue.

const AKROS = "71000000-0000-4000-8000-000000000024";
const identity = { appId: "akros-storefront", legalEntityId: AKROS };
const MARKET = "m-cz";
const NOW = Date.parse("2026-11-04T10:00:00Z");
const gatewayRead = Schema.Struct({
  audience: Schema.String,
  query: Schema.Unknown,
  readName: Schema.String,
});
const decodeRead = Schema.decodeUnknownSync(gatewayRead);
const emptyCatalog = {
  associations: [],
  completenessEvidence: {},
  markets: [],
  observedAt: "2026-11-04T10:00:00Z",
};

const offer = {
  market: { configured: true, currency: "CZK", marketCode: "AKROS-CZ", marketId: MARKET },
  products: [],
};
const unmarketed = {
  kind: "live",
  live: [{ currency: "CZK", label: "CZ", locale: "cs", marketCode: "" }],
  market: {
    configured: true,
    currency: "CZK",
    formatLocale: "cs-CZ",
    locale: "cs",
    marketCode: "",
  },
};

interface MarketModule {
  resolveStorefrontMarket: typeof resolveStorefrontMarket;
  storefrontMarketKind: typeof storefrontMarketKind;
}
interface OwnerResponse {
  body: typeof emptyCatalog | { _tag: string };
  status: number;
}

let market$: MarketModule;
let network: Awaited<ReturnType<typeof serveHttp>>;
let request: ReturnType<typeof nextRequest>;
let ownerResponse: OwnerResponse;
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  ownerResponse = { body: emptyCatalog, status: 200 };
  network = await serveHttp(
    ownerDouble(async (owner) => {
      if (owner.method !== "POST" || owner.authorization !== `Bearer ${TEST_ACCESS_TOKEN}`) {
        return Response.json({ error: "unexpected owner request" }, { status: 404 });
      }
      const read = decodeRead({
        audience: owner.owner,
        query: owner.query,
        readName: owner.readName,
      });
      const headers = {
        "x-ontos-gateway-context": JSON.stringify({
          apiBaseUrl: `/shell-super-app-api/${read.audience}`,
          compositionRevision: "a".repeat(64),
          expiresAt: NOW + 300_000,
          token: "served-read-assertion",
        }),
      };
      if (
        read.audience === "commerce-market-catalog" &&
        read.readName === "current-market-catalog"
      ) {
        return Response.json(ownerResponse.body, { headers, status: ownerResponse.status });
      }
      if (read.audience === "merchandise" && read.readName === "records") {
        return Response.json(offer, { headers });
      }
      return Response.json({ error: "unexpected owner read" }, { status: 404 });
    }),
  );
  browserAt(network.origin);
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  vi.stubEnv("ONTOS_STOREFRONT_APP_ID", identity.appId);
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", identity.legalEntityId);
  request = nextRequest(`${network.origin}/cs`);
  market$ = await import("@/ontos/market");
});
afterEach(async () => {
  try {
    await request.close();
  } finally {
    await network.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

describe("legitimate pre-market installation", () => {
  it("keeps /cs when the market module is not part of the approved composition", async () => {
    ownerResponse = { body: { _tag: "GatewayAudienceInvalidProblem" }, status: 400 };
    expect(await request.run(() => market$.resolveStorefrontMarket("cs"))).toEqual(unmarketed);
    expect(await request.run(() => market$.storefrontMarketKind("sk"))).toBe("unknown");
  });
});

describe("denied access to the market catalog", () => {
  it.each([
    ["the read is not granted", 403, "CurrentMarketCatalogForbiddenProblem"],
    ["the gateway refuses the storefront principal", 403, "GatewayForbiddenProblem"],
    ["the read is not part of the composed release", 404, "CurrentMarketCatalogNotFoundProblem"],
  ])(
    "refuses /cs instead of serving the unrestricted catalogue when %s",
    async (_case, status, tag) => {
      ownerResponse = { body: { _tag: tag }, status };
      await expect(request.run(() => market$.resolveStorefrontMarket("cs"))).rejects.toMatchObject({
        status,
      });
      await expect(request.run(() => market$.storefrontMarketKind("cs"))).rejects.toMatchObject({
        status,
      });
    },
  );
});
