#!/usr/bin/env node
// Extend the installed STABLE cluster only. Never run the first-install password reset on it.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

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

/**
 * Every credential a cause could carry, longest first, replaced by ***: the admin URL, its user and password (raw and
 * decoded), and any other secret the caller names. Provider and driver errors can echo the URL or password-bearing SQL.
 * A user named like the host (STABLE's superuser is db18 on host db18) stays: the host is printed anyway.
 */
export const redactor = (adminUrl, others = []) => {
  const values = [adminUrl ?? ''];
  try {
    const url = new URL(adminUrl ?? '');
    values.push(url.password, decodeURIComponent(url.password));
    if (decodeURIComponent(url.username) !== url.hostname) {
      values.push(url.username, decodeURIComponent(url.username));
    }
  } catch {
    // No URL: only the raw value and the named secrets are known.
  }
  return (text) => {
    const secrets = [...values, ...others].filter((value) => typeof value === 'string' && value.length > 0);
    return secrets
      .toSorted((left, right) => right.length - left.length)
      .reduce((redacted, secret) => redacted.split(secret).join('***'), String(text));
  };
};

const causeOf = (error) => (error instanceof Error ? error.message : String(error)).trim() || 'no detail';

// The underlying cause is kept, with every known credential replaced: a bare refusal hides why it failed.
const checked = async (message, operation, redact) => {
  try {
    return await operation();
  } catch (error) {
    refuse(`${message}: ${redact(causeOf(error))}`);
  }
};

/** One TCP connection attempt; resolves once the server accepts it. */
const probe = ({ host, port }, timeoutMs) =>
  new Promise((resolve, reject) => {
    const socket = connect({ host, port: Number(port) });
    const done = (error) => {
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket.setTimeout(timeoutMs, () => done(Object.assign(new Error('connection timed out'), { code: 'ETIMEDOUT' })));
    socket.once('connect', () => done());
    socket.once('error', done);
  });

/**
 * The VPN reports `connected` before db18's name resolves and routes through it (job 154762813636 inspected 4 s after
 * the join and was refused). Wait, bounded, until db18 accepts a TCP connection, and keep the last refusal's cause.
 */
export const waitForDatabase = async (
  admin,
  { attempt = probe, deadlineMs = 90_000, intervalMs = 1000, now = Date.now, pause = sleep } = {},
) => {
  const deadline = now() + deadlineMs;
  let last = 'no attempt';
  for (;;) {
    try {
      await attempt(admin, Math.min(5000, deadlineMs));
      return;
    } catch (error) {
      last = error?.code ?? causeOf(error);
    }
    if (now() + intervalMs > deadline) {
      refuse(`STABLE ${admin.host}:${admin.port} did not accept a connection through the VPN within ${deadlineMs / 1000} s (last error: ${last})`);
    }
    await pause(intervalMs);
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
  // Every login password read or made below joins the admin credentials in every cause this prints.
  const passwords = [];
  const redact = redactor(adminUrl, passwords);
  const { database, invoiceCutoverAttempts, marker, roles, schemas, user } = await checked('Unable to inspect STABLE db18', inspect, redact);
  if (database !== admin.database || user !== admin.user) refuse('Unexpected db18 administrative session');
  if (marker !== null && marker !== projectMarker({ projectId })) refuse('Foreign database marker');
  if (!schemas.includes('core') || !legacyRoles.every((role) => roles.includes(role) && explicitRoles.includes(role))) {
    refuse('Expected the installed STABLE core schema and all legacy logins');
  }

  // The cutover retires the old ledger writer before the new worker serves. At attempt 99 the next
  // claim can exhaust the 100-attempt policy; earlier failures at this end of the schedule back off a day.
  if (!Number.isSafeInteger(invoiceCutoverAttempts) || invoiceCutoverAttempts < 0) {
    refuse('Unable to verify the STABLE invoice delivery budget');
  }
  if (invoiceCutoverAttempts >= 99) {
    refuse('Finance cutover blocked: settle the final-attempt won-opportunity invoice delivery on the serving release first');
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
  for (const { key, content } of await checked('Unable to list STABLE app secrets', () => store.list(app), redact)) {
    if (!keys.has(key)) continue;
    if (stored.has(key) || typeof content !== 'string' || !content.trim()) refuse(`Duplicate or empty app secret ${key}`);
    stored.set(key, content);
    passwords.push(content);
  }
  const passwordsFor = (names) => Object.fromEntries(names.map((role) => [role, stored.get(roleSecrets.get(role))]));
  const existing = explicitRoles.filter((role) => roles.includes(role));
  const missing = explicitRoles.filter((role) => !roles.includes(role));
  for (const role of existing) {
    if (!stored.has(roleSecrets.get(role))) refuse(`Existing login ${role} has no app password secret`);
  }
  // Verify the old passwords before publishing even one new secret. A complete install is read-only.
  await checked('Existing STABLE login verification failed', () => verify({ database, passwords: passwordsFor(existing) }), redact);
  const createdSecrets = [];
  if (missing.length > 0) {
    for (const role of missing) {
      const key = roleSecrets.get(role);
      if (stored.has(key)) continue; // A prior run published this password but did not finish creating the login.
      const password = randomBytes(48).toString('base64url');
      passwords.push(password);
      await checked(`Unable to publish ${key}`, () => store.create(app, key, password), redact);
      stored.set(key, password);
      createdSecrets.push(key);
    }
    await checked('Unable to create missing STABLE logins', () => createMissing({ database, passwords: passwordsFor(missing) }), redact);
    await checked('Full STABLE login verification failed', () => verify({ database, passwords: passwordsFor(explicitRoles) }), redact);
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
  await waitForDatabase(admin);
  const { explicitRoles } = runDatabaseLauncher({ mode: 'roles' });
  const result = await ensureStageLogins({
    adminUrl,
    store: createSecretStore({ token }),
    explicitRoles,
    roleSecrets: roleSecretsOf(readFileSync(path.join(APP_ROOT, 'zerops.yaml'), 'utf8')),
    inspect: () => runDatabaseLauncher({ mode: 'inspect-stage', adminUrl }),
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
    // Driver errors and provider responses can carry the admin URL or the token: print them only redacted.
    const redact = redactor(process.env.DATABASE_ADMIN_URL, [process.env.ZEROPS_TOKEN]);
    const message = error instanceof StageLoginError ? error.message : `STABLE login provisioning failed: ${causeOf(error)}`;
    process.stderr.write(`${redact(message)}\n`);
    process.exitCode = 1;
  });
}
