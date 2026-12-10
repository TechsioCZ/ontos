#!/usr/bin/env node
// DEV delivery step: every explicit login role of the release's database role manifest exists on db18 and its
// password is the app secret app/zerops.yaml names for it. The app's own start only reconciles explicit logins (it
// never creates one or sets its password), so a release whose manifest gains a login needs this before its install.
//
//   ZEROPS_TOKEN=… DATABASE_ADMIN_URL=… node ops/zerops-dev/login-roles.mjs --config DEV.json
//
// A role whose app secret is missing gets a new random password, stored on the app service first; then the launcher
// of initialize.mjs creates what is missing and sets every explicit login's password to its stored secret, and
// proves each login authenticates. Run over the project VPN. Nothing secret is printed: the output names roles and
// secret keys only.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { loadStableConfig } from '../zerops-stable/config.mjs';
import { APP_ROOT, projectMarker, roleSecretsOf, runDatabaseLauncher } from '../zerops-stable/initialize.mjs';
import { createSecretStore } from '../zerops-stable/secret-store.mjs';

const fail = (message) => {
  throw new Error(message);
};

export const ensureLoginRoles = async ({ adminUrl, config, database, store, zeropsYaml }) => {
  const roleSecrets = roleSecretsOf(zeropsYaml);
  const { explicitRoles } = database({ mode: 'roles' });
  const unmapped = explicitRoles.filter((role) => !roleSecrets.has(role));
  if (unmapped.length > 0) fail(`app/zerops.yaml names no password secret for ${unmapped.join(', ')}`);
  const appService = config.services.app;
  const stored = new Map((await store.list(appService)).map(({ content, key }) => [key, content]));
  const createdSecrets = [];
  for (const key of new Set(explicitRoles.map((role) => roleSecrets.get(role)))) {
    if (stored.has(key)) continue;
    const password = randomBytes(48).toString('base64url');
    await store.create(appService, key, password);
    stored.set(key, password);
    createdSecrets.push(key);
  }
  const before = database({ adminUrl, mode: 'inspect' });
  const missingRoles = explicitRoles.filter((role) => !before.roles.includes(role));
  if (missingRoles.length === 0 && createdSecrets.length === 0) {
    return { createdRoles: [], createdSecrets, explicitRoles };
  }
  const passwords = Object.fromEntries(explicitRoles.map((role) => [role, stored.get(roleSecrets.get(role))]));
  const after = database({ adminUrl, marker: projectMarker(config), mode: 'apply', passwords });
  const absent = explicitRoles.filter((role) => !after.roles.includes(role));
  if (absent.length > 0) fail(`the database did not read back ${absent.join(', ')}`);
  return { createdRoles: missingRoles, createdSecrets, explicitRoles };
};

const main = async () => {
  const { values } = parseArgs({ options: { config: { type: 'string' } }, strict: true });
  if (!values.config) fail('--config is required');
  const adminUrl = process.env.DATABASE_ADMIN_URL ?? fail('DATABASE_ADMIN_URL is required');
  const config = await loadStableConfig(values.config);
  const result = await ensureLoginRoles({
    adminUrl,
    config,
    database: (input) => runDatabaseLauncher(input),
    store: createSecretStore({ token: process.env.ZEROPS_TOKEN }),
    zeropsYaml: readFileSync(path.join(APP_ROOT, 'zerops.yaml'), 'utf8'),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
};

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
