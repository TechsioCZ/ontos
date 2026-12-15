#!/usr/bin/env node
// Extend the installed STABLE cluster only. Never run the first-install password reset on it.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { APP_ROOT, assertAdminUrlOfProject, parseAdminUrl, projectMarker, roleSecretsOf, runDatabaseLauncher } from './initialize.mjs';
import { assertProjectServices, createZeropsClient } from './maintenance.mjs';
import { createSecretStore } from './secret-store.mjs';

const projectId = 't1ljmn3DRDafgi8AuPvhdQ';
const app = 'AcUzxMdtSoSjmtPOShXrjg';
const db18 = 'oaFfoVogQzO2PjBhQSQNXw';
const legacyRoles = ['party_registry_runtime', 'party_registry_worker', 'shell_gateway_issuer'];

class StageLoginError extends Error {}

const refuse = (message) => {
  throw new StageLoginError(message);
};

// Never attach provider/driver errors: they can contain the admin URL or password-bearing SQL.
const checked = async (message, operation) => {
  try {
    return await operation();
  } catch {
    refuse(message);
  }
};

const stageAdmin = (adminUrl) => {
  const admin = parseAdminUrl(adminUrl);
  const url = new URL(adminUrl);
  if (admin.host !== 'db18' || admin.port !== '5432' || admin.database !== 'db' || url.search || url.hash) {
    refuse('DATABASE_ADMIN_URL must target STABLE db18:5432/db without overrides');
  }
  return admin;
};

export const ensureStageLogins = async ({ adminUrl, store, explicitRoles, roleSecrets, inspect, createMissing, verify }) => {
  const admin = stageAdmin(adminUrl);
  const { database, marker, roles, schemas, user } = await checked('Unable to inspect STABLE db18', inspect);
  if (database !== admin.database || user !== admin.user) refuse('Unexpected db18 administrative session');
  if (marker !== null && marker !== projectMarker({ projectId })) refuse('Foreign database marker');
  if (!schemas.includes('core') || !legacyRoles.every((role) => roles.includes(role) && explicitRoles.includes(role))) {
    refuse('Expected the installed STABLE core schema and all legacy logins');
  }

  const keys = new Set();
  for (const role of explicitRoles) {
    const key = roleSecrets.get(role);
    if (!/^[a-z][a-z0-9_]*$/u.test(role) || !/^[A-Z][A-Z0-9_]*_DATABASE_PASSWORD$/u.test(key) || keys.has(key)) {
      refuse('Every explicit login requires a distinct app database password secret');
    }
    keys.add(key);
  }
  const stored = new Map();
  for (const { key, content } of await checked('Unable to list STABLE app secrets', () => store.list(app))) {
    if (!keys.has(key)) continue;
    if (stored.has(key) || typeof content !== 'string' || !content.trim()) refuse(`Duplicate or empty app secret ${key}`);
    stored.set(key, content);
  }
  const passwordsFor = (names) => Object.fromEntries(names.map((role) => [role, stored.get(roleSecrets.get(role))]));
  const existing = explicitRoles.filter((role) => roles.includes(role));
  const missing = explicitRoles.filter((role) => !roles.includes(role));
  for (const role of existing) {
    if (!stored.has(roleSecrets.get(role))) refuse(`Existing login ${role} has no app password secret`);
  }
  // Verify the old passwords before publishing even one new secret. A complete install is read-only.
  await checked('Existing STABLE login verification failed', () => verify({ database, passwords: passwordsFor(existing) }));
  const createdSecrets = [];
  if (missing.length > 0) {
    for (const role of missing) {
      const key = roleSecrets.get(role);
      if (stored.has(key)) continue; // A prior run published this password but did not finish creating the login.
      const password = randomBytes(48).toString('base64url');
      await checked(`Unable to publish ${key}`, () => store.create(app, key, password));
      stored.set(key, password);
      createdSecrets.push(key);
    }
    await checked('Unable to create missing STABLE logins', () => createMissing({ database, passwords: passwordsFor(missing) }));
    await checked('Full STABLE login verification failed', () => verify({ database, passwords: passwordsFor(explicitRoles) }));
  }
  return { createdRoles: missing, createdSecrets, explicitRoles };
};

const main = async () => {
  const { ZEROPS_PROJECT_ID, ZEROPS_APP_SERVICE_ID, ZEROPS_TOKEN: token, DATABASE_ADMIN_URL: adminUrl } = process.env;
  if (ZEROPS_PROJECT_ID !== projectId || ZEROPS_APP_SERVICE_ID !== app) refuse('Expected the preserved STABLE project and app');
  const admin = stageAdmin(adminUrl);
  const client = createZeropsClient({ token });
  await assertProjectServices({ projectId, services: { app, db18 } }, { client });
  assertAdminUrlOfProject(admin, await client.projectEnvFile(projectId));
  const { explicitRoles } = runDatabaseLauncher({ mode: 'roles' });
  const result = await ensureStageLogins({
    adminUrl,
    store: createSecretStore({ token }),
    explicitRoles,
    roleSecrets: roleSecretsOf(readFileSync(path.join(APP_ROOT, 'zerops.yaml'), 'utf8')),
    inspect: () => runDatabaseLauncher({ mode: 'inspect', adminUrl }),
    createMissing: ({ database, passwords }) =>
      runDatabaseLauncher({ mode: 'create-missing', adminUrl, database, passwords, marker: projectMarker({ projectId }) }),
    verify: ({ database, passwords }) => {
      const verified = runDatabaseLauncher({ mode: 'verify', adminUrl, database, passwords });
      if (Object.keys(passwords).some((role) => !verified.roles.includes(role))) refuse('Incomplete STABLE login readback');
    },
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
};

if (import.meta.main) {
  main().catch((error) => {
    // Neither driver errors nor provider responses are safe to print.
    process.stderr.write(`${error instanceof StageLoginError ? error.message : 'STABLE login provisioning failed; details withheld'}\n`);
    process.exitCode = 1;
  });
}
