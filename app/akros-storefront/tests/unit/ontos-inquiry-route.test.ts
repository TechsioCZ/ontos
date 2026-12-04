import assert from "node:assert/strict";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/ontos/inquiries/route";
import { readProducts } from "@/ontos/catalog-server";
import { parseInquirySubmission } from "@/ontos/inquiry-model";
import type { InquiryActionPayload, InquirySubmission } from "@/ontos/inquiry-model";
import { browserAt, serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";

const decodeGatewayRequest = Schema.decodeUnknownSync(
  Schema.Struct({
    audience: Schema.String,
    legalEntityId: Schema.String,
    query: Schema.optionalKey(Schema.Unknown),
    readName: Schema.optionalKey(Schema.String),
  }),
  { onExcessProperty: "error" },
);
const decodeActionPayload = Schema.decodeUnknownSync(
  Schema.Struct({
    description: Schema.String,
    storefrontInquiry: Schema.Struct({
      email: Schema.String,
      kind: Schema.Literals(["CONTACT", "PRODUCT_QUESTION", "COMPLAINT"]),
      message: Schema.String,
      name: Schema.String,
      productId: Schema.optionalKey(Schema.String),
      productName: Schema.optionalKey(Schema.String),
      productSlug: Schema.optionalKey(Schema.String),
      requestId: Schema.String,
      subject: Schema.String,
    }),
    title: Schema.String,
  }),
  { onExcessProperty: "error" },
);

const inquiry = {
  email: "customer@example.test",
  kind: "CONTACT",
  message: "Prosím o ověření dostupnosti.",
  name: "Zákazník",
  requestId: "a1234567-1234-4234-8234-123456789abc",
  subject: "Dostupnost materiálu",
};
const submissionKey = expect.stringMatching(
  new RegExp(`^sf-inquiry-${inquiry.requestId}-[\\da-f-]{36}$`, "u"),
);
const accepted = (resourceId = "persisted-task", requestId = inquiry.requestId) => ({
  requestId,
  taskRef: {
    moduleId: "work.tasks",
    resourceId,
    resourceType: "work.tasks.task",
    tenantId: "tenant",
  },
});
const gatewayContextPath = "/shell-super-app-api/auth/api-key/gateway-context";
const gatewayReadPath = "/shell-super-app-api/auth/api-key/gateway-read";
const ownerBase = "/shell-super-app-api/inquiry-test";
const actionPath = `${ownerBase}/work-tasks/actions/submit-storefront-inquiry`;
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const revision = "a".repeat(64);
let network: Awaited<ReturnType<typeof serveHttp>>;
let actionResponses: { body: unknown; status: number }[];
let actionCalls: [string, string, unknown, string | null][];
let answerAction: ((payload: InquiryActionPayload, key: string | null) => Response) | null;
let recordReads: unknown[];
let catalogReads: unknown[];
let previousUrl: string;
let httpFailures: unknown[];
let products: { id: string; name: string; slug: string }[];
const refused = (status: number, code?: string) => ({ body: { code }, status });

const submitIn = async (locale: string | undefined, body: Schema.JsonObject = inquiry) => {
  const headers = new Headers({ "content-type": "application/json" });
  if (locale !== undefined) {
    headers.set("x-akros-market-locale", locale);
  }
  const response = await fetch(`${network.origin}/api/ontos/inquiries`, {
    body: JSON.stringify(body),
    headers,
    method: "POST",
  });
  // The route response is the arrival signal; idle closes the count/negative assertion window.
  await network.idle();
  return response;
};
const submit = (body: Schema.JsonObject = inquiry) => submitIn("cs", body);

beforeEach(async () => {
  previousUrl = window.location.href;
  httpFailures = [];
  actionResponses = [{ body: accepted(), status: 200 }];
  actionCalls = [];
  answerAction = null;
  recordReads = [];
  catalogReads = [];
  products = [];
  const tokens = new Set<string>();
  let issued = 0;
  network = await serveHttp(async (request) => {
    try {
      const path = new URL(request.url).pathname;
      if (path === "/api/ontos/inquiries") {
        const context = nextRequest(request.url, {
          body: await request.text(),
          headers: request.headers,
          method: request.method,
        });
        try {
          return await context.run(() => POST(context.request));
        } finally {
          await context.close();
        }
      }
      if (path === gatewayContextPath || path === gatewayReadPath) {
        assert.equal(request.method, "POST");
        assert.equal(request.headers.get("x-api-key"), "inquiry-test-key");
        const body = decodeGatewayRequest(await request.json());
        assert.equal(body.legalEntityId, legalEntityId);
        issued += 1;
        const context = {
          apiBaseUrl: ownerBase,
          compositionRevision: revision,
          expiresAt: Date.now() + 60_000,
          token: `inquiry-assertion-${issued}`,
        };
        if (path === gatewayContextPath) {
          assert.deepEqual(body, { audience: "work-tasks", legalEntityId });
          tokens.add(context.token);
          return Response.json(context);
        }
        recordReads.push(body);
        const headers = { "x-ontos-gateway-context": JSON.stringify(context) };
        if (body.audience === "commerce-market-catalog") {
          assert.equal(body.readName, "current-market-catalog");
          return Response.json({ associations: [], markets: [] }, { headers });
        }
        assert.equal(body.audience, "merchandise");
        assert.equal(body.readName, "records");
        catalogReads.push(body.query);
        return Response.json({ products, total: products.length }, { headers });
      }
      if (path === actionPath) {
        assert.equal(request.method, "POST");
        const token = request.headers.get("authorization")?.replace(/^Bearer /u, "") ?? "";
        assert.equal(tokens.delete(token), true);
        assert.equal(request.headers.get("x-ontos-composition-revision"), revision);
        const [, vertical, , slug] = path.slice(ownerBase.length).split("/");
        const payload = decodeActionPayload(await request.json());
        actionCalls.push([vertical, slug, payload, request.headers.get("idempotency-key")]);
        if (answerAction !== null) {
          return answerAction(payload, request.headers.get("idempotency-key"));
        }
        const answer =
          actionResponses[Math.min(actionCalls.length - 1, actionResponses.length - 1)];
        return Response.json(answer.body, { status: answer.status });
      }
      throw new Error(`Unexpected HTTP request: ${request.method} ${path}`);
    } catch (error) {
      httpFailures.push(error);
      throw error;
    }
  });
  browserAt(network.origin);
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  vi.stubEnv("ONTOS_AKROS_STOREFRONT_API_KEY", "inquiry-test-key");
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
  vi.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
});
afterEach(async () => {
  try {
    await network.idle();
    await network.close();
    assert.deepEqual(httpFailures, []);
  } finally {
    vi.unstubAllEnvs();
    browserAt(previousUrl);
  }
});
describe("persisted storefront inquiries", () => {
  it("files the inquiry through the narrow Work Tasks action with exactly its payload", async () => {
    const response = await submit({ ...inquiry, name: "  Zákazník ", priority: "URGENT" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ taskId: "persisted-task" });
    expect(actionCalls).toEqual([
      [
        "work-tasks",
        "submit-storefront-inquiry",
        {
          description: "Kontakt: Zákazník <customer@example.test>\n\nProsím o ověření dostupnosti.",
          storefrontInquiry: inquiry,
          title: "Kontaktní dotaz: Dostupnost materiálu",
        },
        submissionKey,
      ],
    ]);
    // The storefront key is admitted on this one action only: no Work Tasks read precedes it.
    expect(recordReads).toEqual([]);
  });
  it("shows the unavailable form after an authorization denial, without another attempt", async () => {
    actionResponses = [refused(403, "action_permission_denied")];
    const response = await submit();
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { message: responseMessage } = await response.json();
    expect(responseMessage).toContain(
      "Kontaktní formulář je dočasně nedostupný. Dotaz nebyl odeslán.",
    );
    expect(actionCalls).toHaveLength(1);
  });
  it("never replays an unknown action outcome or claims definite non-delivery", async () => {
    actionResponses = [refused(503)];
    const response = await submit();
    expect(response.status).toBe(503);
    const { message: responseMessage } = await response.json();
    expect(responseMessage).toContain("nepodařilo potvrdit");
    expect(actionCalls).toHaveLength(1);
  });
  it("does not resend a request id that already belongs to another submission", async () => {
    actionResponses = [refused(409, "work_lifecycle_conflict")];
    const response = await submit();
    expect(response.status).toBe(503);
    const { message: responseMessage } = await response.json();
    expect(responseMessage).toContain("nepodařilo potvrdit");
    expect(actionCalls).toHaveLength(1);
  });
  it.each(["action_already_committed", "work_revision_conflict"])(
    "does not replay %s under a new key or claim definite non-delivery",
    async (code) => {
      actionResponses = [refused(409, code), { body: accepted("existing-task"), status: 200 }];
      const response = await submit();
      expect(response.status).toBe(503);
      const { message } = await response.json();
      expect(message).toContain("nepodařilo potvrdit");
      expect(message).not.toContain("nebyl odeslán");
      expect(actionCalls).toHaveLength(1);
      expect(actionCalls[0]?.[3]).toEqual(submissionKey);
      expect(actionCalls[0]?.[2]).toMatchObject({
        storefrontInquiry: { requestId: inquiry.requestId },
      });
    },
  );
  it("recovers a lost committed receipt on explicit resend without creating another inquiry", async () => {
    const committedKeys = new Set<string | null>();
    const tasks = new Map<
      string,
      { receipt: ReturnType<typeof accepted>; submission: InquirySubmission }
    >();
    // Model the two owner boundaries separately: Action keys cannot replay a commit, but the
    // Work Tasks owner returns the existing task for the same request id and customer fields.
    answerAction = (payload, key) => {
      if (committedKeys.has(key)) {
        return Response.json({ code: "action_already_committed" }, { status: 409 });
      }
      const submission = parseInquirySubmission(payload.storefrontInquiry);
      if (submission === null) {
        throw new Error("Invalid inquiry reached the owner");
      }
      const existing = tasks.get(submission.requestId);
      if (existing !== undefined) {
        if (JSON.stringify(existing.submission) !== JSON.stringify(submission)) {
          return Response.json({ code: "work_lifecycle_conflict" }, { status: 409 });
        }
        committedKeys.add(key);
        return Response.json(existing.receipt);
      }
      tasks.set(submission.requestId, {
        receipt: accepted("existing-task", submission.requestId),
        submission,
      });
      committedKeys.add(key);
      // The owner committed, but its acknowledgement was truncated before it reached AKROS.
      return new Response('{"requestId":', {
        headers: { "content-type": "application/json" },
      });
    };
    const uncertain = await submit();
    expect(uncertain.status).toBe(503);
    const { message: uncertainMessage } = await uncertain.json();
    expect(uncertainMessage).toContain("nepodařilo potvrdit");
    expect(actionCalls).toHaveLength(1);
    expect(tasks.size).toBe(1);
    const retried = await submit();
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ taskId: "existing-task" });
    expect(actionCalls).toHaveLength(2);
    expect(actionCalls[1]?.slice(0, 3)).toEqual(actionCalls[0]?.slice(0, 3));
    expect(actionCalls[0]?.[3]).toEqual(submissionKey);
    expect(actionCalls[1]?.[3]).toEqual(submissionKey);
    expect(actionCalls[1]?.[3]).not.toBe(actionCalls[0]?.[3]);
    expect(tasks.size).toBe(1);
    expect(recordReads).toEqual([]);

    const changed = await submit({ ...inquiry, message: "Jiný dotaz pod stejným ID." });
    expect(changed.status).toBe(503);
    const { message: changedMessage } = await changed.json();
    expect(changedMessage).toContain("nepodařilo potvrdit");
    expect(actionCalls).toHaveLength(3);
    expect(tasks.size).toBe(1);
    expect(tasks.get(inquiry.requestId)?.submission).toEqual(inquiry);
  });
  it.each([
    ["no task reference", { requestId: inquiry.requestId }],
    ["an empty task id", accepted("")],
    ["another request id", accepted("persisted-task", "b1234567-1234-4234-8234-123456789abc")],
    ["the old apply-command shape", { task: { ref: { resourceId: "persisted-task" } } }],
  ])("does not confirm an acknowledgement with %s", async (_label, result) => {
    actionResponses = [{ body: result, status: 200 }];
    const response = await submit();
    expect(response.status).toBe(503);
    const { message: responseMessage } = await response.json();
    expect(responseMessage).toContain("nepodařilo potvrdit");
  });
  it("uses fresh owner product identity instead of caller labels", async () => {
    // Prime the real cache, then change the served owner data: the route must read fresh.
    products = [{ id: "p1", name: "Stale product", slug: "stale-slug" }];
    const context = nextRequest(`${network.origin}/cs`, {
      headers: { "x-akros-market-locale": "cs" },
    });
    try {
      await context.run(() => readProducts({ pageSize: 1, productIds: ["p1"] }, "card"));
    } finally {
      await context.close();
    }
    products = [{ id: "p1", name: "Owner product", slug: "owner-slug" }];
    const response = await submit({
      ...inquiry,
      kind: "PRODUCT_QUESTION",
      productId: "p1",
      productName: "Forged",
    });
    expect(response.status).toBe(200);
    const ownerQuery = {
      view: {
        storefront: true,
        storefrontCatalog: {
          fields: "card",
          includeCategories: false,
          pageSize: 1,
          productIds: ["p1"],
          storefrontAppId: "akros-storefront",
        },
      },
    };
    // The shared read checks the catalogue revision first; the inquiry's own read is fresh and checks none.
    const revisionQuery = {
      view: {
        storefront: true,
        storefrontCatalog: {
          includeCategories: false,
          mode: "categories",
          storefrontAppId: "akros-storefront",
        },
      },
    };
    expect(catalogReads).toEqual([revisionQuery, ownerQuery, ownerQuery]);
    expect(actionCalls[0]?.[2]).toEqual({
      description:
        "Kontakt: Zákazník <customer@example.test>\nProdukt: Owner product\n\nProsím o ověření dostupnosti.",
      storefrontInquiry: {
        ...inquiry,
        kind: "PRODUCT_QUESTION",
        productId: "p1",
        productName: "Owner product",
        productSlug: "owner-slug",
      },
      title: "Dotaz na produkt: Dostupnost materiálu",
    });
  });
  it("refuses a task text beyond the owner's limit as invalid input instead of clipping it", async () => {
    products = [{ id: "p1", name: "P".repeat(200), slug: "owner-slug" }];
    const response = await submit({
      ...inquiry,
      email: `${"e".repeat(242)}@example.cz`,
      kind: "PRODUCT_QUESTION",
      message: "m".repeat(1500),
      name: "N".repeat(120),
      productId: "p1",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      message: "Zkontrolujte jméno, e-mail, předmět a zprávu (nejvýše 1 500 znaků).",
    });
    expect(actionCalls).toHaveLength(0);
  });
});

describe("inquiry messages follow the market language", () => {
  it.each([
    [undefined, "Zkontrolujte jméno, e-mail, předmět a zprávu (nejvýše 1 500 znaků)."],
    ["sk", "Skontrolujte meno, e-mail, predmet a správu (najviac 1 500 znakov)."],
    ["en", "Check your name, e-mail, subject and message (at most 1,500 characters)."],
  ])("refuses an invalid inquiry for locale %s", async (locale, message) => {
    const response = await submitIn(locale, { ...inquiry, email: "nope" });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message });
    expect(actionCalls).toHaveLength(0);
  });
  it.each([
    ["sk", "Dopyt nebol odoslaný"],
    ["en", "Your enquiry was not sent"],
  ])("words the unavailable form for locale %s", async (locale, text) => {
    actionResponses = [refused(403, "action_permission_denied")];
    const response = await submitIn(locale);
    expect(response.status).toBe(503);
    const { message: responseMessage } = await response.json();
    expect(responseMessage).toContain(text);
  });
  it.each([
    ["sk", "Prijatie dopytu sa nepodarilo potvrdiť."],
    ["en", "We could not confirm that your enquiry was received."],
  ])("words an unconfirmed outcome for locale %s", async (locale, text) => {
    actionResponses = [refused(503)];
    const response = await submitIn(locale);
    expect(response.status).toBe(503);
    const { message: responseMessage } = await response.json();
    expect(responseMessage).toContain(text);
  });
});
