import { createHash, randomUUID } from "node:crypto";

const DEV = "https://ontos.web-revolution.cz";
const EMAIL = "expedice@akros.demo";
const ESHOP = "eshop@akros.demo";
const registryKey = "commerce.storefront-registry.storefront-applications.read";
const marketRead = "commerce.market-catalog.market-administration.read";
const shopModules = new Set([
  "demo.merchandise",
  "demo.tagging",
  "commerce.catalog",
  "commerce.pricing",
  "commerce.inventory",
  "commerce.market-catalog",
  "commerce.storefront-registry",
  "commerce.customer-context",
  "party.registry",
  "work.tasks",
  "demo.workforce",
]);

// The AKROS restriction of permissions.mts's Expedice persona: akros-staff-scope.mts
// REVIEWED_ROLE_CONTENTS.fulfilment + routing. Never expand a module or copy a full-access template.
const companyKeys = [
  "demo.merchandise.page-merchandise-home.read",
  "demo.merchandise.navigation-orders.read",
  "demo.merchandise.page-orders.read",
  "demo.merchandise.order.read",
  "demo.merchandise.navigation-records.read",
  "demo.merchandise.page-products.read",
  "demo.merchandise.page-product-detail.read",
  "demo.merchandise.product.read",
  "demo.merchandise.api-records.read",
  "demo.merchandise.api-media.read",
  "demo.merchandise.order-status.change",
  "demo.merchandise.stock-movement.record",
];
const routingKey = "core.shell.tenant-module-target.resolve";

function check(ok, message) {
  if (!ok) throw new Error(`DEV AKROS fulfilment: ${message}`);
}

function one(rows, message) {
  check(rows.length === 1, message);
  return rows[0];
}

const text = (value) => typeof value === "string" && value.trim().length > 0;
const sameScope = (a, b) => a.kind === b.kind && a.legalEntityId === b.legalEntityId;
const exactCells = (cells, keys) =>
  cells.length === keys.length &&
  keys.every((key) =>
    cells.some(
      (cell) =>
        cell.capabilityKey === key &&
        cell.mode === "run" &&
        cell.selector._tag === "all" &&
        cell.amountCeiling === undefined,
    ),
  );

function shell(tenantId) {
  const cookies = new Map();
  async function post(route, body, write = false) {
    const headers = {
      origin: DEV,
      "content-type": "application/json",
      "x-correlation-id": randomUUID(),
    };
    if (cookies.size) headers.cookie = [...cookies.values()].join("; ");
    if (write) {
      const intent = JSON.stringify([tenantId, route, body]);
      headers["idempotency-key"] = `dev-akros-${createHash("sha256").update(intent).digest("hex")}`;
    }
    let response;
    try {
      response = await fetch(`${DEV}/shell-super-app-api/${route}`, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error(`DEV AKROS fulfilment: ${route} request failed`);
    }
    check(response.status === 200, `${route} HTTP ${response.status}`);
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(";")[0];
      cookies.set(pair.split("=")[0], pair);
    }
    if (route === "auth/sign-in") check(cookies.size, "missing Shell session");
    if (route === "auth/sign-out") return;
    return response.json().catch(() => {
      throw new Error(`DEV AKROS fulfilment: invalid ${route} response`);
    });
  }
  const access = (route, body, write) => post(`shell/access/${route}`, body, write);
  async function list(route) {
    const items = [];
    const seen = new Set();
    let cursor, revision;
    do {
      const page = await access(route, { limit: 100, cursor });
      revision ??= page.revision;
      check(revision === page.revision, "people changed during pagination");
      items.push(...page.items);
      cursor = page.nextCursor;
      check(cursor === null || (text(cursor) && !seen.has(cursor)), "invalid page cursor");
      seen.add(cursor);
    } while (cursor !== null);
    return { items, revision };
  }
  return {
    access,
    list,
    post,
    signIn: ({ email, password }) => post("auth/sign-in", { email, password }),
    signOut: async () => {
      if (cookies.size) await post("auth/sign-out", {});
    },
  };
}

function rolePlan(roles, catalog, name, scope, keys, shop = false) {
  for (const key of keys) {
    const entry = one(
      catalog.entries.filter((e) => e.capabilityKey === key),
      `missing or duplicate ${key}`,
    );
    const action = key.endsWith(".change") || key.endsWith(".record");
    const moduleKey = key.split(".").slice(0, 2).join(".");
    const allowed = shop
      ? shopModules.has(moduleKey) &&
        (!/bootstrap|cleanup|seed|admin/u.test(key) || key === marketRead) &&
        ["action", "read", "field_read", "field_write"].includes(entry.kind)
      : entry.kind === (action ? "action" : "read");
    check(
      entry.moduleKey === moduleKey &&
        allowed &&
        ["routine", "sensitive"].includes(entry.risk) &&
        entry.modes.includes("run") &&
        (!entry.selectors.length || entry.selectors.includes("all")),
      `unsafe ${key}`,
    );
  }
  const matching = roles.filter(
    (role) =>
      sameScope({ kind: role.scope, legalEntityId: role.legalEntityId }, scope) &&
      (role.name === name || exactCells(role.cells, keys)),
  );
  check(matching.length <= 1, `ambiguous ${name} role`);
  const [role] = matching;
  // Resume a failed create-before-save, but never rewrite a shared or unrelated role.
  if (role && !exactCells(role.cells, keys)) {
    check(
      role.templateKey === "blank" && role.holderCount === 0 && role.cells.length === 0,
      `unexpected ${name} role contents`,
    );
  }
  if (!role)
    check(
      catalog.createAvailable &&
        catalog.templates.some((t) => t.source === "blank" && t.templateKey === "blank"),
      "blank role creation unavailable",
    );
  if (!role?.cells.length) check(catalog.saveAvailable, "role editing unavailable");
  return { name, scope, keys, role };
}

async function ensureRole(access, catalogSnapshotId, plan) {
  const { name, scope, keys } = plan;
  if (plan.role?.cells.length) return;
  const role =
    plan.role ??
    (await access(
      "roles/create",
      {
        name,
        scope,
        catalogSnapshotId,
        templateKey: "blank",
        cells: [],
      },
      true,
    ));
  check(
    role.name === name &&
      role.scope === scope.kind &&
      role.legalEntityId === scope.legalEntityId &&
      role.holderCount === 0 &&
      !role.cells.length,
    "unexpected blank role",
  );
  const edit = {
    roleId: role.id,
    expectedRoleRevisionId: role.revisionId,
    catalogSnapshotId,
    cells: keys.map((capabilityKey) => ({ capabilityKey, mode: "run", selector: { _tag: "all" } })),
  };
  const preview = await access("roles/preview", edit);
  check(
    preview.changes &&
      !preview.affectedHolders.length &&
      !preview.removed.length &&
      exactCells(preview.cells, keys) &&
      exactCells(preview.added, keys) &&
      text(preview.previewToken) &&
      preview.dangerous.every(
        (d) => keys.includes(d.capabilityKey) && d.mode === "run" && d.risk !== "critical",
      ),
    "role preview differs from restricted plan",
  );
  const saved = await access(
    "roles/save",
    {
      ...edit,
      previewToken: preview.previewToken,
      confirmedEffects: preview.dangerous.map(({ effect, slot }) => ({ effect, slot })),
    },
    true,
  );
  check(
    saved.role.id === role.id && exactCells(saved.role.cells, keys),
    "saved role differs from plan",
  );
  plan.role = saved.role;
}

async function directory(client, tenantId, legalEntityId, principalId) {
  let offset = 0;
  const matches = [];
  do {
    const page = await client.post("auth/identity/people/list", { limit: 100, offset });
    check(
      page.tenantId === tenantId &&
        page.scope._tag === "company" &&
        page.scope.legalEntityId === legalEntityId,
      "wrong company directory",
    );
    matches.push(...page.items.filter((p) => p.principalRef.principalId === principalId));
    check(page.nextOffset === null || page.nextOffset > offset, "invalid directory offset");
    offset = page.nextOffset;
  } while (offset !== null);
  if (!matches.length) return null;
  const person = one(matches, "ambiguous directory entry");
  check(
    person.principalRef.tenantId === tenantId &&
      person.kind === "human" &&
      person.principalStatus === "active",
    "expected active human",
  );
  const membership = person.selectedCompanyMembership;
  if (membership)
    check(
      membership.legalEntityId === legalEntityId &&
        ["invited", "active"].includes(membership.status),
      "refusing to restore ended company membership",
    );
  return membership;
}

// A company-membership receipt explicitly says projection: pending. Poll reads, never replay a write here.
async function confirm(read, ready, message) {
  for (const delay of [0, 250, 500, 1000, 2000, 4000]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const state = await read();
    if (ready(state)) return state;
  }
  throw new Error(`DEV AKROS fulfilment: ${message}`);
}

async function people(list, principalId, plans) {
  const { items, revision } = await list("people/list");
  const matches = items.filter((p) => p.principalId === principalId);
  check(text(revision), "missing people revision");
  if (!matches.length) return { revision, assigned: new Set(), admitted: false };
  const person = one(matches, "ambiguous access member");
  const memberships = person.memberships.filter((m) => m.status === "active");
  const company = plans[0].scope;
  const admitted = memberships.some((m) => sameScope(m.scope, company));
  check(
    !person.suspended &&
      !person.ownership.administersScopes.length &&
      !person.delegations.some((d) => d.status === "active") &&
      memberships.every(
        (m) =>
          m.kind === "member" &&
          m.validUntil === null &&
          (m.scope.kind === "tenant" || sameScope(m.scope, company)),
      ) &&
      memberships.some((m) => m.scope.kind === "tenant"),
    "expected ordinary tenant and company memberships only",
  );
  const assigned = new Set();
  for (const a of person.assignments.filter((a) => a.status === "active")) {
    check(
      a.principalId === principalId &&
        a.validUntil === null &&
        !a.delegated &&
        !assigned.has(a.roleId) &&
        plans.some(
          ({ role, scope, keys }) =>
            role?.id === a.roleId && sameScope(scope, a.scope) && exactCells(role.cells, keys),
        ),
      "unexpected active assignment; refusing to broaden or revoke access",
    );
    assigned.add(a.roleId);
  }
  return { revision, assigned, admitted };
}

export async function reconcileFulfilment({ accounts, origin, apply, log }) {
  return reconcile({ accounts, origin, apply, log }, EMAIL, companyKeys);
}

// Separate opt-in: the caller pins exact reviewed company keys, never all entries of a module.
export async function reconcileEshop({ accounts, origin, apply, log, companyKeys: keys }) {
  check(
    Array.isArray(keys) &&
      keys.every(text) &&
      keys.includes(marketRead) &&
      new Set(keys).size === keys.length,
    "expected explicit e-shop keys including market administration read",
  );
  return reconcile({ accounts, origin, apply, log }, ESHOP, [...keys]);
}

async function reconcile({ accounts, origin, apply = false, log = () => {} }, email, keys) {
  check(origin === DEV, "only the exact DEV origin is allowed");
  check(
    accounts?.schemaVersion === 2 && Array.isArray(accounts.tenants) && typeof apply === "boolean",
    "expected schemaVersion 2 and boolean apply",
  );
  const tenant = one(
    accounts.tenants.filter((t) => t.slug === "akros"),
    "expected one akros tenant",
  );
  const owner = one(
    tenant.accounts.filter((a) => a.grants?.owner === true),
    "expected one owner",
  );
  const target = one(
    tenant.accounts.filter((a) => a.email?.toLowerCase() === email),
    "expected one staff account",
  );
  const {
    tenantId,
    legalEntity: { legalEntityId },
  } = tenant;
  const { principalId } = target;
  check(
    [tenantId, legalEntityId, principalId, owner.principalId, owner.email, owner.password].every(
      text,
    ) &&
      principalId !== owner.principalId &&
      target.grants?.owner === false &&
      Array.isArray(target.grants.roles) &&
      !target.grants.roles.length,
    "expected owner credentials and an unprivileged staff account",
  );
  const client = shell(tenantId);
  try {
    const { identity } = await client.signIn(owner);
    check(
      identity?.tenantId === tenantId && identity.principalId === owner.principalId,
      "owner session mismatch",
    );
    const entities = await client.post("auth/legal-entities");
    if (entities.selectedLegalEntityId !== legalEntityId) {
      const selected = await client.post("auth/legal-entity/switch", { legalEntityId });
      check(selected.selectedLegalEntityId === legalEntityId, "wrong company selected");
    }
    const readDirectory = () => directory(client, tenantId, legalEntityId, principalId);
    const membership = await readDirectory();
    const catalog = await client.access("roles/templates", { limit: 100 });
    const { items } = await client.list("roles/list");
    const company = { kind: "company", legalEntityId };
    const shop = email === ESHOP;
    const plans = [
      rolePlan(items, catalog, shop ? "E-shop AKROS" : "Expedice AKROS", company, keys, shop),
      rolePlan(items, catalog, "Směrování AKROS", { kind: "tenant" }, [routingKey]),
    ];
    if (shop)
      plans.push(
        rolePlan(items, catalog, "Registr e-shopu AKROS", { kind: "tenant" }, [registryKey]),
      );
    const readPeople = () => people(client.list, principalId, plans);
    let state = await readPeople();
    const missing = plans.filter((p) => !state.assigned.has(p.role?.id));
    const result = {
      apply,
      membership: membership?.status !== "active",
      admit: !state.admitted,
      create: plans.filter((p) => !p.role).length,
      save: plans.filter((p) => !p.role?.cells.length).length,
      assign: missing.length,
    };
    log(
      `DEV AKROS ${shop ? "e-shop" : "fulfilment"} ${apply ? "apply" : "plan"}: membership ${result.membership}, admit ${result.admit}, create ${result.create}, save ${result.save}, assign ${result.assign}`,
    );
    if (!apply) return result;
    if (result.membership) {
      await client.post(
        "auth/identity/people/company-membership",
        {
          affiliation: membership?.affiliation ?? "employee",
          expectedRevision: membership?.revision ?? 0,
          principalRef: { principalId, tenantId },
          reason: "AKROS staff login works for the AKROS seller",
          status: "active",
        },
        true,
      );
      await confirm(
        readDirectory,
        (m) => m?.status === "active",
        "company membership not confirmed",
      );
      state = await readPeople();
    }
    if (!state.admitted) {
      const options = await confirm(
        () => client.access("people/options", { limit: 100 }),
        (o) =>
          o.writeAvailability.canAdmitMember &&
          o.admissionCandidates.some(
            (c) => c.principalId === principalId && sameScope(c.scope, company),
          ),
        "member not eligible for admission",
      );
      check(options.revision === state.revision, "people changed before admission");
      await client.access(
        "people/admit-member",
        { principalId, scope: company, expectedRevision: state.revision },
        true,
      );
      state = await confirm(readPeople, (s) => s.admitted, "access membership not confirmed");
    }
    for (const plan of missing) await ensureRole(client.access, catalog.catalogSnapshotId, plan);
    if (missing.length) state = await readPeople();
    check(state.admitted, "membership changed before assignment");
    for (const { role, scope } of missing) {
      if (state.assigned.has(role.id)) continue;
      await client.access(
        "people/assign",
        {
          principalId,
          roleId: role.id,
          expectedRoleRevisionId: role.revisionId,
          scope,
          expectedRevision: state.revision,
        },
        true,
      );
      state = await people(client.list, principalId, plans);
      check(state.assigned.has(role.id), "assignment not confirmed by Shell");
    }
    check(state.assigned.size === plans.length, "incomplete grant");
    return result;
  } finally {
    await client.signOut();
  }
}
