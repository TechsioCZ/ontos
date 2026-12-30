import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { Schema } from "effect";
import type { resolveActiveStorefrontMarket } from "@/ontos/market";
import type { storefrontMarketKind } from "@/sroubshop/markets";
import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { TEST_ACCESS_TOKEN, ownerDouble, stubStorefrontClient } from "../support/owner-relay";

// Regression: a denied commerce.market-catalog read must not be mistaken for proof of a pre-market
// installation. The unrestricted /cs catalogue (no marketId, so no assortment filter in
// catalog-server.readCatalog) is only legitimate when the owner proves emptiness — a 200 with no
// markets and no associations. Any refusal (a denial is the edge's `STOREFRONT_NOT_PERMITTED`) means
// markets may exist and be restricted: the storefront must surface the denial, never widen the catalogue.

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
interface MarketModule {
  resolveActiveStorefrontMarket: typeof resolveActiveStorefrontMarket;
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
  rstest.resetModules();
  rstest.useFakeTimers({ now: NOW, toFake: ["Date"] });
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
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", identity.appId);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", identity.legalEntityId);
  request = nextRequest(`${network.origin}/cs`);
  market$ = { ...(await import("@/ontos/market")), ...(await import("@/sroubshop/markets")) };
});
afterEach(async () => {
  try {
    await request.close();
  } finally {
    await network.close();
    rstest.useRealTimers();
    rstest.unstubAllEnvs();
  }
});

describe("denied access to the market catalog", () => {
  it.each([
    ["the read is not granted", 403, "CurrentMarketCatalogForbiddenProblem"],
    ["the gateway refuses the storefront principal", 403, "GatewayForbiddenProblem"],
    ["the read is not part of the composed release", 404, "CurrentMarketCatalogNotFoundProblem"],
    [
      "the market module is not part of the approved composition",
      400,
      "GatewayAudienceInvalidProblem",
    ],
  ])(
    "refuses /cs instead of serving the unrestricted catalogue when %s",
    async (_case, status, tag) => {
      ownerResponse = { body: { _tag: tag }, status };
      const refused =
        status === 400
          ? { code: "REQUEST_INVALID", status: 400 }
          : { code: "STOREFRONT_NOT_PERMITTED", status: 403 };
      await expect(
        request.run(() => market$.resolveActiveStorefrontMarket("cs")),
      ).rejects.toMatchObject(refused);
      await expect(request.run(() => market$.storefrontMarketKind("cs"))).rejects.toMatchObject(
        refused,
      );
    },
  );
});
