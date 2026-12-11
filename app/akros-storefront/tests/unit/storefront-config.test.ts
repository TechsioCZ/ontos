import { afterEach, describe, expect, it, vi } from "vitest";
import { getConfig } from "@/ontos/config";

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
