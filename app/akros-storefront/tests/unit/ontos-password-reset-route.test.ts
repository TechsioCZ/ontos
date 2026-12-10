// @vitest-environment node
import { match, strictEqual } from "node:assert";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/ontos/account/route";
import { GET as resetCallback } from "@/app/commerce-customer-context-api/api/portal-auth/reset-password/[token]/route";
import { passwordResetToken } from "@/ontos/account";
import { serveHttp } from "../support/http";
import {
  TEST_ACCESS_TOKEN,
  ownerDouble,
  relayedCalls,
  stubStorefrontClient,
} from "../support/owner-relay";
import { nextRequest } from "../support/next-request";

const legalEntityId = "71000000-0000-4000-8000-000000000024";
let network: Awaited<ReturnType<typeof serveHttp>>;
interface OwnerReply {
  body: { outcome?: string };
  status: number;
}
interface RecoveryRequest {
  email: string;
  extra?: string;
  operation: "request-password-reset";
}
interface ResetRequest {
  newPassword: string;
  operation: "reset-password";
  passwordConfirmation: string;
}
let ownerReply: OwnerReply;

const origin = "http://localhost:3070";
const password = randomBytes(24).toString("hex");
const cookieName = "akros-password-reset";

const submit = async (body: RecoveryRequest | ResetRequest, cookie?: string) => {
  const headers = new Headers({
    "content-type": "application/json",
    origin,
  });
  if (cookie !== undefined) {
    headers.set("cookie", cookie);
  }
  const context = nextRequest(`${origin}/api/ontos/account`, {
    body: JSON.stringify(body),
    headers,
    method: "POST",
  });
  try {
    return await context.run(() => POST(context.request));
  } finally {
    await context.close();
  }
};

const followResetLink = async (token: string) => {
  const context = nextRequest(
    `${origin}/commerce-customer-context-api/api/portal-auth/reset-password/${token}`,
  );
  try {
    return await context.run(() =>
      resetCallback(context.request, {
        params: Promise.resolve({ token }),
      }),
    );
  } finally {
    await context.close();
  }
};

const ownerRequests = async () =>
  await relayedCalls(network.requests, (owner) => owner.path.startsWith("/api/portal-auth/"));
const ownerPath = async () => {
  const [first] = await ownerRequests();
  return first?.path;
};
const ownerBody = async () => {
  const [first] = await ownerRequests();
  return first?.query;
};

beforeEach(async () => {
  ownerReply = { body: {}, status: 500 };
  network = await serveHttp(
    ownerDouble((owner) =>
      owner.path.startsWith("/api/portal-auth/")
        ? Response.json(ownerReply.body, { status: ownerReply.status })
        : new Response("Unexpected route", { status: 404 }),
    ),
  );
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
});

afterEach(async () => {
  try {
    await network.idle();
    for (const owner of await relayedCalls(network.requests)) {
      strictEqual(owner.owner, "commerce-customer-context");
      match(owner.path, /^\/api\/portal-auth\//u);
      strictEqual(owner.authorization, `Bearer ${TEST_ACCESS_TOKEN}`);
      strictEqual(owner.origin, origin);
    }
  } finally {
    try {
      await network.close();
    } finally {
      vi.unstubAllEnvs();
    }
  }
});

describe("password recovery transport", () => {
  it("starts recovery for a normalized e-mail without relaying any browser cookie", async () => {
    ownerReply = { body: { outcome: "ACCOUNT_RECOVERY_STARTED" }, status: 200 };
    const response = await submit(
      { email: " Real@Example.TEST ", operation: "request-password-reset" },
      "commerce-portal.session_token=customer",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "ACCOUNT_RECOVERY_STARTED" });
    expect(await ownerPath()).toBe("/api/portal-auth/request-password-reset");
    expect(await ownerBody()).toEqual({ email: "real@example.test" });
    const [sent] = await ownerRequests();
    expect(sent?.cookie).toBeNull();
  });

  it.each<RecoveryRequest>([
    { email: "not-an-address", operation: "request-password-reset" },
    { email: "real@example.test", extra: "field", operation: "request-password-reset" },
  ])(
    "rejects a malformed recovery request before the owner: %o",
    async (input: RecoveryRequest) => {
      const response = await submit(input);
      expect(response.status).toBe(400);
      await network.idle();
      expect(await ownerRequests()).toHaveLength(0);
      expect(network.requests).toHaveLength(0);
    },
  );

  it("reports a rate-limited recovery request without starting another one", async () => {
    ownerReply = { body: {}, status: 429 };
    const response = await submit({
      email: "real@example.test",
      operation: "request-password-reset",
    });
    expect(response.status).toBe(429);
    await network.idle();
    expect(await ownerRequests()).toHaveLength(1);
  });

  it("sends the new password with the token from the HttpOnly cookie and clears that cookie", async () => {
    ownerReply = { body: { outcome: "ACCOUNT_RECOVERY_COMPLETED_SAME_SUBJECT" }, status: 200 };
    const response = await submit(
      {
        newPassword: password,
        operation: "reset-password",
        passwordConfirmation: password,
      },
      `${cookieName}=reset-token-value; other=1`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "PASSWORD_RESET_COMPLETED" });
    expect(response.headers.get("set-cookie")).toContain(`${cookieName}=;`);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await ownerPath()).toBe("/api/portal-auth/reset-password");
    expect(await ownerBody()).toEqual({ newPassword: password, token: "reset-token-value" });
  });

  it("refuses a reset without the cookie before contacting the owner", async () => {
    const response = await submit({
      newPassword: password,
      operation: "reset-password",
      passwordConfirmation: password,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      message: "Odkaz pro nastavení hesla vypršel nebo už byl použit. Požádejte prosím o nový.",
    });
    await network.idle();
    expect(await ownerRequests()).toHaveLength(0);
    expect(network.requests).toHaveLength(0);
  });

  it.each<ResetRequest>([
    {
      newPassword: password,
      operation: "reset-password",
      passwordConfirmation: `${password}-different`,
    },
    {
      newPassword: password.slice(0, 5),
      operation: "reset-password",
      passwordConfirmation: password.slice(0, 5),
    },
  ])("refuses mismatched or short passwords before the owner: %#", async (body: ResetRequest) => {
    const response = await submit(body, `${cookieName}=reset-token-value`);
    expect(response.status).toBe(400);
    await network.idle();
    expect(await ownerRequests()).toHaveLength(0);
    expect(network.requests).toHaveLength(0);
  });

  it("never replays a reset whose token the owner rejects and clears the cookie", async () => {
    ownerReply = { body: {}, status: 400 };
    const response = await submit(
      { newPassword: password, operation: "reset-password", passwordConfirmation: password },
      `${cookieName}=used-token`,
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    await network.idle();
    expect(await ownerRequests()).toHaveLength(1);
  });

  it("answers an unavailable owner for a reset with a retryable status and no replay", async () => {
    ownerReply = { body: {}, status: 503 };
    const response = await submit(
      { newPassword: password, operation: "reset-password", passwordConfirmation: password },
      `${cookieName}=reset-token-value`,
    );
    expect(response.status).toBe(503);
    await network.idle();
    expect(await ownerRequests()).toHaveLength(1);
  });
});

describe("password reset mail callback", () => {
  it("moves an accepted token into the HttpOnly cookie and lands on the fixed reset page", async () => {
    ownerReply = { body: { outcome: "PASSWORD_RESET_PENDING" }, status: 200 };
    const response = await followResetLink("reset-token-value");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${origin}/cs/obnova-hesla`);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${cookieName}=reset-token-value`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(await ownerPath()).toBe("/api/portal-auth/reset-password/reset-token-value");
    expect(response.headers.get("location")).not.toContain("reset-token-value");
  });

  it("does not store a token the owner did not accept", async () => {
    ownerReply = { body: {}, status: 400 };
    const response = await followResetLink("expired-token");
    expect(response.status).toBe(303);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("does not call the owner for a token that cannot be a cookie value", async () => {
    const response = await followResetLink("bad;token");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    await network.idle();
    expect(await ownerRequests()).toHaveLength(0);
    expect(network.requests).toHaveLength(0);
  });
});

describe("password reset cookie", () => {
  it("accepts one copy of the credential and refuses competing copies", () => {
    expect(passwordResetToken(`a=1; ${cookieName}=one-token`)).toBe("one-token");
    expect(passwordResetToken(`${cookieName}=one; ${cookieName}=two`)).toBeNull();
    expect(passwordResetToken(null)).toBeNull();
  });
});
