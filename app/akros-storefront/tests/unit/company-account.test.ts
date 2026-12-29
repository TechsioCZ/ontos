import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import type { Schema } from "effect";
import { POST as apply } from "@/app/api/ontos/account/company-request/route";
import { readCompanies } from "@/ontos/company-account";
import { browserAt } from "../support/http";
import { nextRequest } from "../support/next-request";
import { TOKEN_PATH, tokenAnswer } from "../support/owner-relay";

const host = "wholesale.test";
const origin = `https://${host}`;
const cookie = "commerce-portal.session_token=test";
const previousUrl = window.location.href;
const previousInterceptor = window.happyDOM.settings.fetch.interceptor;

beforeEach(() => {
  browserAt(origin);
  rstest.stubEnv("AKROS_B2B_HOSTS", host);
  rstest.stubEnv("ONTOS_SHELL_URL", origin);
  rstest.stubEnv("AKROS_B2B_CLIENT_ID", "business");
  rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "test-only");
});
afterEach(() => {
  window.happyDOM.settings.fetch.interceptor = previousInterceptor;
  browserAt(previousUrl);
  rstest.unstubAllEnvs();
});

const companyOwner = (answer: (url: string, session: string | null) => Schema.JsonObject) => {
  window.happyDOM.settings.fetch.interceptor = {
    async beforeAsyncRequest({ request, window }) {
      if (new URL(request.url).pathname === TOKEN_PATH) {
        return window.Response.json(await tokenAnswer().json());
      }
      return window.Response.json(
        answer(request.url, request.headers.get("ontos-customer-session")),
      );
    },
  };
};

// A browser strips Host and Cookie from RequestInit; these are the headers Next receives.
const companies = async (path = "/cs/muj-ucet") => {
  const context = nextRequest(`${origin}${path}`);
  context.request.headers.set("host", host);
  context.request.headers.set("cookie", cookie);
  try {
    return await context.run(readCompanies);
  } finally {
    await context.close();
  }
};

it("keeps two employers separate and drops revoked or absent memberships on the next read", async () => {
  const first = {
    counterpartyId: crypto.randomUUID(),
    permissions: ["counterparty.profile.read"],
    profileId: crypto.randomUUID(),
    state: "ACTIVE",
  };
  const second = {
    ...first,
    counterpartyId: crypto.randomUUID(),
    permissions: ["counterparty.profile.read", "counterparty.access.read"],
    profileId: crypto.randomUUID(),
  };
  const colleague = {
    grantId: crypto.randomUUID(),
    permission: "counterparty.profile.read",
    principalId: crypto.randomUUID(),
    scope: "STOREFRONT",
    state: "ACTIVE",
  };
  let subjects = { counterparties: [first, second] };
  let mixed = false;
  const read = () => companies(`/cs/muj-ucet?counterpartyId=${first.counterpartyId}`);
  companyOwner((url, session): Schema.JsonObject => {
    if (session !== cookie) {
      throw new Error("Expected the shopper's session");
    }
    if (url.endsWith("/me")) {
      return mixed ? { ...subjects, retailProfiles: [] } : subjects;
    }
    if (url.endsWith(`/counterparties/${second.counterpartyId}/access-grants`)) {
      return { grants: [colleague] };
    }
    throw new Error("Unexpected company read");
  });
  expect(await read()).toEqual([
    { counterpartyId: first.counterpartyId, users: null },
    { counterpartyId: second.counterpartyId, users: [colleague.principalId] },
  ]);
  colleague.state = "REVOKED";
  subjects = {
    counterparties: [{ ...first, permissions: ["counterparty.access.read"] }, second],
  };
  expect(await read()).toEqual([{ counterpartyId: second.counterpartyId, users: [] }]);
  subjects = { counterparties: [{ ...second, state: "ARCHIVED" }] };
  expect(await read()).toEqual([]);
  subjects = { counterparties: [] };
  expect(await read()).toEqual([]);
  subjects = { counterparties: [first] };
  mixed = true;
  expect(await read()).toBeNull();
});

const application = {
  company: "Test s.r.o.",
  email: "test@example.test",
  ico: "01234567",
  name: "Test",
  requestId: crypto.randomUUID(),
};
const submit = async () => {
  const context = nextRequest(`${origin}/api/ontos/account/company-request`, {
    body: JSON.stringify(application),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  context.request.headers.set("host", host);
  context.request.headers.set("origin", origin);
  try {
    return await context.run(() => apply(context.request));
  } finally {
    await context.close();
  }
};

it("confirms only a valid staff task receipt, never customer approval", async () => {
  let taskId = "x".repeat(301);
  companyOwner((url, session): Schema.JsonObject => {
    if (url.endsWith("/inquiries") && session === null) {
      return { requestId: application.requestId, taskId };
    }
    if (url.endsWith("/me") && session === cookie) {
      return { counterparties: [] };
    }
    throw new Error("Expected guest intake or the shopper's own memberships");
  });
  await expect(submit()).resolves.toHaveProperty("status", 503);
  taskId = "task";
  const intake = await submit();
  expect(await intake.json()).toEqual({ submitted: true });
  expect(intake.headers.has("set-cookie")).toBe(false);
  expect(await companies()).toEqual([]);
});
