import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileFulfilment, reconcileEshop } from "./fulfilment.mjs";

const origin = "https://ontos.web-revolution.cz";
const company = { kind: "company", legalEntityId: "company-id" };
const tenant = { kind: "tenant" };
const routing = "core.shell.tenant-module-target.resolve";
const merchandise = [
  "api-media.read",
  "api-records.read",
  "navigation-orders.read",
  "navigation-records.read",
  "order.read",
  "order-status.change",
  "page-merchandise-home.read",
  "page-orders.read",
  "page-product-detail.read",
  "page-products.read",
  "product.read",
  "stock-movement.record",
].map((key) => `demo.merchandise.${key}`);
const cell = (capabilityKey) => ({ capabilityKey, mode: "run", selector: { _tag: "all" } });

function fixture(t) {
  const owner = {
    email: "owner@example.test",
    principalId: "owner",
    password: "private-password",
    grants: { owner: true },
  };
  const target = {
    email: "expedice@akros.demo",
    principalId: "worker",
    grants: { owner: false, roles: [] },
  };
  const accounts = {
    schemaVersion: 2,
    tenants: [
      {
        slug: "akros",
        tenantId: "tenant-id",
        legalEntity: { legalEntityId: company.legalEntityId },
        accounts: [target, owner],
      },
    ],
  };
  const person = {
    principalId: target.principalId,
    suspended: false,
    delegations: [],
    ownership: { administersScopes: [] },
    assignments: [],
    memberships: [company, tenant].map((scope) => ({
      scope,
      kind: "member",
      status: "active",
      validUntil: null,
    })),
  };
  const entries = [
    ...merchandise,
    routing,
    "demo.merchandise.catalog.manage",
    "commerce.market-catalog.navigation-eshops.read",
    "core.shell.resources.search",
  ].map((capabilityKey) => ({
    capabilityKey,
    moduleKey: capabilityKey.split(".").slice(0, 2).join("."),
    modes: ["run", "propose", "approve"],
    selectors: [],
    kind: capabilityKey.endsWith(".read") || capabilityKey === routing ? "read" : "action",
    risk: "sensitive",
  }));
  const roles = [],
    writes = [],
    logs = [],
    routes = [];
  const identity = { tenantId: "tenant-id", principalId: "owner" };
  const data = { logs, routes, writes, roles, entries, identity, person, target, accounts };
  const revision = () =>
    `people-${roles.filter((r) => r.cells.length).length}-${person.assignments.length}-${data.absent ? 0 : 1}`;
  const ok = (value) => Response.json(value);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).origin, origin);
    assert.equal(init.redirect, "manual");
    assert.equal(init.method, url.endsWith("/auth/legal-entities") ? "GET" : "POST");
    const route = new URL(url).pathname.replace(/^\/shell-super-app-api\/(shell\/access\/)?/u, "");
    const body = JSON.parse(init.body ?? "{}");
    routes.push(route);
    if (route === "auth/sign-in") {
      assert.deepEqual(body, { email: owner.email, password: owner.password });
      return Response.json(
        { identity },
        { headers: { "set-cookie": "__Secure-session=private-cookie; Secure" } },
      );
    }
    assert.equal(init.headers.cookie, "__Secure-session=private-cookie");
    if (
      [
        "auth/identity/people/company-membership",
        "people/admit-member",
        "roles/create",
        "roles/save",
        "people/assign",
      ].includes(route)
    ) {
      assert.ok(init.headers["idempotency-key"]);
      writes.push(route);
    }
    if (data.fail === route)
      return new Response("private-password private-cookie", { status: 409 });
    const role = roles.find((r) => r.id === body.roleId);
    switch (route) {
      case "auth/legal-entities":
        return ok({ selectedLegalEntityId: data.switch ? null : company.legalEntityId });
      case "auth/legal-entity/switch":
        assert.equal(body.legalEntityId, company.legalEntityId);
        return ok({ selectedLegalEntityId: company.legalEntityId });
      case "auth/identity/people/list":
        return ok({
          tenantId: "tenant-id",
          scope: { _tag: "company", legalEntityId: company.legalEntityId },
          nextOffset: null,
          items:
            data.noDirectory || data.delay-- > 0
              ? []
              : [
                  {
                    principalRef: { principalId: "worker", tenantId: "tenant-id" },
                    kind: "human",
                    principalStatus: "active",
                    selectedCompanyMembership: {
                      status: "active",
                      legalEntityId: company.legalEntityId,
                    },
                  },
                ],
        });
      case "auth/identity/people/company-membership":
        assert.deepEqual(body.principalRef, { principalId: "worker", tenantId: "tenant-id" });
        assert.equal(body.expectedRevision, 0);
        assert.equal(body.status, "active");
        assert.equal(body.affiliation, "employee");
        data.noDirectory = false;
        data.delay = 1;
        return ok({ projection: "pending" });
      case "people/options":
        return ok({
          revision: revision(),
          writeAvailability: { canAdmitMember: true },
          admissionCandidates: [{ scope: company, principalId: "worker" }],
        });
      case "people/admit-member":
        assert.equal(data.noDirectory, false);
        assert.deepEqual(body, {
          scope: company,
          principalId: "worker",
          expectedRevision: revision(),
        });
        data.absent = false;
        return ok({ revision: revision() });
      case "auth/sign-out":
        return ok({});
      case "roles/templates":
        return ok({
          entries,
          templates: [{ source: "blank", templateKey: "blank" }],
          createAvailable: true,
          saveAvailable: true,
          catalogSnapshotId: "catalog",
        });
      case "roles/list":
        return ok({ items: roles, nextCursor: null });
      case "people/list":
        return ok({
          items: body.cursor && !data.absent ? [person] : [],
          nextCursor: body.cursor ? null : "next",
          revision: revision(),
        });
      case "roles/create": {
        assert.equal(body.templateKey, "blank");
        assert.deepEqual(body.cells, []);
        assert.equal(body.catalogSnapshotId, "catalog");
        const created = {
          ...body,
          scope: body.scope.kind,
          legalEntityId: body.scope.legalEntityId,
          id: `role-${roles.length}`,
          revisionId: "empty",
          holderCount: 0,
        };
        roles.push(created);
        return ok(created);
      }
      case "roles/preview":
        return ok({
          affectedHolders: [],
          added: body.cells,
          removed: [],
          cells: body.cells,
          changes: true,
          previewToken: "preview",
          dangerous: [
            { ...body.cells[0], slot: "slot", effect: "run:read:sensitive", risk: "sensitive" },
          ],
          ...data.preview,
        });
      case "roles/save":
        assert.equal(body.expectedRoleRevisionId, role.revisionId);
        assert.equal(body.previewToken, "preview");
        assert.deepEqual(body.confirmedEffects, [{ slot: "slot", effect: "run:read:sensitive" }]);
        Object.assign(role, { cells: body.cells, revisionId: "saved" });
        return ok({ role });
      case "people/assign":
        assert.equal(body.expectedRevision, revision());
        assert.equal(body.expectedRoleRevisionId, role.revisionId);
        assert.equal(body.principalId, person.principalId);
        assert.deepEqual(body.scope, role.scope === "company" ? company : tenant);
        if (!data.drop) person.assignments.push({ ...body, status: "active", validUntil: null });
        return ok({ revision: revision() });
      default:
        assert.fail(route);
    }
  });
  data.input = { accounts, origin, apply: true, log: (line) => logs.push(line) };
  data.run = (options) => reconcileFulfilment({ ...data.input, ...options });
  return data;
}

test("dry run, apply exact company and routing grants, then no writes on repeat", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.run({ apply: false }), {
    apply: false,
    membership: false,
    admit: false,
    create: 2,
    save: 2,
    assign: 2,
  });
  assert.deepEqual(f.writes, []);
  await f.run();
  assert.deepEqual(f.roles[0].cells.map((c) => c.capabilityKey).sort(), merchandise.toSorted());
  assert.deepEqual(f.roles[1].cells, [cell(routing)]);
  for (const role of f.roles)
    for (const c of role.cells) assert.deepEqual(c, cell(c.capabilityKey));
  assert.deepEqual(
    f.person.assignments.map((a) => a.scope),
    [company, tenant],
  );
  assert.deepEqual(await f.run(), {
    apply: true,
    membership: false,
    admit: false,
    create: 0,
    save: 0,
    assign: 0,
  });
  assert.deepEqual(f.writes, [
    "roles/create",
    "roles/save",
    "roles/create",
    "roles/save",
    "people/assign",
    "people/assign",
  ]);
  assert.doesNotMatch(f.logs.join(), /private/);
});

test("wrong origin, privileged account, or non-boolean apply never signs in", async (t) => {
  const f = fixture(t);
  for (const bad of ["https://ontos-stage.web-revolution.cz", origin + ".invalid", origin + "/"])
    await assert.rejects(f.run({ origin: bad }), /origin/);
  await assert.rejects(f.run({ apply: "false" }), /boolean/);
  f.target.grants.roles.push("full_access");
  await assert.rejects(f.run(), /unprivileged/);
  assert.deepEqual(f.routes, []);
});

test("wrong session, unsafe catalog or existing grants fail before mutation", async (t) => {
  const f = fixture(t);
  f.identity.tenantId = "other";
  await assert.rejects(f.run(), /session mismatch/);
  assert.equal(f.routes.at(-1), "auth/sign-out");
  f.identity.tenantId = "tenant-id";
  f.entries[0].risk = "critical";
  await assert.rejects(f.run(), /unsafe/);
  f.entries[0].risk = "routine";
  f.person.assignments.push({
    status: "active",
    scope: tenant,
    roleId: "full",
    principalId: "worker",
    validUntil: null,
  });
  await assert.rejects(f.run(), /unexpected active assignment/);
  assert.deepEqual(f.writes, []);
});

test("interrupted blank role resumes; refusal never includes the HTTP response", async (t) => {
  const f = fixture(t);
  f.fail = "roles/save";
  await assert.rejects(
    f.run(),
    (e) => e.message.endsWith("HTTP 409") && !e.message.includes("private"),
  );
  assert.equal(f.routes.at(-1), "auth/sign-out");
  f.fail = null;
  f.preview = { affectedHolders: [{}] };
  await assert.rejects(f.run(), /preview/);
  f.preview = {};
  await f.run();
  assert.equal(f.roles.length, 2);
  assert.equal(f.person.assignments.length, 2);
});

test("reuses exact routing role, rejects unconfirmed assignment and retries without new roles", async (t) => {
  const f = fixture(t);
  f.roles.push({
    id: "routing",
    name: "Existing",
    scope: "tenant",
    revisionId: "r",
    cells: [cell(routing)],
  });
  f.drop = true;
  await assert.rejects(f.run(), /not confirmed/);
  f.drop = false;
  await f.run();
  assert.equal(f.roles.length, 2);
  assert.equal(f.person.assignments[1].roleId, "routing");
});

test("first run selects company, waits for directory projection, admits, then uses post-save revision", async (t) => {
  const f = fixture(t);
  f.absent = true;
  f.noDirectory = true;
  f.switch = true;
  assert.deepEqual(await f.run({ apply: false }), {
    apply: false,
    membership: true,
    admit: true,
    create: 2,
    save: 2,
    assign: 2,
  });
  assert.deepEqual(f.writes, []);
  await f.run();
  assert.deepEqual(f.writes, [
    "auth/identity/people/company-membership",
    "people/admit-member",
    "roles/create",
    "roles/save",
    "roles/create",
    "roles/save",
    "people/assign",
    "people/assign",
  ]);
  assert.equal((await f.run()).assign, 0);
  assert.equal(f.writes.length, 8);
});
test("e-shop is separate, takes only pinned keys and refuses full access", async (t) => {
  const f = fixture(t);
  f.target.email = "eshop@akros.demo";
  const companyKeys = ["commerce.market-catalog.market-administration.read"];
  const registry = "commerce.storefront-registry.storefront-applications.read";
  for (const capabilityKey of [...companyKeys, registry])
    f.entries.push({
      ...f.entries[0],
      capabilityKey,
      moduleKey: capabilityKey.split(".").slice(0, 2).join("."),
    });
  f.target.grants.roles = ["full_access"];
  await assert.rejects(reconcileEshop({ ...f.input, companyKeys }), /unprivileged/);
  f.target.grants.roles = [];
  await reconcileEshop({ ...f.input, companyKeys });
  assert.deepEqual(
    f.roles.map((r) => r.cells),
    [companyKeys.map(cell), [cell(routing)], [cell(registry)]],
  );
});
