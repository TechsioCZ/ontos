import { operationalError } from '../rejection-test-helper.mjs';
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { provisionCompany } from "./akros-b2b-company.mjs";

const account = (email) => ({
  tenantSlug: "akros",
  email,
  principalId: randomUUID(),
  password: randomUUID(),
});
const input = {
  origin: "https://shell.example",
  tenantId: randomUUID(),
  legalEntityId: randomUUID(),
  counterpartyId: randomUUID(),
  ico: "45274649",
  operator: account("operator@example.test"),
  staff: account("eshop@akros.demo"),
};
const counterpartyRef = { tenantId: input.tenantId, resourceId: input.counterpartyId };
const customer = { status: "ACTIVE", companyId: input.ico, counterpartyRef };
const manage = "counterparty.access.manage";
const read = "counterparty.access.read";
function fixture(t, { conflict = false, customers = [customer] } = {}) {
  const grants = [];
  const issued = new Set();
  let sessions = 0,
    assertions = 0,
    principalId;
  const secret = randomUUID();
  t.mock.method(globalThis, "fetch", async (url, { body, headers }) => {
    const path = new URL(url).pathname;
    const data = body && JSON.parse(body);
    const response = (value = {}) => Response.json(value);
    if (path.endsWith("/sign-in")) {
      sessions++;
      principalId =
        data.email === input.staff.email ? input.staff.principalId : input.operator.principalId;
      return response();
    }
    if (path.endsWith("/session"))
      return response({
        state: "authenticated",
        identity: { tenantId: input.tenantId, legalEntityId: input.legalEntityId, principalId },
      });
    if (path.endsWith("/composition")) return response({ compositionRevision: "current" });
    if (path.endsWith("/sign-out")) {
      sessions--;
      return response();
    }
    if (path.endsWith("/gateway-context")) {
      const trusted = path.endsWith("/api-key/gateway-context");
      if (trusted) {
        assertions++;
        assert.equal(headers["x-api-key"], secret);
        assert.equal(data.audience, "commerce-customer-context");
        assert.equal(issued.size, 1);
      }
      return response({
        apiBaseUrl: "/owner",
        compositionRevision: data.compositionRevision,
        token: trusted ? "bootstrap" : "session",
      });
    }
    if (path.endsWith("/customer-list")) return response({ items: customers });
    assert.equal(principalId, input.operator.principalId);
    if (path.endsWith("/self")) {
      const authBindingId = randomUUID();
      issued.add(authBindingId);
      return response({ authBindingId, secret });
    }
    if (path.endsWith("/self/status")) {
      assert.equal(data.newStatus, "revoked");
      assert.ok(issued.delete(data.authBindingId));
      return response();
    }
    if (path.endsWith("/counterparty-commerce-access-list")) {
      return grants.some((g) => g.permission === read && g.recipient.principalId === principalId)
        ? response({ grants })
        : new Response(null, { status: 403 });
    }
    if (path.endsWith("/create-counterparty-purchasing-profile"))
      return response({ state: "ACTIVE" });
    const bootstrap = path.endsWith("/bootstrap-counterparty-access-administrator");
    assert.equal(headers.authorization, bootstrap ? "Bearer bootstrap" : "Bearer session");
    if (bootstrap && conflict) return response({ outcome: "CONFLICT" });
    if (!bootstrap) assert.equal(issued.size, 0);
    assert.deepEqual(data.counterpartyRef, counterpartyRef);
    grants.push({
      ...data,
      state: "ACTIVE",
      permission: bootstrap ? manage : data.permission,
      scope: { kind: "counterparty" },
    });
    return response({ outcome: "APPLIED" });
  });
  t.after(() => {
    assert.equal(issued.size, 0);
    assert.equal(sessions, 0);
  });
  return { grants, assertions: () => assertions };
}

test("bootstrap uses a temporary assertion once; read precedes delegation and a second run writes nothing", async (t) => {
  const f = fixture(t);
  await provisionCompany(input);
  assert.equal(f.assertions(), 0);
  await provisionCompany(input, true);
  await provisionCompany(input, true);
  assert.equal(f.assertions(), 1);
  assert.deepEqual(
    f.grants.map((g) => [g.recipient.principalId, g.permission]),
    [
      [input.operator.principalId, manage],
      [input.operator.principalId, read],
      [input.staff.principalId, read],
      [input.staff.principalId, manage],
    ],
  );
  f.grants.at(-1).state = "REVOKED";
  await assert.rejects(provisionCompany(input, true), operationalError);
  assert.equal(f.grants.length, 4);
});
test("an unrelated administrator blocks provisioning and the operator key is still revoked", async (t) => {
  const f = fixture(t, { conflict: true });
  await assert.rejects(
    provisionCompany(input, true), operationalError);
  assert.equal(f.grants.length, 0);
});
test("an ambiguous IČO cannot silently select the first organization", async (t) => {
  const f = fixture(t, {
    customers: [
      customer,
      { ...customer, counterpartyRef: { ...counterpartyRef, resourceId: randomUUID() } },
    ],
  });
  await assert.rejects(provisionCompany(input, true), operationalError);
  assert.equal(f.assertions(), 0);
});
