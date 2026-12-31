import { POST as apply } from "@/app/api/ontos/account/company-request/route";
import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import { Schema } from "effect";
import { Window } from "happy-dom";
import { nextRequest } from "../support/next-request";
import { serveHttp } from "../support/http";
import { TOKEN_PATH, tokenAnswer, stubStorefrontClient } from "../support/owner-relay";
import { proxy } from "@/proxy";
import { POST } from "@/app/api/ontos/account/route";

const host = "wholesale.test";
const cookie = "commerce-portal.session_token=test";
const run = async (path: string, headers: Record<string, string> = {}) => {
  const context = nextRequest(`https://${host}${path}`, { headers: { host, ...headers } });
  try {
    return await context.run(() => proxy(context.request));
  } finally {
    await context.close();
  }
};
const optimized = (path: string) => `/_next/image?url=${encodeURIComponent(path)}&w=256&q=75`;
const checkCompanyPhoto = async (path: string) => {
  const [image, direct, retail] = await Promise.all([
    run(optimized(path), { cookie }),
    run(path, { cookie }),
    run(optimized(path), { host: "retail.test" }),
  ]);
  expect(image.status).toBe(404);
  expect(image.headers.get("cache-control")).toBe("private, no-store");
  expect(direct.headers.get("x-middleware-next")).toBe("1");
  expect(retail.headers.get("x-middleware-next")).toBe("1");
};
beforeEach(() => {
  rstest.stubEnv("AKROS_B2B_HOSTS", "partner.test, wholesale.test");
});
afterEach(() => {
  rstest.unstubAllEnvs();
});

it.each([
  "/",
  "/cs",
  "/cs/produkt/sroub",
  "/cs/kategorie/matice",
  "/cs/vyhledavani",
  "/cs/registrace",
  "/cs/kontakty/produkt",
  "/cs/pokladna",
  "/cs/muj-ucet",
  "/cs/kosik",
  "/obrazky/clanky/blog-kontakty/cs/a/b/c/full",
  "/obrazky/item/image",
  "/_next/image",
])("gates %s before routing", async (path) => {
  const response = await run(path, {
    host: "WHOLESALE.test.:443",
    "x-forwarded-host": "retail.test",
  });
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toContain("/cs/prihlaseni");
  expect(response.headers.get("x-robots-tag")).toContain("noindex");
});
it.each([
  "/api/ontos/search",
  "/api/ontos/cart",
  "/api/ontos/exists",
  "/api/ontos/product-variants/abc",
  "/api/ontos/checkout",
  "/api/ontos/account",
  "/api/ontos/enrollment",
])("rejects anonymous API %s", async (path) => {
  const result = await run(path);
  expect(result.status).toBe(401);
});
it("does not expose feeds, sitemaps, enrollment or catalog chrome at login", async () => {
  const feed = await run("/api/feeds/cs/google.xml");
  expect(feed.status).toBe(404);
  const sitemap = await run("/sitemap.xml");
  expect(sitemap.status).toBe(404);
  const robots = await run("/robots.txt");
  const policy = await robots.text();
  const directives = policy
    .trim()
    .split(/\r?\n/u)
    .map((row) => row.split(":").map((part) => part.trim().toLowerCase()));
  expect(directives).toContainEqual(["disallow", "/"]);
  const login = await run("/cs/prihlaseni");
  expect(login.status).toBe(200);
  const response = await POST(
    new Request(`https://${host}/api/ontos/account`, {
      body: '{"operation":"register"}',
      headers: { "content-type": "application/json", host, origin: `https://${host}` },
      method: "POST",
    }),
  );
  expect(response.status).toBe(403);
});
it("keeps retail public and rechecks the live company grant on every B2B request", async () => {
  const subject = {
    counterpartyId: crypto.randomUUID(),
    permissions: ["counterparty.profile.read"],
    profileId: crypto.randomUUID(),
    state: "ACTIVE",
  };
  let approved = false;
  const network = await serveHttp((request) => {
    if (new URL(request.url).pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    if (
      request.headers.get("ontos-channel") !== "B2B" ||
      request.headers.get("ontos-customer-session") !== cookie ||
      !request.url.endsWith("/me")
    ) {
      return new Response(null, { status: 400 });
    }
    return Response.json({ counterparties: approved ? [subject] : [] });
  });
  try {
    rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
    stubStorefrontClient();
    rstest.stubEnv("AKROS_B2B_CLIENT_ID", "business");
    rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "test-only");
    const search = "/api/ontos/search";
    const retail = await run(search, { host: "retail.test", "x-forwarded-host": host });
    expect(retail.headers.get("x-middleware-next")).toBe("1");
    const refused = await run("/cs", { cookie });
    expect(refused.status).toBe(403);
    approved = true;
    const allowed = await run(search, { cookie });
    expect(allowed.headers.get("x-middleware-next")).toBe("1");
    await Promise.all(
      [
        "/obrazky/item/image",
        "/novinky-z-erp/obrazky/item/image",
        "/obrazky/clanky/article/full",
      ].map(checkCompanyPhoto),
    );
    const banner = await run(optimized("/akros/home/carousel/banner.jpg"), { cookie });
    expect(banner.headers.get("x-middleware-next")).toBe("1");
    // A staff operator or partially revoked buyer can still have access-management permissions.
    subject.permissions = ["counterparty.access.read"];
    const operator = await run(search, { cookie });
    expect(operator.status).toBe(403);
    subject.permissions = ["counterparty.profile.read"];
    subject.state = "SUSPENDED";
    const suspended = await run(search, { cookie });
    expect(suspended.status).toBe(403);
    approved = false;
    const revoked = await run(search, { cookie });
    expect(revoked.status).toBe(403);
  } finally {
    await network.close();
  }
});

it("resolves simultaneous Czech requests with separate applications, tokens and directories", async () => {
  rstest.resetModules();
  const { createMarketReadOperation } = await import("@/ontos/market");
  const seller = crypto.randomUUID();
  const effectivePeriod = { startsAt: "2020-01-01T00:00:00.000Z" };
  const sellingLegalEntityRef = { resourceId: seller };
  const markets = ["B2C", "B2B"].map((marketCode) => ({
    effectivePeriod,
    lifecycle: "ACTIVE",
    marketCode,
    marketRef: { resourceId: crypto.randomUUID() },
    sellingLegalEntityRef,
    supportedLocales: ["cs"],
  }));
  const associations = markets.map(({ marketCode: channel, marketRef }) => ({
    channel,
    effectivePeriod,
    marketRef,
    sellingLegalEntityRef,
    storefrontRef: { appId: channel === "B2B" ? "business-cz" : "akros-storefront" },
  }));
  const network = await serveHttp((request) => {
    const auth = request.headers.get("authorization");
    if (new URL(request.url).pathname === TOKEN_PATH) {
      return tokenAnswer(
        auth === `Basic ${Buffer.from("business:test-only").toString("base64")}` ? "B2B" : "B2C",
      );
    }
    if (auth !== `Bearer ${request.headers.get("ontos-channel")}`) {
      return new Response(null, { status: 403 });
    }
    return Response.json({ associations, markets });
  });
  try {
    rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
    rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", seller);
    stubStorefrontClient();
    rstest.stubEnv("AKROS_B2B_APP_ID", "business-cz");
    rstest.stubEnv("AKROS_B2B_CLIENT_ID", "business");
    rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "test-only");
    const directory = async (name: string) => {
      const context = nextRequest(`https://${name}/cs`, { headers: { host: name } });
      const operation = createMarketReadOperation();
      try {
        const result = await context.run(operation.directory);
        return result.entries.map(({ marketCode }) => marketCode);
      } finally {
        operation.dispose();
        await context.close();
      }
    };
    expect(await Promise.all([directory(host), directory("retail.test")])).toEqual([
      ["B2B"],
      ["B2C"],
    ]);
  } finally {
    await network.close();
  }
});

it.each(["kontakty", "doprava-a-platba", "obchodni-podminky", "gdpr"])(
  "opens the public %s page without a company session",
  async (slug) => {
    const direct = await run(`/${slug}`);
    expect(direct.headers.get("location")).toBe(`https://${host}/cs/${slug}`);
    const page = await run(`/cs/${slug}`);
    expect(page.headers.get("x-middleware-rewrite")).toContain(`/${slug}`);
  },
);

it("allows only the invitation page and its static assets before approval", async () => {
  const id = crypto.randomUUID();
  const page = await run(`/cs/pozvanka/${id}`);
  expect(page.headers.get("x-middleware-rewrite")).toContain(`/pozvanka/${id}`);
  const nested = await run(`/cs/pozvanka/${id}/produkt`);
  expect(nested.status).toBe(303);
  const asset = await run("/_next/static/chunks/app.js");
  expect(asset.headers.get("x-middleware-next")).toBe("1");
});

it("reads only the current company’s active colleagues, never a selector in the account URL", async () => {
  const company = crypto.randomUUID();
  const other = crypto.randomUUID();
  const colleague = crypto.randomUUID();
  const profileId = crypto.randomUUID();
  const paths: string[] = [];
  const network = await serveHttp((request) => {
    const { pathname } = new URL(request.url);
    if (pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    paths.push(pathname);
    if (request.headers.get("ontos-customer-session") !== cookie) {
      return new Response(null, { status: 401 });
    }
    if (pathname.endsWith("/me")) {
      return Response.json({
        counterparties: [
          {
            counterpartyId: company,
            permissions: ["counterparty.profile.read", "counterparty.access.read"],
            profileId,
            state: "ACTIVE",
          },
        ],
      });
    }
    if (pathname.endsWith(`/counterparties/${company}/access-grants`)) {
      return Response.json({
        grants: [
          {
            grantId: crypto.randomUUID(),
            permission: "counterparty.access.manage",
            principalId: crypto.randomUUID(),
            scope: "COUNTERPARTY",
            state: "ACTIVE",
          },
          {
            grantId: crypto.randomUUID(),
            permission: "counterparty.profile.read",
            principalId: colleague,
            scope: "COUNTERPARTY",
            state: "ACTIVE",
          },
          {
            grantId: crypto.randomUUID(),
            permission: "counterparty.access.read",
            principalId: colleague,
            scope: "COUNTERPARTY",
            state: "ACTIVE",
          },
          {
            grantId: crypto.randomUUID(),
            permission: "counterparty.profile.read",
            principalId: crypto.randomUUID(),
            scope: "COUNTERPARTY",
            state: "REVOKED",
          },
        ],
      });
    }
    return new Response(null, { status: 403 });
  });
  const context = nextRequest(`https://${host}/cs/muj-ucet?counterpartyId=${other}`, {
    headers: { cookie, host },
  });
  try {
    rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
    rstest.stubEnv("AKROS_B2B_CLIENT_ID", "business");
    rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "test-only");
    const { readCompanies, readCompanyGrants } = await import("@/ontos/company-account");
    expect(await context.run(readCompanies)).toEqual([
      {
        counterpartyId: company,
        permissions: ["counterparty.profile.read", "counterparty.access.read"],
        profileId,
        state: "ACTIVE",
      },
    ]);
    expect(paths.filter((path) => path.endsWith("/access-grants"))).toHaveLength(0);
    const grants = await context.run(() => readCompanyGrants(company));
    expect(
      grants.filter((grant) => grant.state === "ACTIVE").map((grant) => grant.principalId),
    ).toContain(colleague);
    expect(grants.some((grant) => grant.state === "REVOKED")).toBe(true);
    expect(paths.some((path) => path.includes(other))).toBe(false);
  } finally {
    await context.close();
    await network.close();
  }
});

const companyPath = "/api/ontos/account/company-request";
const application = {
  company: "Test s.r.o.",
  email: "test@example.test",
  ico: "01234567",
  name: "Test",
  requestId: crypto.randomUUID(),
};
const submit = async (extra = {}, domain = host, origin = `https://${domain}`, query = "") => {
  const context = nextRequest(`https://${domain}${companyPath}${query}`, {
    body: JSON.stringify({ ...application, ...extra }),
    headers: { "content-type": "application/json", host: domain, origin },
    method: "POST",
  });
  try {
    return await context.run(() => apply(context.request));
  } finally {
    await context.close();
  }
};
it("clears the previous company when IČO changes and ignores its late staff receipt", async () => {
  const submitted = Promise.withResolvers<null>();
  const receipt = Promise.withResolvers<null>();
  const browser = new Window({
    settings: {
      disableJavaScriptFileLoading: true,
      enableJavaScriptEvaluation: true,
      fetch: {
        interceptor: {
          async beforeAsyncRequest({ window }) {
            submitted.resolve(null);
            await receipt.promise;
            return window.Response.json({ submitted: true });
          },
        },
      },
    },
    url: `https://${host}/cs/prihlaseni`,
  });
  try {
    const page = await run("/cs/prihlaseni");
    browser.document.write(await page.text());
    const form = browser.document.querySelector("#company");
    if (!Schema.is(Schema.instanceOf(browser.HTMLFormElement))(form)) {
      throw new Error("Missing company application");
    }
    const input = (key: string, value: string) => {
      const field = form.elements.namedItem(key);
      if (!Schema.is(Schema.instanceOf(browser.HTMLInputElement))(field)) {
        throw new Error(`Missing ${key}`);
      }
      field.value = value;
      field.dispatchEvent(new browser.Event("input", { bubbles: true }));
      return field;
    };
    input("name", application.name);
    input("email", application.email);
    input("ico", application.ico);
    const company = input("company", application.company);
    form.requestSubmit();
    await submitted.promise;
    input("ico", "87654321");
    receipt.resolve(null);
    await browser.happyDOM.waitUntilComplete();
    expect(form.hidden).toBe(false);
    expect(company.value).toBe("");
    expect(form.nextElementSibling?.textContent).toBe("");
    input("company", "Other s.r.o.");
    form.requestSubmit();
    await browser.happyDOM.waitUntilComplete();
    expect(form.hidden).toBe(true);
    expect(form.nextElementSibling?.textContent).toContain("Přístup zatím nebyl udělen");
  } finally {
    receipt.resolve(null);
    await browser.happyDOM.close();
  }
});

it("opens only the dedicated company POST for manual review", async () => {
  const page = await run("/cs/prihlaseni");
  const html = await page.text();
  expect(html).toContain(`action="${companyPath}"`);
  expect(html).toContain("Přístup zatím nebyl udělen");
  await expect(run(companyPath)).resolves.toHaveProperty("status", 401);
  await Promise.all(
    [companyPath, "/api/ontos/inquiries", `${companyPath}/extra`].map(async (endpoint) => {
      const context = nextRequest(`https://${host}${endpoint}`, {
        headers: { host },
        method: "POST",
      });
      try {
        await expect(context.run(() => proxy(context.request))).resolves.toHaveProperty(
          "status",
          endpoint === companyPath ? 200 : 401,
        );
      } finally {
        await context.close();
      }
    }),
  );
  await expect(submit({}, "retail.test")).resolves.toHaveProperty("status", 404);
  await expect(submit({}, host, "https://foreign.test")).resolves.toHaveProperty("status", 403);
  await expect(submit({}, host, "")).resolves.toHaveProperty("status", 403);
  await expect(submit({}, host, undefined, "?accountId=x")).resolves.toHaveProperty("status", 400);
  await expect(submit({ company: "x".repeat(101_000) })).resolves.toHaveProperty("status", 413);
  await Promise.all(
    [
      { productId: "x" },
      { kind: "CONTACT" },
      { action: "grant" },
      { counterpartyId: "x" },
      { ico: "123" },
      { email: "x" },
      { company: " " },
      { name: "x\nFirma: y" },
      { requestId: "x" },
    ].map(async (extra) => {
      const response = await submit(extra);
      expect(response.status).toBe(400);
    }),
  );
});
it("sends only a B2B guest CONTACT and confirms a matching Work receipt on retries", async () => {
  const calls: unknown[] = [];
  const network = await serveHttp(async (request) => {
    if (new URL(request.url).pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    calls.push([
      new URL(request.url).pathname,
      request.headers.get("ontos-channel"),
      request.headers.get("ontos-customer-session"),
      await request.json(),
    ]);
    return Response.json({
      requestId: calls.length === 1 ? crypto.randomUUID() : application.requestId,
      taskId: calls.length === 2 ? "" : "task",
    });
  });
  try {
    rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
    rstest.stubEnv("AKROS_B2B_CLIENT_ID", "business");
    rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "test-only");
    await expect(submit()).resolves.toHaveProperty("status", 503);
    await expect(submit()).resolves.toHaveProperty("status", 503);
    const confirmed = await submit();
    expect(await confirmed.json()).toEqual({ submitted: true });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual([
      expect.stringMatching(/\/inquiries$/u),
      "B2B",
      null,
      {
        description: expect.stringContaining(application.company),
        inquiry: {
          email: application.email,
          kind: "CONTACT",
          message: expect.stringContaining(application.ico),
          name: application.name,
          requestId: application.requestId,
          subject: expect.stringContaining("B2B"),
        },
        title: expect.stringContaining(application.ico),
      },
    ]);
    expect(calls[2]).toEqual(calls[0]);
  } finally {
    await network.close();
  }
});
