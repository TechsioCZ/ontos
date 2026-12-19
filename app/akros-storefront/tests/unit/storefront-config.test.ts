import { afterEach, describe, expect, it, vi } from "vitest";
import { getConfig, onlinePaymentGateway } from "@/ontos/config";

afterEach(() => vi.unstubAllEnvs());

describe("storefront identity configuration", () => {
  it("keeps the original demo storefront when nothing is configured", () => {
    const unconfiguredAppId = ["ONTOS_STOREFRONT_APP_ID", undefined] satisfies Parameters<
      typeof vi.stubEnv
    >;
    vi.stubEnv(...unconfiguredAppId);
    vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "");
    expect(getConfig()).toMatchObject({
      appId: "akros-storefront",
      legalEntityId: "71000000-0000-4000-8000-000000000024",
    });
  });

  it("reads the app id and the selling legal entity at request time", () => {
    vi.stubEnv("ONTOS_STOREFRONT_APP_ID", "sroubshop-storefront");
    vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", " 71000000-0000-4000-8000-000000000099 ");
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
      vi.stubEnv("ONTOS_AKROS_CUT_PILOT", "true");
      vi.stubEnv("ULTRAMODERN_DEPLOYMENT_ENVIRONMENT", environment ?? undefined);
      vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId ?? undefined);
      expect(getConfig().cutPilotEnabled).toBe(expected);
    },
  );

  it.each([
    ["true", "71000000-0000-4000-8000-000000000099", true],
    ["true", "71000000-0000-4000-8000-000000000098", false],
    ["false", "71000000-0000-4000-8000-000000000099", false],
    ["true", "", false],
  ])("scopes cutting with flag %s and configured company %s", (flag, cutCompany, expected) => {
    vi.stubEnv("ULTRAMODERN_DEPLOYMENT_ENVIRONMENT", "stage");
    vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "71000000-0000-4000-8000-000000000099");
    vi.stubEnv("ONTOS_AKROS_CUT_TO_LENGTH", flag);
    vi.stubEnv("ONTOS_AKROS_CUT_TO_LENGTH_LEGAL_ENTITY_ID", cutCompany);
    expect(getConfig().cutToLengthEnabled).toBe(expected);
  });

  it.each([
    ["ONTOS_STOREFRONT_APP_ID", "Šroub Shop"],
    ["ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "akros"],
  ])("fails loudly on an invalid %s", (name, value) => {
    vi.stubEnv(name, value);
    expect(() => getConfig()).toThrow(name);
  });
});

describe("Comgate storefront configuration", () => {
  it("offers card payment only with all three Comgate variables or the demo switch", () => {
    vi.stubEnv("AKROS_COMGATE_MERCHANT", "");
    vi.stubEnv("AKROS_COMGATE_SECRET", "");
    vi.stubEnv("AKROS_COMGATE_TEST", "");
    vi.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "");
    expect(getConfig().comgate).toBeUndefined();
    expect(onlinePaymentGateway()).toBeNull();
    vi.stubEnv("ONTOS_DEMO_CARD_GATEWAY", "true");
    expect(onlinePaymentGateway()).toBe("mock");
    vi.stubEnv("AKROS_COMGATE_MERCHANT", "123456");
    vi.stubEnv("AKROS_COMGATE_SECRET", "shop-secret");
    vi.stubEnv("AKROS_COMGATE_TEST", "true");
    expect(getConfig().comgate).toEqual({ merchant: "123456", secret: "shop-secret", test: true });
    expect(onlinePaymentGateway()).toBe("comgate");
  });

  it.each([
    ["AKROS_COMGATE_MERCHANT", "123456"],
    ["AKROS_COMGATE_SECRET", "shop-secret"],
  ])("fails loudly on a half-set Comgate configuration (%s)", (name, value) => {
    vi.stubEnv("AKROS_COMGATE_MERCHANT", "");
    vi.stubEnv("AKROS_COMGATE_SECRET", "");
    vi.stubEnv("AKROS_COMGATE_TEST", "true");
    vi.stubEnv(name, value);
    expect(() => getConfig()).toThrow("AKROS_COMGATE_MERCHANT, AKROS_COMGATE_SECRET");
  });

  it("requires AKROS_COMGATE_TEST to match true or false when Comgate is set", () => {
    vi.stubEnv("AKROS_COMGATE_MERCHANT", "123456");
    vi.stubEnv("AKROS_COMGATE_SECRET", "shop-secret");
    vi.stubEnv("AKROS_COMGATE_TEST", "maybe");
    expect(() => getConfig()).toThrow("AKROS_COMGATE_TEST");
  });
});
