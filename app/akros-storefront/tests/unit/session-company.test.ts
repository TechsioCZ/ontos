import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import { proxy } from "@/proxy";
import { listCompanyGrants } from "@/ontos/company-account";
import { inDetached } from "@/ontos/detached";
import { isBusinessSession, readSessionCompany } from "@/ontos/session-company";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { stubStorefrontClient } from "../support/owner-relay";
import { activeCompany, portalAccountAnswer } from "../support/portal-account";
import { storefrontApiDouble } from "../support/storefront-api";

const cookie = "commerce-portal.session_token=fixture";
const company = activeCompany;
let network: Awaited<ReturnType<typeof serveHttp>>;
let asked: string[];
let answer: () => Response;

beforeEach(async () => {
  asked = [];
  answer = () => portalAccountAnswer(company);
  network = await serveHttp(
    storefrontApiDouble(({ path }) => {
      asked.push(path);
      return path === "/portal-account" ? answer() : Response.json({ grants: [] });
    }),
  );
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
});
afterEach(async () => {
  await network.close();
  rstest.unstubAllEnvs();
});

const grants = async (id: string) => await listCompanyGrants("https://shop.test", cookie, id);
const inRequest = async <A>(
  work: (request: ReturnType<typeof nextRequest>["request"]) => A,
  headers?: Record<string, string>,
  path = "/cs",
): Promise<Awaited<A>> => {
  const context = nextRequest(`https://shop.test${path}`, {
    headers: { host: "shop.test", ...(headers ?? { cookie }) },
  });
  try {
    return await context.run(() => work(context.request));
  } finally {
    await context.close();
  }
};

it("names the one company the signed-in account buys for", async () => {
  expect(await inRequest(readSessionCompany)).toEqual(company);
  expect(await inRequest(isBusinessSession)).toBe(true);
});

it("is no company for a guest, who asks no owner, for a retail customer or an unfinished registration", async () => {
  expect(await inRequest(readSessionCompany, {})).toBeNull();
  expect(asked).toEqual([]);
  answer = () => portalAccountAnswer();
  expect(await inRequest(readSessionCompany)).toBeNull();
  answer = () => Response.json({ state: "anonymous" });
  expect(await inRequest(readSessionCompany)).toBeNull();
  answer = () => Response.json({ code: "PROFILE_ACCESS_DENIED" }, { status: 403 });
  expect(await inRequest(readSessionCompany)).toBeNull();
});

it("gives an unusable company no company features, and never turns a failed read into retail", async () => {
  answer = () => portalAccountAnswer({ state: "UNAVAILABLE" });
  expect(await inRequest(readSessionCompany)).toBe("unavailable");
  expect(await inRequest(isBusinessSession)).toBe(false);
  answer = () => Response.json({ code: "CUSTOMER_DATA_UNAVAILABLE" }, { status: 500 });
  await expect(inRequest(isBusinessSession)).rejects.toThrow();
});

it("keeps the session out of work every visitor shares, and the other shops unchanged", async () => {
  expect(await inRequest(() => inDetached(readSessionCompany))).toBeNull();
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  expect(await inRequest(readSessionCompany)).toBeNull();
  expect(asked).toEqual([]);
});

it("opens company data only for the session's own company and permission", async () => {
  await expect(grants(company.counterpartyId)).resolves.toEqual([]);
  await expect(grants(crypto.randomUUID())).rejects.toMatchObject({ status: 403 });
  answer = () => portalAccountAnswer({ ...company, permissions: ["counterparty.profile.read"] });
  await expect(grants(company.counterpartyId)).rejects.toMatchObject({ status: 403 });
  answer = () => portalAccountAnswer({ state: "UNAVAILABLE" });
  await expect(grants(company.counterpartyId)).rejects.toMatchObject({ status: 503 });
  answer = () => portalAccountAnswer();
  await expect(grants(company.counterpartyId)).rejects.toMatchObject({ status: 403 });
});

it.each(["/cs", "/cs/muj-ucet", "/api/ontos/search", "/obrazky/p1/asset", "/stara-adresa"])(
  "forbids every cache to keep %s for a signed-in visitor, and leaves a guest's answer as it was",
  async (path) => {
    const signedIn = await inRequest((request) => proxy(request), { cookie }, path);
    expect(signedIn.headers.get("cache-control")).toBe("private, no-store");
    const guest = await inRequest((request) => proxy(request), { cookie: "theme=x" }, path);
    expect(guest.headers.get("cache-control")).toBeNull();
    expect(guest.status).toBe(signedIn.status);
  },
);

it("keeps build files cacheable, and asks nobody to sign in", async () => {
  const file = await inRequest(
    (request) => proxy(request),
    { cookie },
    "/_next/static/chunks/a.js",
  );
  expect(file.headers.get("cache-control")).toBeNull();
  const invitation = `/cs/pozvanka/${crypto.randomUUID()}`;
  const page = await inRequest((request) => proxy(request), {}, invitation);
  expect(page.headers.get("x-middleware-rewrite")).toContain(invitation.slice(3));
});
