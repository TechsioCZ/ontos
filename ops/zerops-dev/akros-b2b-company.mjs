// Explicit operator provisioning for ONE approved customer. Never called by the browser.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const uuid = (value) =>
  typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(value);
const reason = "Zprovoznění správy firemního účtu AKROS B2B";
const scope = { kind: "counterparty" };
const audience = "commerce-customer-context";
const auth = "/shell-super-app-api/auth";

export async function provisionCompany(input, apply = false) {
  const { origin, tenantId, legalEntityId, operator, staff, counterpartyId, ico } = input;
  check(
    new URL(origin).origin === origin && origin.startsWith("https://"),
    "Expected an HTTPS Shell origin",
  );
  check(
    [tenantId, legalEntityId, operator.principalId, staff.principalId, counterpartyId].every(
      uuid,
    ) &&
      operator.principalId !== staff.principalId &&
      /^\d{8}$/u.test(ico) &&
      typeof ico === "string" &&
      staff.email === "eshop@akros.demo" &&
      [operator, staff].every((a) => a.tenantSlug === "akros" && a.password),
    "Expected AKROS operator, shop staff, seller, counterparty and IČO",
  );
  const cookies = new Map();
  async function request(path, data, headers = {}) {
    check(path.startsWith("/") && new URL(path, origin).origin === origin, "Invalid Shell path");
    const result = await fetch(origin + path, {
      method: data === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify(data),
      headers: {
        origin,
        "content-type": "application/json",
        "x-correlation-id": randomUUID(),
        ...(cookies.size ? { cookie: [...cookies.values()].join("; ") } : {}),
        ...headers,
      },
    });
    for (const cookie of result.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      cookies.set(pair.split("=")[0], pair);
    }
    if (!result.ok)
      throw Object.assign(new Error(`${path} HTTP ${result.status}`), { status: result.status });
    return result.status === 204 || path === `${auth}/sign-out` ? undefined : result.json();
  }
  async function withSession({ email, password, principalId }, work) {
    await request(`${auth}/sign-in`, { email, password });
    try {
      const { identity, state } = await request(`${auth}/session`);
      check(
        state === "authenticated" &&
          identity.tenantId === tenantId &&
          identity.legalEntityId === legalEntityId &&
          identity.principalId === principalId,
        "Wrong AKROS session or selected company",
      );
      const { compositionRevision } = await request("/shell-super-app-api/shell/composition");
      return await work(async (owner, route, data, secret) => {
        const assertion = await request(
          secret ? `${auth}/api-key/gateway-context` : `${auth}/gateway-context`,
          { audience: owner, compositionRevision, legalEntityId },
          secret ? { "x-api-key": secret } : {},
        );
        check(assertion.compositionRevision === compositionRevision, "Composition changed");
        return request(assertion.apiBaseUrl + route, data, {
          authorization: `Bearer ${assertion.token}`,
          "x-ontos-composition-revision": compositionRevision,
          "idempotency-key": randomUUID(),
        });
      });
    } finally {
      await request(`${auth}/sign-out`, {});
      cookies.clear();
    }
  }
  const counterpartyRef = await withSession(staff, async (call) => {
    const { items } = await call("party-registry", "/reads/customer-list", { companyId: ico, limit: 500 });
    const matches = items.filter((r) => r.companyId === ico && r.status === "ACTIVE");
    const ref = matches[0]?.counterpartyRef;
    check(
      matches.length === 1 && ref?.tenantId === tenantId && ref.resourceId === counterpartyId,
      "Expected one active customer with this IČO and counterparty in the selected seller",
    );
    return ref;
  });
  const admin = { principalId: operator.principalId, tenantId };
  const shop = { principalId: staff.principalId, tenantId };
  const permissions = ["counterparty.access.read", "counterparty.access.manage"];
  return withSession(operator, async (call) => {
    if (!apply) return { apply, counterpartyId, permissions };
    const action = async (slug, payload, secret) => {
      const { outcome } = await call(
        audience,
        `/${audience}/actions/${slug}`,
        { counterpartyRef, reason, ...payload },
        secret,
      );
      check(["APPLIED", "ALREADY_ACTIVE"].includes(outcome), `${slug} refused`);
      return outcome;
    };
    const list = () =>
      call(audience, "/reads/counterparty-commerce-access-list", { counterpartyRef, scope });
    const grant = (recipient, permission) =>
      action("grant-counterparty-commerce-access", { permission, recipient, scope });
    const active = (rows, recipient, permission) =>
      rows.some(
        (g) =>
          g.state === "ACTIVE" &&
          g.recipient.principalId === recipient.principalId &&
          g.permission === permission &&
          g.scope.kind === "counterparty" &&
          g.counterpartyRef.resourceId === counterpartyId,
      );
    // A second administrator makes bootstrap conflict, even if the first is still active. Read first.
    let current = await list().catch((error) => {
      if (error.status !== 403) throw error;
      return null;
    });
    let bootstrap = "UNCHANGED";
    if (!current) {
      const profile = await call(
        audience,
        `/${audience}/actions/create-counterparty-purchasing-profile`,
        {
          subject: { kind: "COUNTERPARTY", counterpartyRef },
          trigger: "AUTHORIZED_ONBOARDING",
          effectiveAt: new Date().toISOString(),
        },
      );
      check(profile.state === "ACTIVE", "Customer purchasing profile is not active");
      // Only the bootstrap receives the operator's own short-lived, audience-bound API-key assertion.
      const key = await request(
        `${auth}/identity/api-keys/self`,
        { name: "akros-b2b-company" },
        { "idempotency-key": randomUUID() },
      );

      try {
        check(key.secret && key.authBindingId, "Incomplete key issuance");
        bootstrap = await action(
          "bootstrap-counterparty-access-administrator",
          { recipient: admin },
          key.secret,
        );
      } finally {
        await request(
          `${auth}/identity/api-keys/self/status`,
          {
            authBindingId: key.authBindingId,
            expectedStatus: "active",
            newStatus: "revoked",
            reason,
          },
          { "idempotency-key": randomUUID() },
        );
      }
      await grant(admin, permissions[0]);
      current = await list();
    }
    check(
      permissions.every((p) => active(current.grants, admin, p)),
      "Operator is not the company access administrator",
    );
    const missing = permissions.filter((p) => !active(current.grants, shop, p));
    check(
      !current.grants.some(
        (g) =>
          g.recipient.principalId === shop.principalId &&
          missing.includes(g.permission) &&
          g.state === "REVOKED",
      ),
      "Review revoked shop access before provisioning",
    );
    for (const permission of missing) await grant(shop, permission);
    const verified = await list();
    check(
      permissions.every((p) => active(verified.grants, shop, p)),
      "Shop access not confirmed",
    );
    return { apply, counterpartyId, bootstrap, added: missing };
  });
}

if (import.meta.main) {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    throw new Error("Expected operator JSON on stdin");
  }
  console.log(await provisionCompany(input, process.argv[2] === "--apply"));
}
