/// <reference types="node" />
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Predicate, Schema } from "effect";
import { CustomerOwnProfileSchema } from "../../../verticals/commerce-customer-context/shared/portal-auth/profile-api.ts";

/**
 * The configured bridge owns the tab lifecycle; its page and context are native Playwright handles.
 * @typedef {Pick<import("playwright-core").BrowserContext, "close"> & {
 *   page: import("playwright-core").Page,
 *   context: import("playwright-core").BrowserContext
 * }} SharedTab
 */
/**
 * @param {unknown} value The configured browser module's exported entrypoint.
 * @returns {value is (options: Pick<import("playwright-core").BrowserContextOptions, "viewport">) => Promise<SharedTab>} Whether the bridge exports its callable tab factory.
 */
const isOpenTab = (value) => Predicate.isFunction(value);
const decodeClient = Schema.decodeUnknownSync(
  Schema.Struct({ openTab: Schema.declare(isOpenTab) }),
);
const decodeLogin = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ outcome: Schema.String })),
);
const decodeProfile = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ profile: CustomerOwnProfileSchema })),
  // Compare the entire returned profile, including any fields added by a forged write.
  { onExcessProperty: "preserve" },
);
const decodeSavedProfile = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ outcome: Schema.String, profile: CustomerOwnProfileSchema }),
  ),
);
const decodeAccount = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ account: Schema.Struct({ email: Schema.String }) })),
);

// Edits a real local customer's Party through the commerce owner, not browser storage.
const base = new URL(process.env.AKROS_TEST_BASE_URL ?? "http://localhost:3070");
assert.ok(["localhost", "127.0.0.1"].includes(base.hostname), "Run against the local demo only");
const email = process.env.AKROS_CUSTOMER_EMAIL;
const password = process.env.AKROS_CUSTOMER_PASSWORD;
assert.ok(
  email !== undefined && email !== "" && password !== undefined && password !== "",
  "Supply a real verified AKROS_CUSTOMER_EMAIL and AKROS_CUSTOMER_PASSWORD",
);
// Shared browser client module (exports `openTab`); machine-specific, so it is configured, never hard-coded.
assert.ok(
  process.env.AKROS_SHARED_BROWSER_CLIENT !== undefined &&
    process.env.AKROS_SHARED_BROWSER_CLIENT !== "",
  "Set AKROS_SHARED_BROWSER_CLIENT to the shared browser client module (exports openTab)",
);
const { openTab } = decodeClient(await import(process.env.AKROS_SHARED_BROWSER_CLIENT));
const tab = await openTab({ viewport: { height: 1000, width: 1440 } });
try {
  const { context, page } = tab;
  page.setDefaultTimeout(120_000);
  page.setDefaultNavigationTimeout(120_000);
  const profileUrl = new URL("/api/ontos/account/profile", base).href;
  const accountPath = "/api/ontos/account";
  const phoneSelector = "#account-phone";
  const headers = { origin: base.origin };
  const anonymous = await context.request.get(profileUrl);
  assert.equal(anonymous.status(), 401, "Anonymous profile reads must be refused");
  await page.goto(new URL("/prihlaseni", base).href, { waitUntil: "domcontentloaded" });
  await page.locator("#login-email").fill(email);
  await page.locator("#login-password").fill(password);
  const loginResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === accountPath && response.request().method() === "POST",
  );
  await page.getByRole("button", { exact: true, name: "Přihlásit se" }).click();
  const login = await loginResponse;
  assert.equal(login.status(), 200, "Real customer sign-in must succeed");
  const loginResult = decodeLogin(await login.text());
  assert.equal(loginResult.outcome, "SESSION_CREATED");
  await page.locator(phoneSelector).waitFor();
  assert.equal(await page.locator("#account-email").inputValue(), email);
  assert.equal(await page.locator("#account-email").getAttribute("readonly"), "");
  // Password inputs exist only in the separate password-change block, never in the profile form.
  assert.equal(await page.locator('form input[type="password"]').count(), 0);
  const beforeResponse = await context.request.get(profileUrl);
  assert.equal(beforeResponse.status(), 200);
  const { profile: before } = decodeProfile(await beforeResponse.text());
  const phone = before.phone === "+420777234567" ? "+420777234568" : "+420777234567";
  await page.locator(phoneSelector).fill(phone);
  const savedResponse = page.waitForResponse(
    (response) => response.url() === profileUrl && response.request().method() === "POST",
  );
  await page.getByRole("button", { exact: true, name: "Uložit změny" }).click();
  const saved = await savedResponse;
  assert.equal(
    saved.status(),
    200,
    "The owner must confirm persistence, not merely accept a request",
  );
  const result = decodeSavedProfile(await saved.text());
  assert.equal(result.outcome, "PROFILE_SAVED");
  assert.equal(result.profile.phone, phone);
  await page
    .getByRole("status")
    .filter({ hasText: "Údaje byly uloženy v OntOS a znovu načteny." })
    .waitFor();
  await page.reload({ waitUntil: "domcontentloaded" });
  assert.equal(await page.locator(phoneSelector).inputValue(), phone);
  const fresh = await context.request.get(profileUrl);
  assert.equal(fresh.status(), 200);
  const { profile } = decodeProfile(await fresh.text());
  assert.equal(profile.phone, phone);
  assert.notEqual(
    profile.version,
    before.version,
    "Native persistence must advance the opaque version",
  );
  const stale = await context.request.post(profileUrl, { data: before, headers });
  assert.equal(stale.status(), 409, "A stale native revision must not overwrite newer data");
  const forged = await context.request.post(profileUrl, {
    data: {
      ...profile,
      contactPointRef: { resourceId: randomUUID() },
      email: "forged-login@example.test",
      legalEntityId: randomUUID(),
      partyId: randomUUID(),
      password: randomUUID(),
      tenantId: randomUUID(),
    },
    headers,
  });
  assert.equal(
    forged.status(),
    200,
    "The BFF must discard browser identity fields before owner dispatch",
  );
  const forgedResult = decodeProfile(await forged.text());
  assert.deepEqual(forgedResult.profile, profile);
  const account = await context.request.get(new URL(accountPath, base).href);
  assert.equal(account.status(), 200);
  const accountResult = decodeAccount(await account.text());
  assert.equal(
    accountResult.account.email,
    email,
    "Contact editing must never change login identity",
  );
  const crossOrigin = await context.request.post(profileUrl, {
    data: profile,
    headers: { origin: "https://other.example" },
  });
  assert.equal(crossOrigin.status(), 403);
  const logoutResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === accountPath && response.request().method() === "POST",
  );
  await page.getByRole("button", { exact: true, name: "Odhlásit se" }).click();
  const logout = await logoutResponse;
  assert.equal(logout.status(), 200);
  await page.waitForURL(new URL("/prihlaseni", base).href);
  const loggedOut = await context.request.get(profileUrl);
  assert.equal(loggedOut.status(), 401);
  process.stdout.write(
    "Real profile: login, persisted phone, fresh read/reload, stale conflict, forged identities, cross-origin refusal and logout passed.\n",
  );
} finally {
  await tab.close();
}
