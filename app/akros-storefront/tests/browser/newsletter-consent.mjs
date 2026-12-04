import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Predicate, Redacted, Schema } from "effect";
import { STAGE_CUSTOMER_EMAIL } from "../../../scripts/demo/prepare-stage-customer.mts";
import { DEFAULT_PASSWORD } from "../../../scripts/ops/stage-demo-verify.mjs";
import {
  CustomerOwnConsentSchema,
  UpdateCustomerOwnConsentSchema,
} from "../../../verticals/commerce-customer-context/shared/portal-auth/consent-api.ts";

const decodeStageEdge = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ storefrontHostname: Schema.String })),
);
const decodeConsent = Schema.decodeUnknownSync(
  // Validate without rebuilding the consent: equality assertions must still see unexpected fields.
  Schema.fromJsonString(
    Schema.Struct({ consent: Schema.declare(Schema.is(CustomerOwnConsentSchema)) }),
  ),
);
const decodeChoice = Schema.decodeUnknownSync(
  Schema.fromJsonString(UpdateCustomerOwnConsentSchema),
  { onExcessProperty: "error" },
);
const decodeLogin = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ outcome: Schema.String })),
);

// Only CI may exercise the existing operator-prepared stage customer.
assert.equal(process.env.CI, "true", "Run this browser proof on the CI runner only");
// Only the reviewed stage storefront (app/topology/stage-edge.json) holds that customer.
const stageEdge = decodeStageEdge(
  await readFile(new URL("../../../topology/stage-edge.json", import.meta.url), "utf-8"),
);
assert.equal(process.env.AKROS_TEST_BASE_URL, `https://${stageEdge.storefrontHostname}`);
const base = new URL(process.env.AKROS_TEST_BASE_URL);
assert.ok(
  process.env.RUNNER_TEMP !== undefined && process.env.RUNNER_TEMP !== "",
  "The CI runner must own the screenshot directory",
);
const runnerTemp = path.resolve(process.env.RUNNER_TEMP);
const evidence = path.resolve(
  process.env.AKROS_EVIDENCE_DIR ?? path.join(runnerTemp, "newsletter-consent"),
);
const evidenceRelative = path.relative(runnerTemp, evidence);
assert.ok(
  evidenceRelative !== "" &&
    evidenceRelative !== ".." &&
    !evidenceRelative.startsWith("../") &&
    !path.isAbsolute(evidenceRelative),
  "Newsletter screenshots must stay inside the runner temp",
);
assert.ok(
  process.env.E2E_PLAYWRIGHT_MODULE !== undefined && process.env.E2E_PLAYWRIGHT_MODULE !== "",
  "Resolve the existing CI Playwright module first",
);
/**
 * CI owns this installed Playwright module; only its Chromium launch API crosses this boundary.
 * @param {unknown} value The exported launch function.
 * @returns {value is import("playwright-core").BrowserType["launch"]} Whether the export is callable.
 */
const isChromiumLaunch = (value) => Predicate.isFunction(value);
// Keep the native BrowserType instance: launch uses its receiver's internal Playwright state.
const ChromiumLauncher = Schema.declare(
  Schema.is(Schema.Struct({ launch: Schema.declare(isChromiumLaunch) })),
);
const playwright = Schema.decodeUnknownSync(
  Schema.Struct({
    chromium: Schema.optionalKey(ChromiumLauncher),
    default: Schema.optionalKey(Schema.Struct({ chromium: Schema.optionalKey(ChromiumLauncher) })),
  }),
)(await import(pathToFileURL(process.env.E2E_PLAYWRIGHT_MODULE).href));
const chromium = playwright.chromium ?? playwright.default?.chromium;
assert.ok(chromium !== undefined, "The existing CI Playwright module must expose Chromium");
const url = new URL("/api/ontos/account/consent", base).href;
const headers = { origin: base.origin };
/** @type {import("playwright-core").Browser | undefined} */
let browser;
/** @type {import("playwright-core").BrowserContext | undefined} */
let context;
let authenticated = false;
let phase = "browser startup";
// Method, path and status of the latest storefront API response: enough to tell a refusal from an outage.
let lastApiResponse = "none";
/**
 * @template {import("playwright-core").APIResponse | import("playwright-core").Response} Response
 * @param {string} method The observed HTTP method.
 * @param {Response} response The API or page response.
 * @returns {Response} The same response, after recording its safe status.
 */
const seen = (method, response) => {
  lastApiResponse = `${method} ${new URL(response.url()).pathname} HTTP ${String(response.status())}`;
  return response;
};
const api = {
  /** @type {import("playwright-core").APIRequestContext["get"]} */
  get: async (...args) => {
    assert.ok(context !== undefined, "The browser context must be open before API access");
    return seen("GET", await context.request.get(...args));
  },
  /** @type {import("playwright-core").APIRequestContext["post"]} */
  post: async (...args) => {
    assert.ok(context !== undefined, "The browser context must be open before API access");
    return seen("POST", await context.request.post(...args));
  },
};
const notice = {
  language: "cs",
  noticeVersionId: "demo-newsletter.cs.v1",
  wording:
    "Souhlasím se zasíláním novinek a obchodních nabídek AKROS na svůj kontaktní e-mail. Souhlas je dobrovolný, není podmínkou nákupu a mohu jej kdykoli odvolat v části Můj účet. Odvolání neovlivní zákonnost předchozího zpracování.",
};
const fresh = async () => {
  const response = await api.get(url);
  assert.equal(response.status(), 200, "Native Commerce must provide current consent");
  assert.equal(response.headers()["cache-control"], "no-store");
  const { consent } = decodeConsent(await response.text());
  assert.ok(["ABSENT", "GRANTED", "WITHDRAWN"].includes(consent.decision));
  assert.ok(Number.isSafeInteger(consent.revision) && consent.revision >= 0);
  assert.deepEqual(
    consent.notice,
    notice,
    "Commerce must return the exact fixed Czech demo notice",
  );
  return consent;
};
try {
  await mkdir(evidence, { recursive: true });
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { height: 1200, width: 1440 } });
  const page = await context.newPage();
  page.on("response", (response) => {
    if (new URL(response.url()).pathname.startsWith("/api/ontos/")) {
      seen(response.request().method(), response);
    }
  });
  page.setDefaultTimeout(120_000);
  page.setDefaultNavigationTimeout(120_000);
  phase = "anonymous access and real login";
  const anonymousRead = await api.get(url);
  assert.equal(anonymousRead.status(), 401);
  const anonymousCrossOrigin = await api.post(url, {
    data: {},
    headers: { origin: "https://other.example" },
  });
  assert.equal(anonymousCrossOrigin.status(), 403);
  // Before React hydrates, a click submits the bare form (form-encoded, refused with 415) or toggles
  // the bare checkbox without a request. Interact as a user who waits for the page to become live.
  /** @param {import("playwright-core").Locator} locator The control that must finish hydrating. */
  const hydrated = async (locator) => {
    const element = await locator.elementHandle();
    await page.waitForFunction(
      (node) => node !== null && Object.keys(node).some((key) => key.startsWith("__reactProps$")),
      element,
    );
  };
  await page.goto(new URL("/prihlaseni", base).href, { waitUntil: "domcontentloaded" });
  await hydrated(page.locator("#login-email"));
  await page.locator("#login-email").fill(STAGE_CUSTOMER_EMAIL);
  await page.locator("#login-password").fill(Redacted.value(DEFAULT_PASSWORD));
  const [login] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/ontos/account" &&
        response.request().method() === "POST",
    ),
    page.getByRole("button", { exact: true, name: "Přihlásit se" }).click(),
  ]);
  authenticated = login.status() === 200;
  assert.equal(login.status(), 200);
  const loginResult = decodeLogin(await login.text());
  assert.equal(loginResult.outcome, "SESSION_CREATED");
  const checkbox = page.getByRole("checkbox", {
    exact: true,
    name: "Souhlasím se zasíláním newsletteru e-mailem",
  });
  await checkbox.waitFor();
  const before = await fresh();
  assert.equal(await checkbox.isChecked(), before.decision === "GRANTED");
  assert.ok(await page.getByText(before.notice.wording, { exact: true }).isVisible());
  /** @param {typeof UpdateCustomerOwnConsentSchema.Type["decision"]} decision The explicit user choice. */
  const choose = async (decision) => {
    const previous = await fresh();
    assert.notEqual(previous.decision, decision, "The UI must make an explicit state change");
    await hydrated(checkbox);
    await checkbox.focus();
    const [response] = await Promise.all([
      page.waitForResponse(
        (candidate) => candidate.url() === url && candidate.request().method() === "POST",
      ),
      checkbox.press("Space"),
    ]);
    assert.equal(response.status(), 200, "Native Commerce must commit the requested choice");
    const input = decodeChoice(response.request().postData());
    assert.deepEqual(
      new Set(Object.keys(input)),
      new Set([
        "decision",
        "expectedRevision",
        "noticeAcknowledged",
        "noticeVersionId",
        "requestId",
      ]),
    );
    assert.equal(input.decision, decision);
    assert.equal(input.expectedRevision, previous.revision);
    assert.equal(input.noticeVersionId, previous.notice.noticeVersionId);
    assert.match(
      input.requestId,
      /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu,
    );
    assert.equal(input.noticeAcknowledged, decision === "GRANTED");
    const { consent: committed } = decodeConsent(await response.text());
    assert.equal(committed.decision, decision);
    assert.equal(committed.revision, previous.revision + 1);
    assert.deepEqual(committed.notice, previous.notice);
    await page.getByRole("status").filter({ hasText: "Volba byla uložena v OntOS." }).waitFor();
    assert.equal(await checkbox.isChecked(), decision === "GRANTED");
    assert.deepEqual(await fresh(), committed, "POST must return the committed Commerce state");
    return { committed, input };
  };
  // A previous CI run may already have granted consent. Explicitly withdraw before granting again.
  phase = "explicit UI grant";
  if (before.decision === "GRANTED") {
    await choose("WITHDRAWN");
  }
  const { committed: granted, input: grant } = await choose("GRANTED");
  phase = "current replay and authority stripping";
  const replay = await api.post(url, { data: grant, headers });
  assert.equal(replay.status(), 200, "The unchanged latest request must replay without mutation");
  const replayResult = decodeConsent(await replay.text());
  assert.deepEqual(replayResult.consent, granted);
  assert.deepEqual(await fresh(), granted);
  const forgedIdentity = await api.post(url, {
    data: {
      ...grant,
      actorPrincipalId: randomUUID(),
      credentialRef: "browser-selected-credential",
      legalEntityId: randomUUID(),
      partyId: randomUUID(),
      proof: { kind: "browser-selected-proof" },
      providerSubjectId: "browser-selected-subject",
      scope: { scopeRef: "browser-selected-scope" },
      sessionRef: "browser-selected-session",
      tenantId: randomUUID(),
    },
    headers,
  });
  assert.equal(
    forgedIdentity.status(),
    200,
    "The storefront must strip browser-selected authority",
  );
  const forgedIdentityResult = decodeConsent(await forgedIdentity.text());
  assert.deepEqual(forgedIdentityResult.consent, granted);
  phase = "changed payload with the latest request UUID";
  const changed = await api.post(url, {
    data: { ...grant, decision: "WITHDRAWN" },
    headers,
  });
  process.stdout.write(
    `Newsletter changed-payload check: HTTP ${String(changed.status())}, expected 409.\n`,
  );
  assert.equal(changed.status(), 409, "A latest request UUID cannot authorize changed input");
  phase = "invented notice version refusal";
  const versionForgery = await api.post(url, {
    data: {
      ...grant,
      expectedRevision: granted.revision,
      noticeVersionId: randomUUID(),
      requestId: randomUUID(),
    },
    headers,
  });
  process.stdout.write(
    `Newsletter notice-version check: HTTP ${String(versionForgery.status())}, expected 409.\n`,
  );
  assert.equal(versionForgery.status(), 409, "A browser cannot invent a demo notice version");
  phase = "stale revision refusal";
  const staleRevision = await api.post(url, {
    data: { ...grant, requestId: randomUUID() },
    headers,
  });
  process.stdout.write(
    `Newsletter stale-revision check: HTTP ${String(staleRevision.status())}, expected 409.\n`,
  );
  assert.equal(staleRevision.status(), 409, "A new request must use the current revision");
  phase = "cross-origin refusal";
  const crossOrigin = await api.post(url, {
    data: grant,
    headers: { origin: "https://other.example" },
  });
  process.stdout.write(
    `Newsletter cross-origin check: HTTP ${String(crossOrigin.status())}, expected 403.\n`,
  );
  assert.equal(crossOrigin.status(), 403);
  assert.deepEqual(await fresh(), granted);
  phase = "grant reload and screenshot";
  await page.reload({ waitUntil: "domcontentloaded" });
  await checkbox.waitFor();
  assert.equal(await checkbox.isChecked(), true, "Grant must survive a native GET and reload");
  await page.locator("section[aria-labelledby='newsletter-consent-heading']").screenshot({
    path: path.join(evidence, "newsletter-granted.png"),
  });
  phase = "explicit UI withdrawal and old grant replay";
  const { committed: withdrawn, input: withdrawal } = await choose("WITHDRAWN");
  assert.notEqual(withdrawal.requestId, grant.requestId);
  const oldGrant = await api.post(url, { data: grant, headers });
  assert.equal(oldGrant.status(), 409, "An old grant retry must never undo a later withdrawal");
  assert.deepEqual(await fresh(), withdrawn);
  phase = "withdrawal reload and screenshot";
  await page.reload({ waitUntil: "domcontentloaded" });
  await checkbox.waitFor();
  assert.equal(
    await checkbox.isChecked(),
    false,
    "Withdrawal must survive a native GET and reload",
  );
  assert.ok(await page.getByText("Stav v OntOS: souhlas odvolán.", { exact: true }).isVisible());
  assert.deepEqual(await fresh(), withdrawn);
  await page.locator("section[aria-labelledby='newsletter-consent-heading']").screenshot({
    path: path.join(evidence, "newsletter-withdrawn.png"),
  });
  phase = "logout and no signup intent";
  const [logout] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/ontos/account" &&
        response.request().method() === "POST",
    ),
    page.getByRole("button", { exact: true, name: "Odhlásit se" }).click(),
  ]);
  assert.equal(logout.status(), 200);
  authenticated = false;
  await page.waitForURL(new URL("/prihlaseni", base).href);
  const loggedOutRead = await api.get(url);
  assert.equal(loggedOutRead.status(), 401);
  const loggedOutWrite = await api.post(url, {
    data: { ...grant, requestId: randomUUID() },
    headers,
  });
  assert.equal(loggedOutWrite.status(), 401);
  await page.goto(new URL("/registrace", base).href, { waitUntil: "domcontentloaded" });
  await page.locator("#register-email").waitFor();
  assert.equal(
    await page.getByRole("checkbox", { name: /newsletter/iu }).count(),
    0,
    "No newsletter intent is collected before identity verification",
  );
  process.stdout.write(
    "Real newsletter grant, revision conflicts, replay, authority stripping, persisted withdrawal and no signup intent passed.\n",
  );
} catch {
  // Playwright errors can contain filled input values. Never log raw errors, headers or credentials.
  process.stderr.write(
    `Newsletter proof failed during ${phase} (latest API response: ${lastApiResponse}).\n`,
  );
  process.exitCode = 1;
} finally {
  try {
    // A failed assertion after a committed grant must not leave the shared fixture subscribed.
    if (authenticated) {
      const current = await fresh();
      if (current.decision !== "WITHDRAWN") {
        const cleanup = await api.post(url, {
          data: {
            decision: "WITHDRAWN",
            expectedRevision: current.revision,
            noticeAcknowledged: false,
            noticeVersionId: current.notice.noticeVersionId,
            requestId: randomUUID(),
          },
          headers,
        });
        assert.equal(cleanup.status(), 200);
      }
      const afterCleanup = await fresh();
      assert.equal(afterCleanup.decision, "WITHDRAWN");
    }
  } catch {
    process.stderr.write(
      `Newsletter fixture withdrawal cleanup failed (latest API response: ${lastApiResponse}).\n`,
    );
    process.exitCode = 1;
  } finally {
    try {
      await context?.close();
    } catch {
      process.stderr.write("Newsletter browser context cleanup failed.\n");
      process.exitCode = 1;
    } finally {
      try {
        await browser?.close();
      } catch {
        process.stderr.write("Newsletter browser cleanup failed.\n");
        process.exitCode = 1;
      }
    }
  }
}
