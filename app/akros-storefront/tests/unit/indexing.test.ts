import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { resolveRobots } from "next/dist/build/webpack/loaders/metadata/resolve-route-data";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import { unstable_getResponseFromNextConfig as responseFor } from "next/experimental/testing/server";
import robots from "@/app/robots";
import { generateMetadata } from "@/app/storefront-metadata";
import { absolutePageUrl } from "@/ontos/localized-pages";
import { STORE_PATH_HEADER } from "@/ontos/market-locale";
import { proxy } from "@/proxy";
import storefrontConfig from "../../next.config";
import { nextRequest } from "../support/next-request";

const SETTING = "STOREFRONT_INDEXING_ENABLED";
const host = "other-host.test";
const noindex = { follow: false, index: false, nocache: true };
const privatePages = [
  "/detail-objednavky",
  "/dokonceni-registrace",
  "/historie-objednavek",
  "/kosik",
  "/kosik/dodaci-udaje",
  "/kosik/doprava-platba",
  "/kosik/shrnuti",
  "/muj-ucet",
  "/muj-ucet/faktury",
  "/oblibene",
  "/potvrzeni-objednavky",
  "/prihlaseni",
  "/registrace",
  "/sledovani-zasilky",
  "/vyhledavani",
];
const publicPages = ["/", "/o-nas", "/produkt/sroub", "/kategorie/matice", "/registrace-zavitu"];

const inRequest = async <A>(path: string, work: (request: Request) => Promise<A>) => {
  const context = nextRequest(`https://${host}/cs`, {
    headers: { host, [STORE_PATH_HEADER]: path, "x-forwarded-proto": "https" },
  });
  try {
    return await context.run(() => work(context.request));
  } finally {
    await context.close();
  }
};
const metadataOf = (path: string) => inRequest(path, generateMetadata);
const robotsHeader = async (path: string, requestHost = host) => {
  const context = nextRequest(`https://${requestHost}${path}`, { headers: { host: requestHost } });
  try {
    const response = await context.run(() => proxy(context.request));
    return response.headers.get("x-robots-tag");
  } finally {
    await context.close();
  }
};

afterEach(() => {
  rstest.unstubAllEnvs();
});

describe.each([undefined, "", "false", "1"])("indexing set to %s", (value) => {
  beforeEach(() => {
    rstest.stubEnv(SETTING, value);
  });

  it("keeps the whole shop out of search engines", async () => {
    expect(resolveRobots(robots())).toBe("User-Agent: *\nDisallow: /\n\n");
    const response = await responseFor({
      nextConfig: storefrontConfig(PHASE_DEVELOPMENT_SERVER),
      url: `https://${host}/cs`,
    });
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
    expect(await robotsHeader("/cs/o-nas")).toBeNull();
  });

  it.each([...publicPages, ...privatePages])("keeps %s noindex on its own host", async (path) => {
    const metadata = await metadataOf(path);
    expect(metadata.robots).toEqual(noindex);
    expect(String(metadata.metadataBase)).toBe(`https://${host}/`);
  });

  it("names pages by the requested host", async () => {
    const absolute = await inRequest("/", absolutePageUrl);
    expect(absolute("/cs/o-nas")).toBe(`https://${host}/cs/o-nas`);
  });
});

describe("indexing switched on", () => {
  beforeEach(() => {
    rstest.stubEnv(SETTING, "true");
  });

  it("lets crawlers in, except to the private pages, and names the sitemap", () => {
    const lines = resolveRobots(robots()).split("\n");
    expect(lines).toContain("Allow: /");
    expect(lines).not.toContain("Disallow: /");
    expect(lines).toContain("Sitemap: https://akros.cz/sitemap.xml");
    const disallowed = lines
      .filter((line) => line.startsWith("Disallow: "))
      .map((line) => line.slice("Disallow: ".length));
    for (const path of privatePages) {
      expect(disallowed.some((prefix) => `/cs${path}`.startsWith(prefix))).toBe(true);
    }
    for (const path of ["/cs", "/cs/o-nas", "/cs/produkt/sroub", "/cs/kategorie/matice"]) {
      expect(disallowed.some((prefix) => path.startsWith(prefix))).toBe(false);
    }
  });

  it.each(publicPages)("opens %s at the public origin", async (path) => {
    const metadata = await metadataOf(path);
    expect(metadata.robots).toBeUndefined();
    expect(String(metadata.metadataBase)).toBe("https://akros.cz/");
    expect(metadata.alternates?.canonical).toBe(`/cs${path === "/" ? "" : path}`);
  });

  it.each(privatePages)("keeps %s noindex", async (path) => {
    const metadata = await metadataOf(path);
    expect(metadata.robots).toEqual(noindex);
    expect(await robotsHeader(`/cs${path}`)).toBeNull();
  });

  it("names pages by the public origin on any host", async () => {
    const absolute = await inRequest("/", absolutePageUrl);
    expect(absolute("/cs/o-nas")).toBe("https://akros.cz/cs/o-nas");
  });

  it("replaces the noindex header of public pages only", async () => {
    expect(await robotsHeader("/cs/o-nas")).toBe("all");
    expect(await robotsHeader("/api/ontos/search")).toBeNull();
    rstest.stubEnv("AKROS_B2B_HOSTS", "wholesale.test");
    expect(await robotsHeader("/cs", "wholesale.test")).toBe("noindex, nofollow, noarchive");
  });

  it("does not open ŠroubShop, which has no public origin", () => {
    rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
    expect(resolveRobots(robots())).toBe("User-Agent: *\nDisallow: /\n\n");
  });
});
