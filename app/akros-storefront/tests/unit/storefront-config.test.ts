import { afterEach, describe, expect, it, rstest } from "@rstest/core";
import { getConfig, onlinePaymentGateway } from "@/ontos/config";

afterEach(() => {
  rstest.unstubAllEnvs();
});

describe("storefront identity configuration", () => {
  it("keeps the original demo storefront when nothing is configured", () => {
    const unconfiguredAppId = ["ONTOS_STOREFRONT_APP_ID", undefined] satisfies Parameters<
      typeof rstest.stubEnv
    >;
    rstest.stubEnv(...unconfiguredAppId);
    rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "");
    expect(getConfig()).toMatchObject({
      appId: "akros-storefront",
      legalEntityId: "71000000-0000-4000-8000-000000000024",
    });
  });

  it("reads the app id and the selling legal entity at request time", () => {
    rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "sroubshop-storefront");
    rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", " 71000000-0000-4000-8000-000000000099 ");
    expect(getConfig()).toMatchObject({
      appId: "sroubshop-storefront",
      legalEntityId: "71000000-0000-4000-8000-000000000099",
    });
  });

  it.each([
    { environment: "development", expected: true, legalEntityId: null },
    { environment: "stage", expected: false, legalEntityId: null },
    { environment: null, expected: false, legalEntityId: null },
    {
      environment: "development",
      expected: false,
      legalEntityId: "71000000-0000-4000-8000-000000000099",
    },
  ])(
    "restricts the cut pilot to AKROS in development with $environment and $legalEntityId",
    ({ environment, expected, legalEntityId }) => {
      rstest.stubEnv("ONTOS_AKROS_CUT_PILOT", "true");
      rstest.stubEnv("ULTRAMODERN_DEPLOYMENT_ENVIRONMENT", environment ?? undefined);
      rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId ?? undefined);
      expect(getConfig().cutPilotEnabled).toBe(expected);
    },
  );

  it.each([
    ["true", "71000000-0000-4000-8000-000000000099", true],
    ["true", "71000000-0000-4000-8000-000000000098", false],
    ["false", "71000000-0000-4000-8000-000000000099", false],
    ["true", "", false],
  ])("scopes cutting with flag %s and configured company %s", (flag, cutCompany, expected) => {
    rstest.stubEnv("ULTRAMODERN_DEPLOYMENT_ENVIRONMENT", "stage");
    rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "71000000-0000-4000-8000-000000000099");
    rstest.stubEnv("ONTOS_AKROS_CUT_TO_LENGTH", flag);
    rstest.stubEnv("ONTOS_AKROS_CUT_TO_LENGTH_LEGAL_ENTITY_ID", cutCompany);
    expect(getConfig().cutToLengthEnabled).toBe(expected);
  });

  it.each([
    ["ONTOS_STOREFRONT_APP_ID", "Šroub Shop"],
    ["ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "akros"],
  ])("fails loudly on an invalid %s", (name, value) => {
    rstest.stubEnv(name, "");
    expect(getConfig().appId).toBeDefined();
    rstest.stubEnv(name, value);
    expect(() => getConfig()).toThrow(Error);
  });
});

describe("Comgate storefront configuration", () => {
  it("offers card payment only with all three Comgate variables or the demo switch", () => {
    rstest.stubEnv("AKROS_COMGATE_MERCHANT", "");
    rstest.stubEnv("AKROS_COMGATE_SECRET", "");
    rstest.stubEnv("AKROS_COMGATE_TEST", "");
    rstest.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "");
    expect(getConfig().comgate).toBeUndefined();
    expect(onlinePaymentGateway()).toBeNull();
    rstest.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "true");
    expect(onlinePaymentGateway()).toBe("mock");
    rstest.stubEnv("AKROS_COMGATE_MERCHANT", "123456");
    rstest.stubEnv("AKROS_COMGATE_SECRET", "shop-secret");
    rstest.stubEnv("AKROS_COMGATE_TEST", "true");
    expect(getConfig().comgate).toEqual({ merchant: "123456", secret: "shop-secret", test: true });
    expect(onlinePaymentGateway()).toBe("comgate");
  });

  it.each([
    ["AKROS_COMGATE_MERCHANT", "123456"],
    ["AKROS_COMGATE_SECRET", "shop-secret"],
  ])("fails loudly on a half-set Comgate configuration (%s)", async (name, value) => {
    rstest.stubEnv("AKROS_COMGATE_MERCHANT", "");
    rstest.stubEnv("AKROS_COMGATE_SECRET", "");
    rstest.stubEnv("AKROS_COMGATE_TEST", "true");
    expect(getConfig().comgate).toBeUndefined();
    rstest.stubEnv(name, value);
    const [gateway] = await Promise.allSettled([Promise.try(onlinePaymentGateway)]);
    expect(gateway.status).toBe("rejected");
  });
  it("requires AKROS_COMGATE_TEST to match true or false when Comgate is set", () => {
    rstest.stubEnv("AKROS_COMGATE_MERCHANT", "123456");
    rstest.stubEnv("AKROS_COMGATE_SECRET", "shop-secret");
    rstest.stubEnv("AKROS_COMGATE_TEST", "false");
    expect(onlinePaymentGateway()).toBe("comgate");
    rstest.stubEnv("AKROS_COMGATE_TEST", "maybe");
    expect(() => getConfig()).toThrow(Error);
  });
});
