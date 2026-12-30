import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import { unstable_getResponseFromNextConfig as responseFor } from "next/experimental/testing/server";
import { describe, expect, it } from "@rstest/core";
import storefrontConfig from "../../next.config";

const nextConfig = storefrontConfig(PHASE_DEVELOPMENT_SERVER);
const cacheControl = async (path: string) => {
  const response = await responseFor({ nextConfig, url: `https://shop.example.test${path}` });
  return response.headers.get("cache-control");
};

describe("browser cache of files in public/", () => {
  it.each(["/akros/logo-akros.svg", "/storefront/footer/phone.png", "/sroubshop/home/a.svg"])(
    "keeps %s without asking again on every page",
    async (path) => {
      expect(await cacheControl(path)).toBe("public, max-age=3600, stale-while-revalidate=86400");
    },
  );

  it.each(["/cs", "/cs/kosik", "/api/ontos/cart", "/obrazky/a/b"])(
    "adds no shared caching to %s",
    async (path) => {
      expect(await cacheControl(path)).toBeNull();
    },
  );
});
