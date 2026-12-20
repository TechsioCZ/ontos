import { testMarket } from "./market-fixture";
import { STOREFRONT_TENANT_ID } from "./owner-relay";

const refs = {
  effectivePeriod: { startsAt: "2020-01-01T00:00:00.000Z" },
  marketRef: { resourceId: testMarket.marketId },
  sellingLegalEntityRef: { resourceId: "71000000-0000-4000-8000-000000000024" },
};
export const activeMarketCatalog = {
  associations: [
    {
      ...refs,
      channel: "B2C",
      storefrontRef: { appId: "akros-storefront", tenantId: STOREFRONT_TENANT_ID },
    },
  ],
  markets: [
    {
      ...refs,
      lifecycle: "ACTIVE",
      marketCode: testMarket.marketCode,
      supportedLocales: [testMarket.locale],
    },
  ],
};

export const catalogMarket = {
  configured: true,
  currency: testMarket.currency,
  marketId: testMarket.marketId,
};
