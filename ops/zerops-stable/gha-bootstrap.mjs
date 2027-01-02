#!/usr/bin/env node
// The first install of a stable project, as GitHub Actions runs it around the app's first deploy.
//
//   ZEROPS_TOKEN=… STABLE_BOOTSTRAP_JSON=… STAGE_SMTP_PASSWORD=… \
//     node ops/zerops-stable/gha-bootstrap.mjs before-app --config STABLE.json --tag TAG [--apply]
//   ZEROPS_TOKEN=… STABLE_BOOTSTRAP_JSON=… \
//     node ops/zerops-stable/gha-bootstrap.mjs after-app --config STABLE.json --tag TAG [--apply]
//
//   ZEROPS_TOKEN=… STABLE_BOOTSTRAP_JSON=… DEV_EXTRA_ACCOUNTS_JSON=… \
//     node ops/zerops-stable/gha-bootstrap.mjs accounts --config DEV.json [--apply]
//   ZEROPS_TOKEN=… node ops/zerops-stable/gha-bootstrap.mjs owner-keys --config DEV.json [--apply]
//   ZEROPS_TOKEN=… node ops/zerops-stable/gha-bootstrap.mjs access-release --config DEV.json [--apply]
//   ZEROPS_TOKEN=… node ops/zerops-stable/gha-bootstrap.mjs access-history --config DEV.json --catalogs DIR [--apply]
//   ZEROPS_TOKEN=… STABLE_BOOTSTRAP_JSON=… \
//     node ops/zerops-stable/gha-bootstrap.mjs commerce-portal --config DEV.json --apply
//
// Without --apply each phase only reads and prints what it would do. The runner must be on the project's VPN
// (database and `ssh app`). The app workspace must be installed and checked out cleanly at TAG.
//
// before-app (no app deployed yet): stores the bundle's service secrets plus app SMTP_PASSWORD (secrets.mjs; owner
//   JSON merged, a changed existing value refused), then initialize.mjs: database roles, project marker, SpiceDB
//   database and the spicedb deploy. Once any workload is deployed, initialize is first-install only and is skipped.
// after-app (app ACTIVE, Shell origin routed): on the app container over `ssh app`, the native accounts bootstrap
//   (bootstrap-stage-accounts.mts: dry run, commit, verify) and each tenant's modules (activate-tenant-modules.mts).
//   Then each storefront's service principal and managed key through the public Shell (bootstrap.mjs), each new key
//   straight into its service's Zerops secret, each storefront tenant's Commerce portal principal and key (each key
//   merged into the app's owner secrets as COMMERCE_TENANT_CREDENTIALS as soon as it is issued, then the portal identity
//   deployment), the workload registrations of both (register-stage-workloads.mts), an app restart so the app runs the
//   stored owner secrets,
//   each selling tenant's VAT baseline (seed-tax-baseline.mts), then each storefront tenant's sales setup: storefront
//   registration, Czech B2C market, association and market settings, plus the synthetic products of the tenants the
//   bundle names in `salesData`, all through native Actions over the public Shell.
// accounts (any time on a running project; the first install is not repeated): the bundle's accounts file, unchanged,
//   plus the extra accounts of DEV_EXTRA_ACCOUNTS_JSON (mergeExtraAccounts), through the same native bootstrap on the
//   app container: dry run, a plan check that refuses a replaced password or anybody leaving, a native db18 backup,
//   the commit and the verifying dry run, then each extra tenant's modules, activated by its owner.
// owner-keys (every DEV app install, before the app is pushed; Zerops API only, no VPN): the owner keys the
//   repository generates (secrets.mjs generatedOwnerKeys) that the app's stored owner secrets lack, generated and
//   merged in. A stored key is never replaced or printed; the app pushed next starts with the added ones.
// access-release (every DEV delivery, the first step once every workload runs the release; over `ssh app`): the
//   access catalog step of a promotion (#2249). authorization-catalog-publish.mts publishes the build's catalog when
//   its declarations differ and records each tenant's Novinky; untouched full-access roles follow it. Then
//   erp-editor-grants.mts writes the shop operators' ERP editor roles again against the published release. Without
//   --apply both only check.
// access-history (DEV, right before access-release; over `ssh app`): for each DIR/NNNN.json, oldest first,
//   authorization-catalog-publish.mts --historical-declarations records the field paths of releases published before
//   releases carried them, so a role pinned on such a release keeps its field-group reads. A catalog that reproduces
//   no release is skipped. The phase fails while a release stays without paths. Without --apply it only checks.
// commerce-portal (every install of a running project, after the app install): each storefront tenant's Commerce
//   portal as after-app leaves it (commercePortal). It replaces the legacy portal principal of earlier releases, found by the key the tenant's credentials hold.
//   It reads only the bundle's spec and accounts, so a reduced DEV topology accepts the full STABLE bundle.
// Every step is idempotent and no issued key exists only in memory, so after-app reruns until it completes (the
// workflow runs it again on a `bootstrap-fronts` install).
//
// STABLE_BOOTSTRAP_JSON (a private GitHub secret; parsed here, never printed or written):
//   { "schemaVersion": 1, "kind": "ontos.stable.bootstrap", "projectId": "<stable project>",
//     "databaseAdminUrl": "postgresql://<db18 superUser>:<password>@db18:5432/<db18 dbName>",
//     "secrets": <secrets.mjs bundle>, "spec": <bootstrap spec>, "accounts": <bootstrap.mjs accounts file>,
//     "modules": { "<tenant slug>": ["<module key>", …] }, "salesData": ["<tenant slug>"] }
// `modules` and `salesData` are optional: an absent tenant gets no module activation and no synthetic products. A
// storefront tenant needs exactly one storefront and the modules of its sales setup (STOREFRONT_MARKET_MODULES).
// Secrets travel only on stdin (ssh, child processes) and in request bodies. Storefront keys go from the Shell's answer
// to the Zerops secret store; a rerun reads them back from there.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

import {
  ensureStorefrontKeys,
  loadCatalog,
  makeShellIdentityClient,
  parseBootstrapSpec,
  STOREFRONT_KEY_VARIABLES,
  storefrontServiceVariables,
} from './bootstrap.mjs';
import { reconcileFulfilment } from '../zerops-dev/fulfilment.mjs';
import { configuredWorkloads, loadStableConfig } from './config.mjs';
import {
  APP_ROOT,
  initialize,
  liveDependencies,
  NEVER_DEPLOYED,
  parseAdminUrl,
} from './initialize.mjs';
import { assertProjectServices, createZeropsClient } from './maintenance.mjs';
import { createSecretStore } from './secret-store.mjs';
import { applySecrets, generatedOwnerKeys, missingOwnerKeys, validateSecretBundle } from './secrets.mjs';

export const BUNDLE_KIND = 'ontos.stable.bootstrap';
/** Where the release archive unpacks on the app container (app/zerops.yaml start: `cd app && …`). */
export const REMOTE_APP_ROOT = '/var/www/app';
/** The app host's loopback composition (scripts/zerops/app-host.mts CONTROL_PORT, COMPOSITION_PATH). */
export const REMOTE_COMPOSITION_URL = 'http://127.0.0.1:3001/_host/composition';
const ACCOUNT_KEYS = ['retiredAccountEmails', 'retiredTenants', 'schemaVersion', 'tenants'];
/** The owners of a storefront's sales setup: its registration, its market and the market's offer. */
export const STOREFRONT_MARKET_MODULES = Object.freeze(['commerce.storefront-registry', 'commerce.market-catalog', 'demo.merchandise']);
/**
 * The locales each storefront app serves from its one market: N1 renders /cs and /en over the same market, the AKROS
 * storefront app (storefront and shop) addresses a market by its primary locale.
 */
export const STOREFRONT_MARKET_LOCALES = Object.freeze({ n1: ['cs', 'en'], shop: ['cs'], storefront: ['cs'] });

export class BootstrapRunError extends Error {
  name = 'BootstrapRunError';
}
const fail = (message) => {
  throw new BootstrapRunError(message);
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Parses STABLE_BOOTSTRAP_JSON against the stable config. Errors name fields, never values. Returns the parts each
 * phase uses, with every account password keyed by email.
 */
const parseJsonSecret = (name, text) => {
  if (typeof text !== 'string' || text.length === 0) fail(`${name} is required`);
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    fail(`${name} is not JSON`);
  }
  if (!isRecord(value)) fail(`${name} must be an object`);
  return value;
};

/** The bundle's envelope and its accounts file, as every phase reads them. */
const bundleEnvelope = (text, config) => {
  const value = parseJsonSecret('STABLE_BOOTSTRAP_JSON', text);
  const allowed = ['schemaVersion', 'kind', 'projectId', 'databaseAdminUrl', 'secrets', 'spec', 'accounts', 'modules', 'salesData'];
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) fail(`STABLE_BOOTSTRAP_JSON has unknown keys ${unknown.join(', ')}`);
  if (value.schemaVersion !== 1 || value.kind !== BUNDLE_KIND) fail(`STABLE_BOOTSTRAP_JSON must be schemaVersion 1 of kind ${BUNDLE_KIND}`);
  if (value.projectId !== config.projectId) fail('STABLE_BOOTSTRAP_JSON names another project than the stable config');
  const accounts = value.accounts;
  if (!isRecord(accounts) || accounts.schemaVersion !== 2 || !Array.isArray(accounts.tenants)) {
    fail('STABLE_BOOTSTRAP_JSON accounts must be the schemaVersion 2 accounts file');
  }
  if (Object.keys(accounts).some((key) => !ACCOUNT_KEYS.includes(key))) fail('STABLE_BOOTSTRAP_JSON accounts has unknown keys');
  return value;
};

/**
 * Only the accounts file of STABLE_BOOTSTRAP_JSON: what account reconciliation applies. The rest of the bundle is
 * first-install input and is not checked against today's topology here.
 */
export const parseBundleAccounts = (text, { config }) => bundleEnvelope(text, config).accounts;

/** The account passwords of a parsed spec, and that its file holds every spec tenant and nobody else. */
const accountPasswordsForSpec = (accounts, spec) => {
  const passwords = new Map();
  for (const tenant of spec.tenants) {
    const written = accounts.tenants.filter(({ slug }) => slug === tenant.slug);
    if (written.length !== 1) fail(`STABLE_BOOTSTRAP_JSON accounts must hold tenant ${tenant.slug} once`);
    for (const { email } of tenant.accounts) {
      const account = written[0].accounts?.filter((entry) => entry.email?.toLowerCase() === email) ?? [];
      if (account.length !== 1 || typeof account[0].password !== 'string' || account[0].password.length < 8) {
        fail(`STABLE_BOOTSTRAP_JSON accounts need ${email} once, with its password`);
      }
      passwords.set(email, account[0].password);
    }
  }
  if (accounts.tenants.length !== spec.tenants.length) fail('STABLE_BOOTSTRAP_JSON accounts hold tenants the spec does not');
  return passwords;
};

/**
 * Only the spec and its accounts of STABLE_BOOTSTRAP_JSON: what the Commerce portal reconcile applies to a running
 * project. The first-install secrets, topology and variable checks belong to before-app and after-app.
 */
export const parsePortalBundle = (text, { catalog, config }) => {
  const value = bundleEnvelope(text, config);
  // The portal only signs in as each tenant's owner and creates no account, so an owner who already exists may sign in
  // with a demo fixture login (the demo tenant's `obchod@demo.ontos`); the first install never provisions one.
  const spec = parseBootstrapSpec(value.spec, catalog, { existingLogins: true });
  return { accounts: value.accounts, passwords: accountPasswordsForSpec(value.accounts, spec), spec };
};

export const parseBootstrapBundle = (text, { catalog, config }) => {
  const value = bundleEnvelope(text, config);
  parseAdminUrl(value.databaseAdminUrl);
  try {
    validateSecretBundle(value.secrets, config);
  } catch (error) {
    fail(`STABLE_BOOTSTRAP_JSON secrets: ${error.message}`);
  }
  const spec = parseBootstrapSpec(value.spec, catalog);
  const fronts = configuredWorkloads(config).filter((name) => name !== 'app').sort();
  const specFronts = spec.tenants.flatMap(({ storefronts }) => storefronts.map(({ service }) => service)).sort();
  if (JSON.stringify(specFronts) !== JSON.stringify(fronts)) {
    fail('STABLE_BOOTSTRAP_JSON spec storefront services must exactly match the configured topology');
  }
  const accounts = value.accounts;
  const passwords = accountPasswordsForSpec(accounts, spec);
  // The config's storefront identities are the ones these accounts create.
  const derived = storefrontServiceVariables(spec, accounts);
  for (const [service, variables] of Object.entries(derived)) {
    for (const [key, expected] of Object.entries(variables)) {
      if (config.variables[service]?.[key] !== expected) fail(`stable config variables.${service}.${key} is not the bundle's`);
    }
  }
  const slugs = spec.tenants.map(({ slug }) => slug);
  const modules = value.modules ?? {};
  if (!isRecord(modules)) fail('STABLE_BOOTSTRAP_JSON modules must map tenant slugs to module keys');
  for (const [slug, keys] of Object.entries(modules)) {
    if (!slugs.includes(slug)) fail(`STABLE_BOOTSTRAP_JSON modules names unknown tenant ${slug}`);
    if (!Array.isArray(keys) || keys.length === 0 || new Set(keys).size !== keys.length) {
      fail(`STABLE_BOOTSTRAP_JSON modules.${slug} must be a non-empty list of unique module keys`);
    }
    const unshipped = keys.filter((key) => !catalog.moduleIds.has(key));
    if (unshipped.length > 0) fail(`STABLE_BOOTSTRAP_JSON modules.${slug} names modules the catalog does not ship: ${unshipped.join(', ')}`);
  }
  const salesData = value.salesData ?? [];
  if (!Array.isArray(salesData) || salesData.some((slug) => !slugs.includes(slug)) || new Set(salesData).size !== salesData.length) {
    fail('STABLE_BOOTSTRAP_JSON salesData must list unique tenant slugs');
  }
  for (const tenant of spec.tenants.filter(({ storefronts }) => storefronts.length > 0)) {
    if (tenant.storefronts.length !== 1) fail(`storefront tenant ${tenant.slug} needs exactly one storefront`);
    const missing = STOREFRONT_MARKET_MODULES.filter((key) => !(modules[tenant.slug] ?? []).includes(key));
    if (missing.length > 0) fail(`storefront tenant ${tenant.slug} needs ${missing.join(', ')} in its modules`);
  }
  for (const slug of salesData) {
    if (spec.tenants.find((entry) => entry.slug === slug).storefronts.length === 0) fail(`salesData tenant ${slug} has no storefront`);
  }
  return { accounts, adminUrl: value.databaseAdminUrl, modules, passwords, salesData, secrets: value.secrets, spec };
};

/** The secret bundle before-app stores: the bundle's own, and the app's SMTP password from the environment. */
export const withSmtpPassword = (secrets, smtpPassword) => {
  if (typeof smtpPassword !== 'string' || smtpPassword.length === 0) fail('STAGE_SMTP_PASSWORD is required');
  return { ...secrets, services: { ...secrets.services, app: { ...secrets.services.app, SMTP_PASSWORD: smtpPassword } } };
};

export const beforeApp = async ({ apply, bundle, config, deps, log, smtpPassword, tag }) => {
  const secrets = withSmtpPassword(bundle.secrets, smtpPassword);
  const services = await deps.assertServices(config);
  const stored = await deps.applySecrets({ apply, bundle: secrets, config });
  for (const { action, key, service } of stored.changes) log(`secret ${service}.${key}: ${action}`);
  const deployed = configuredWorkloads(config).filter((name) => services[name].status !== NEVER_DEPLOYED);
  if (deployed.length > 0) {
    log(`initialize skipped: ${deployed.join(', ')} already deployed (first install only)`);
    return { initialized: false, secrets: stored.changes };
  }
  if (!apply && stored.changes.some(({ action }) => action !== 'unchanged')) {
    log('initialize is planned after the secrets are stored; rerun with --apply');
    return { initialized: false, secrets: stored.changes };
  }
  const result = await deps.initialize({ adminUrl: bundle.adminUrl, apply, bundle: secrets, config, log, tag });
  return { initialized: result.applied, plan: result.plan, secrets: stored.changes };
};

const base64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const quoted = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

/**
 * The app container's Shell runtime, as the app host derives it for its children (scripts/zerops/app-host.mts
 * derivedEnvironment): the public origin, the Shell's auth secret from the owner secrets and the loopback composition.
 */
export const REMOTE_PREAMBLE = [
  'set -eu',
  'umask 077',
  `cd ${REMOTE_APP_ROOT}`,
  'export NODE_ENV=production ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage',
  'export BETTER_AUTH_URL="$ONTOS_PUBLIC_ORIGIN" BETTER_AUTH_TRUSTED_ORIGINS="$ONTOS_PUBLIC_ORIGIN" ONTOS_PUBLIC_URL="$ONTOS_PUBLIC_ORIGIN"',
  'export ONTOS_GATEWAY_ISSUER="$ONTOS_PUBLIC_ORIGIN" ONTOS_OAUTH_ISSUER="$ONTOS_PUBLIC_ORIGIN/shell-super-app-api/oauth"',
  `export ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL=${REMOTE_COMPOSITION_URL}`,
  `BETTER_AUTH_SECRET="$(node -e 'process.stdout.write(JSON.parse(process.env.ONTOS_OWNER_SECRETS_JSON)["shell-super-app"].BETTER_AUTH_SECRET)')"`,
  'export BETTER_AUTH_SECRET',
  'private="$(mktemp -d /tmp/ontos-stable-bootstrap.XXXXXX)"',
  'trap \'rm -rf "$private"\' EXIT',
];

/** Writes `text` to a private file on the container from inside the script; the content never reaches an argument. */
const remoteFile = (name, text) => `printf %s ${quoted(base64(text))} | base64 -d >"$private/${name}"`;

const ACCOUNTS_DRY_RUN = 'node scripts/bootstrap-stage-accounts.mts';
const ACCOUNTS_COMMIT = 'node scripts/bootstrap-stage-accounts.mts --commit';

/** The native accounts bootstrap on the app container: the private accounts file, then the given runs of it. */
const accountsRuns = (accounts, commands) =>
  [
    ...REMOTE_PREAMBLE,
    remoteFile('accounts.json', JSON.stringify(accounts)),
    'cd apps/shell-super-app',
    'export ONTOS_STAGE_ACCOUNTS_FILE="$private/accounts.json"',
    ...commands,
  ].join('\n');

/** The native accounts bootstrap: dry run, then (apply) commit and the verifying dry run. */
export const accountsScript = (accounts, apply) =>
  accountsRuns(accounts, [ACCOUNTS_DRY_RUN, ...(apply ? [ACCOUNTS_COMMIT, ACCOUNTS_DRY_RUN] : [])]);

/** One run of the native accounts bootstrap: `dry-run` writes nothing, `commit` reconciles the file. */
export const accountsRunScript = (accounts, run) => {
  if (run !== 'dry-run' && run !== 'commit') fail(`unknown accounts run ${run}`);
  return accountsRuns(accounts, [run === 'commit' ? ACCOUNTS_COMMIT : ACCOUNTS_DRY_RUN]);
};

/** One tenant's module activation as its owner (activate-tenant-modules.mts). */
export const modulesScript = ({ email, moduleKeys, password, tenantId }, apply) =>
  [
    ...REMOTE_PREAMBLE,
    `export ONTOS_AGENT_SETUP_EMAIL=${quoted(email)}`,
    `ONTOS_AGENT_SETUP_PASSWORD="$(printf %s ${quoted(base64(password))} | base64 -d)"`,
    'export ONTOS_AGENT_SETUP_PASSWORD',
    `node scripts/activate-tenant-modules.mts --tenant-id ${tenantId} --modules ${moduleKeys.join(',')} --mode ${apply ? 'apply' : 'plan'}`,
  ].join('\n');

/** The storefront workload registrations: dry run, apply with its own fingerprint, verify. */
export const workloadsScript = (registrations, apply) =>
  [
    ...REMOTE_PREAMBLE,
    remoteFile('workloads.json', JSON.stringify(registrations)),
    // Redirected, not piped through tee: a failed dry run stops the script with its own status.
    'node scripts/demo/register-stage-workloads.mts --registrations "$private/workloads.json" --mode dry-run >"$private/plan.txt"',
    'cat "$private/plan.txt"',
    ...(apply
      ? [
          `fingerprint="$(sed -n "s/.*fingerprint: '\\([0-9a-f]\\{64\\}\\)'.*/\\1/p" "$private/plan.txt")"`,
          'test -n "$fingerprint" || { echo "register-stage-workloads printed no plan fingerprint" >&2; exit 1; }',
          'node scripts/demo/register-stage-workloads.mts --registrations "$private/workloads.json" --mode apply --reviewed-plan-sha256 "$fingerprint"',
          'node scripts/demo/register-stage-workloads.mts --registrations "$private/workloads.json" --mode verify',
        ]
      : []),
  ].join('\n');

/**
 * `ssh app.zerops` over the project VPN (the full name: a runner may lack the VPN's search domain); the script (with
 * its secrets) is ssh's stdin, its output goes to this stderr. The runner has no SSH identity of its own, so each
 * call presents a fresh throwaway key. The script is POSIX sh: the container's Alpine image guarantees `sh`, not
 * bash. With `capture`, the script's stdout is also returned, for a plan check. With `withhold`, nothing reaches this
 * stderr: the exit status, stdout and stderr are returned, failed or not, for a caller that prints into a public log
 * only what it has read (outbox-dead-delivery.mjs).
 */
export const runRemote = (script, { capture = false, run = spawnSync, withhold = false } = {}) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-stable-ssh-'));
  try {
    const identity = path.join(directory, 'id_ed25519');
    const keygen = run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'ontos-stable-bootstrap', '-f', identity], {
      stdio: 'ignore',
    });
    if (keygen.error || keygen.status !== 0) fail('ssh-keygen could not create the runner key');
    const result = run(
      'ssh',
      [
        '-o', 'BatchMode=yes',
        '-o', 'IdentitiesOnly=yes',
        '-i', identity,
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', `UserKnownHostsFile=${path.join(directory, 'known_hosts')}`,
        '-o', 'ConnectTimeout=30',
        '-o', 'ServerAliveInterval=30',
        'app.zerops',
        'sh -l -s',
      ],
      {
        encoding: 'utf8',
        input: script,
        maxBuffer: 64 * 1024 * 1024,
        stdio: withhold ? 'pipe' : ['pipe', capture ? 'pipe' : 2, 2],
      },
    );
    if (withhold) {
      if (result.error) fail('ssh could not be started');
      return { status: result.status, stderr: result.stderr ?? '', stdout: result.stdout ?? '' };
    }
    if (capture && typeof result.stdout === 'string') process.stderr.write(result.stdout);
    if (result.error || result.status !== 0) fail('a step on the app container failed (its output is above)');
    return capture ? result.stdout : undefined;
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

/**
 * Storefront keys through the Shell, kept in Zerops: a key the service already holds is written to the private keys
 * directory first, so bootstrap.mjs reuses its principal and key; a newly issued key goes straight to the service.
 * Keys issued before a later failure are stored too, so a rerun finds them instead of refusing the unstored keys.
 */
export const ensureStorefrontSecrets = async ({ apply, bundle, config, keysDir, log, shellClient, store }) => {
  const storefronts = bundle.spec.tenants.flatMap(({ storefronts }) => storefronts);
  const keyFile = (storefront) => path.join(keysDir, `${config.projectId}-${storefront.storefrontAppId}.key`);
  const held = new Map();
  for (const storefront of storefronts) {
    const variable = STOREFRONT_KEY_VARIABLES[storefront.service];
    const entries = (await store.list(config.services[storefront.service])).filter(({ key }) => key === variable);
    if (entries.length > 1) fail(`${storefront.service} holds ${variable} twice; resolve it explicitly`);
    if (entries.length === 1) {
      writeFileSync(keyFile(storefront), entries[0].content, { flag: 'wx', mode: 0o600 });
      held.set(storefront.storefrontAppId, true);
    }
  }
  try {
    return await ensureStorefrontKeys({
      accountsFile: bundle.accounts,
      apply,
      client: shellClient,
      keysDir,
      log,
      passwords: bundle.passwords,
      spec: bundle.spec,
      stable: config,
    });
  } finally {
    for (const storefront of storefronts) {
      if (held.get(storefront.storefrontAppId) || !existsSync(keyFile(storefront))) continue;
      const variable = STOREFRONT_KEY_VARIABLES[storefront.service];
      await store.create(config.services[storefront.service], variable, readFileSync(keyFile(storefront), 'utf8'));
      log(`stored ${storefront.service}.${variable} (value withheld)`);
    }
  }
};

/** seed-tax-baseline.mts --json, run in the app workspace as the tenant's owner; returns its parsed run. */
export const runTaxBaseline = ({ email, mode, password, reviewed, shellUrl, tenantId }, { run = spawnSync } = {}) => {
  const args = ['scripts/demo/seed-tax-baseline.mts', '--mode', mode, '--json', '--wait-seconds', '600'];
  if (mode !== 'dry-run') args.push('--companies-expected', '1');
  if (reviewed !== undefined) args.push('--reviewed-plan-sha256', reviewed);
  const result = run(process.execPath, args, {
    cwd: APP_ROOT,
    encoding: 'utf8',
    env: {
      ONTOS_DEMO_SEED_EMAIL: email,
      ONTOS_DEMO_SEED_PASSWORD: password,
      ONTOS_DEMO_SEED_TENANT_ID: tenantId,
      ONTOS_DEMO_SEED_URL: shellUrl,
      PATH: process.env.PATH,
    },
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 2],
  });
  if (result.error || result.status !== 0) fail(`VAT baseline ${mode} failed for tenant ${tenantId}`);
  const line = result.stdout.trim().split('\n').findLast((entry) => entry.startsWith('{'));
  try {
    return JSON.parse(line ?? result.stdout);
  } catch {
    return fail(`VAT baseline ${mode} printed no JSON result`);
  }
};

/** A stable UUID (version 8 layout) for a seeded record, from its tenant and key; reruns address the same record. */
export const seededId = (tenantId, key) => {
  const hex = createHash('sha256').update(`ontos.stable.sales-data:${tenantId}:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** The synthetic ŠroubShop range: fictional fasteners, net CZK prices, nothing taken from a customer. */
export const SALES_PRODUCTS = Object.freeze([
  ['SROUB-M6-20', 'Šroub s šestihrannou hlavou M6×20, pozinkovaný', 'Šrouby › Metrické', 290],
  ['SROUB-M8-30', 'Šroub s šestihrannou hlavou M8×30, pozinkovaný', 'Šrouby › Metrické', 450],
  ['SROUB-M10-40', 'Šroub s šestihrannou hlavou M10×40, nerez A2', 'Šrouby › Metrické', 1290],
  ['VRUT-4X40', 'Vrut do dřeva 4×40, žlutý zinek', 'Vruty › Do dřeva', 120],
  ['VRUT-5X60', 'Vrut do dřeva 5×60, žlutý zinek', 'Vruty › Do dřeva', 190],
  ['MATICE-M8', 'Matice šestihranná M8, pozinkovaná', 'Matice › Šestihranné', 90],
  ['PODLOZKA-M8', 'Podložka plochá M8, pozinkovaná', 'Podložky › Ploché', 40],
  ['HMOZDINKA-8', 'Hmoždinka nylonová 8×40', 'Kotvení › Hmoždinky', 60],
].map(([sku, name, category, priceMinor]) => Object.freeze({ category, name, priceMinor, sku })));

/**
 * Runs in the app workspace (its schemas and seed client): the sales data of one tenant over the public Shell, as its
 * owner, with only governed reads and Actions. stdin: JSON input with the password; stdout: one JSON report line.
 * Each step reads first and writes only what is missing, so a rerun changes nothing.
 */
export const SALES_DATA_LAUNCHER = `
import { Cause, DateTime, Duration, Effect, Exit, Redacted, Schedule, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { connectSeedClient, DemoSeedError, ownerAction } from './scripts/demo/seed-client.mts';
import { AssociateStorefrontPayloadSchema, CreateMarketPayloadSchema, CreateMarketResultSchema, StorefrontAssociationResultSchema } from './verticals/commerce-market-catalog/shared/action-contracts.ts';
import { CurrentMarketCatalogRequestSchema, CurrentMarketCatalogResponseSchema } from './verticals/commerce-market-catalog/shared/apis/current-market-catalog.ts';
import { ApplyCommandPayloadSchema, ApplyCommandResultSchema } from './verticals/merchandise/shared/actions/apply-command.ts';
import { ManageMarketsPayloadSchema } from './verticals/merchandise/shared/actions/manage-markets.ts';
import { RecordsRequestSchema, RecordsResponseSchema } from './verticals/merchandise/shared/apis/records.ts';
import { RegisterStorefrontApplicationPayloadSchema, RegisterStorefrontApplicationResultSchema } from './verticals/storefront-registry/shared/actions/register-storefront-application.ts';
import { StorefrontApplicationsRequestSchema, StorefrontApplicationsResponseSchema } from './verticals/storefront-registry/shared/apis/storefront-applications.ts';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const enc = Schema.toEncoded;
const effectiveFrom = '2026-01-01T00:00:00.000Z';
const provenance = { kind: 'CONFIGURATION_ACTION', reference: 'ontos-stable-sales-data:v1' };
const sellerRef = { moduleId: 'core.identity', resourceId: input.legalEntityId, resourceType: 'core.identity.legal-entity', tenantId: input.tenantId };
const marketRef = { moduleId: 'commerce.market-catalog', resourceId: input.marketId, resourceType: 'commerce.market-catalog.market', tenantId: input.tenantId };
const manageMarkets = ownerAction('manage-markets', enc(ManageMarketsPayloadSchema));
const report = [];
const program = Effect.gen(function* () {
  const client = yield* Effect.acquireRelease(
    connectSeedClient({ legalEntityId: input.legalEntityId, shellUrl: input.shellUrl, tenantId: input.tenantId }, input.email, Redacted.make(input.password)),
    (session) => session.signOut.pipe(Effect.ignore),
  );
  const now = DateTime.formatIso(yield* DateTime.now);
  const records = (view) => client.call('merchandise', '/reads/records', enc(RecordsRequestSchema), { view }, enc(RecordsResponseSchema));
  const catalog = () => client.call('commerce-market-catalog', '/reads/current-market-catalog', enc(CurrentMarketCatalogRequestSchema), { at: now }, enc(CurrentMarketCatalogResponseSchema));
  const { applications } = yield* client.call('storefront-registry', '/reads/storefront-applications', enc(StorefrontApplicationsRequestSchema), { at: now }, enc(StorefrontApplicationsResponseSchema));
  if (!applications.some(({ storefrontAppId }) => storefrontAppId === input.storefrontAppId)) {
    report.push('register ' + input.storefrontAppId);
    if (input.apply) {
      yield* client.call('storefront-registry', '/storefront-registry/actions/register-storefront-application', enc(RegisterStorefrontApplicationPayloadSchema), {
        allowedChannels: ['B2C'], allowedOrigins: [], effectiveInterval: { effectiveFrom }, lifecycle: 'ACTIVE', reason: 'Stable sales environment storefront', storefrontAppId: input.storefrontAppId,
      }, enc(RegisterStorefrontApplicationResultSchema), true);
    }
  }
  let markets = yield* catalog();
  if (!markets.markets.some(({ marketRef: ref }) => ref.resourceId === input.marketId)) {
    report.push('create market ' + input.market.code);
    if (input.apply) {
      yield* client.call('commerce-market-catalog', '/commerce-market-catalog/actions/create-market', enc(CreateMarketPayloadSchema), {
        channels: ['B2C'], effectivePeriod: { startsAt: effectiveFrom }, jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }], lifecycle: 'ACTIVE',
        marketCode: input.market.code, marketId: input.marketId, purpose: input.market.purpose, reason: 'Stable sales environment market',
        sellingLegalEntityRef: sellerRef, supportedLocales: input.market.locales,
      }, enc(CreateMarketResultSchema), true);
      markets = yield* catalog();
    }
  }
  const definition = markets.markets.find(({ marketRef: ref }) => ref.resourceId === input.marketId);
  if (!markets.associations.some(({ marketRef: ref, storefrontRef }) => ref.resourceId === input.marketId && storefrontRef.appId === input.storefrontAppId)) {
    report.push('associate ' + input.market.code + ' with ' + input.storefrontAppId);
    if (input.apply && definition !== undefined) {
      // A new Market joins its company scope through the containment worker; the association waits for it.
      yield* client.call('commerce-market-catalog', '/commerce-market-catalog/actions/associate-storefront', enc(AssociateStorefrontPayloadSchema), {
        associationId: input.associationId, channel: 'B2C', effectivePeriod: { startsAt: effectiveFrom },
        expectedMarketDefinitionRevisionRef: definition.definitionRevisionRef, marketRef, provenance,
        reason: 'Stable sales environment association', sellingLegalEntityRef: sellerRef,
        storefrontRef: { appId: input.storefrontAppId, tenantId: input.tenantId },
      }, enc(StorefrontAssociationResultSchema), true).pipe(
        Effect.retry({ schedule: Schedule.spaced(Duration.seconds(3)), times: 40, while: (failure) => Schema.is(DemoSeedError)(failure) && / HTTP 403 /u.test(failure.reason) }),
      );
    }
  }
  const configured = (yield* records({ limit: 0, markets: true, summary: true })).markets ?? [];
  if (!configured.some(({ marketId }) => marketId === input.marketId)) {
    report.push('configure ' + input.market.code + ' WHOLE_CATALOGUE CZK');
    if (input.apply) {
      const { revision } = yield* records({ limit: 0, summary: true });
      yield* client.apply('merchandise', manageMarkets, {
        _tag: 'ConfigureMarket', currency: 'CZK', exchangeRate: '1', marketCode: input.market.code, marketId: input.marketId,
        offerMode: 'WHOLE_CATALOGUE', roundingMinor: 100,
      }, revision);
    }
  }
  const listed = (yield* records({ limit: 250, productSort: 'sku', summary: true })).products;
  for (const product of input.products) {
    if (listed.some(({ sku }) => sku.trim().toLowerCase() === product.sku.toLowerCase())) continue;
    report.push('create product ' + product.sku);
    if (!input.apply) continue;
    const { revision } = yield* records({ limit: 0, summary: true });
    yield* client.call('merchandise', '/merchandise/actions/apply-command', enc(ApplyCommandPayloadSchema), {
      command: {
        _tag: 'CreateProduct', active: true, category: product.category, description: 'Ukázkový produkt stabilního prodejního prostředí.',
        lowStockThreshold: 0, name: product.name, priceMinor: product.priceMinor, published: true, sku: product.sku,
        stockTracked: false, taxClassificationCode: 'cz.vat.standard', unit: 'ks',
      },
      expectedRevision: revision,
    }, enc(ApplyCommandResultSchema), true);
  }
  return report;
});
const exit = await Effect.runPromiseExit(program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)));
if (Exit.isSuccess(exit)) {
  process.stdout.write(JSON.stringify({ pending: exit.value }) + '\\n');
} else {
  const failure = Cause.squash(exit.cause);
  process.stderr.write((Schema.is(DemoSeedError)(failure) ? failure.reason : 'the sales data step failed (' + (failure?._tag ?? 'unknown') + ')') + '\\n');
  process.exitCode = 1;
}
`;

/**
 * The input of one storefront tenant's sales setup: its storefront, one Czech B2C market in the locales its storefront
 * app serves, and the synthetic products only for a `salesData` tenant (AKROS takes its catalogue from Symmy).
 */
export const salesDataInput = ({ apply, bundle, config, slug }) => {
  const tenant = bundle.spec.tenants.find((entry) => entry.slug === slug);
  const [storefront] = tenant.storefronts;
  const written = bundle.accounts.tenants.find((entry) => entry.slug === slug);
  const owner = written.accounts.find(({ grants }) => grants.owner);
  const code = `${slug.toUpperCase().replaceAll('-', '')}-CZ`;
  return {
    apply,
    associationId: seededId(written.tenantId, `association:${code}:${storefront.storefrontAppId}`),
    email: owner.email,
    legalEntityId: written.legalEntity.legalEntityId,
    market: { code, locales: STOREFRONT_MARKET_LOCALES[storefront.service], purpose: `Maloobchodní prodej v Česku (${tenant.displayName})` },
    marketId: seededId(written.tenantId, `market:${code}`),
    password: bundle.passwords.get(owner.email.toLowerCase()),
    products: bundle.salesData.includes(slug) ? SALES_PRODUCTS : [],
    shellUrl: config.origins.shell,
    storefrontAppId: storefront.storefrontAppId,
    tenantId: written.tenantId,
  };
};

export const runSalesData = (input, { run = spawnSync } = {}) => {
  const result = run(process.execPath, ['--input-type=module', '--no-warnings', '-e', SALES_DATA_LAUNCHER], {
    cwd: APP_ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    input: JSON.stringify(input),
    stdio: ['pipe', 'pipe', 2],
  });
  if (result.error || result.status !== 0) fail(`sales setup of storefront ${input.storefrontAppId} failed`);
  try {
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  } catch {
    return fail(`sales setup of storefront ${input.storefrontAppId} printed no result`);
  }
};

/**
 * The Commerce portal's service principal in each tenant (scripts/demo/commerce-portal.mts) and its one workload: it is
 * the external identity provider's workload, never a storefront client (the Shell keeps a Principal that ever held
 * `commerce.storefront-client` token-only and refuses its key on every external identity endpoint).
 */
export const COMMERCE_PORTAL_PRINCIPAL = 'commerce-identity-provider';
export const COMMERCE_PORTAL_WORKLOADS = Object.freeze(['core.identity-provider']);
const OWNER_SECRETS = 'ONTOS_OWNER_SECRETS_JSON';

/**
 * Runs in the app workspace: the Shell's external identity deployment and Commerce's verification grants for the
 * given portal workloads, exactly as scripts/demo/commerce-portal.mts derives them. stdin: the workloads; stdout: JSON.
 */
export const PORTAL_DEPLOYMENT_LAUNCHER = `
import { commercePortalExternalIdentityDeployment, commercePortalVerificationWorkloadGrants } from './scripts/demo/commerce-portal-deployment.mts';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const deployment = commercePortalExternalIdentityDeployment(JSON.parse(Buffer.concat(chunks).toString('utf8')));
process.stdout.write(JSON.stringify({ deployment, verification: commercePortalVerificationWorkloadGrants(deployment) }) + '\\n');
`;

export const runPortalDeployment = (workloads, { run = spawnSync } = {}) => {
  const result = run(process.execPath, ['--input-type=module', '--no-warnings', '-e', PORTAL_DEPLOYMENT_LAUNCHER], {
    cwd: APP_ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    input: JSON.stringify(workloads),
    stdio: ['pipe', 'pipe', 2],
  });
  if (result.error || result.status !== 0) fail('the Commerce portal identity deployment could not be derived');
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
};

/** The app's stored owner secrets, parsed; exactly one entry must exist (before-app stored it). */
export const readOwnerSecrets = async (store, config) => {
  const entries = (await store.list(config.services.app)).filter(({ key }) => key === OWNER_SECRETS);
  if (entries.length !== 1) fail(`app must hold ${OWNER_SECRETS} exactly once; run before-app first`);
  try {
    return JSON.parse(entries[0].content);
  } catch {
    return fail(`app ${OWNER_SECRETS} is not JSON`);
  }
};

/** The tenant credentials stored in COMMERCE_TENANT_CREDENTIALS; a malformed value is refused, never guessed. */
const parseTenantCredentials = (text) => {
  if (text === undefined) return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return fail('COMMERCE_TENANT_CREDENTIALS of the app is not JSON');
  }
  if (!isRecord(value)) fail('COMMERCE_TENANT_CREDENTIALS of the app must be an object of tenant credentials');
  return value;
};

/** One tenant's stored key pair, or undefined; a malformed entry is refused, never guessed. */
const storedCredentialOf = (credentials, tenantId, slug) => {
  const entry = credentials[tenantId];
  if (entry === undefined) return undefined;
  if (
    !isRecord(entry) ||
    typeof entry.coreIdentityApiKey !== 'string' ||
    entry.coreIdentityApiKey.length === 0 ||
    typeof entry.gatewayApiKey !== 'string' ||
    entry.gatewayApiKey.length === 0
  ) {
    return fail(`COMMERCE_TENANT_CREDENTIALS entry of ${slug} is not a core identity and gateway key pair`);
  }
  return entry;
};

/**
 * Whether the stored key pair is this managed key. The Shell's list names only the key's first characters (`start`)
 * and one key serves as both fields; a key without a prefix is never taken as a match.
 */
const storedIsKey = (stored, key) =>
  typeof key?.start === 'string' &&
  key.start.length > 0 &&
  stored.coreIdentityApiKey.startsWith(key.start) &&
  stored.gatewayApiKey.startsWith(key.start);

/**
 * A new portal key replacing a legacy one is named after it (the Shell lists key names, up to 32 characters), so the
 * legacy key stays known once the credentials hold the new one: a run cut off before the revocation finishes it.
 */
const REPLACES_KEY_PREFIX = 'portal-replaces-';
const replacedKeyName = (legacyKey) =>
  legacyKey === undefined
    ? COMMERCE_PORTAL_PRINCIPAL
    : `${REPLACES_KEY_PREFIX}${legacyKey.start}`.length <= 32
      ? `${REPLACES_KEY_PREFIX}${legacyKey.start}`
      : fail('the legacy portal key has a longer prefix than a key name can record');
const replacedStart = (key) =>
  typeof key.name === 'string' && key.name.startsWith(REPLACES_KEY_PREFIX) ? key.name.slice(REPLACES_KEY_PREFIX.length) : undefined;

/**
 * Each storefront tenant's Commerce portal principal and managed key, issued natively through the Shell as the tenant
 * owner. One key serves as both the Core identity and the gateway key (commerce-portal.mts). A key already in the
 * app's COMMERCE_TENANT_CREDENTIALS is kept; a principal with a key that is not stored there, or another key than the
 * stored one, is refused, because rotating it is a deliberate act. A tenant set up by an earlier release or by the demo
 * seed stores the key of another service principal, whatever that principal is named (`commerce-portal`,
 * `<tenant>-commerce-portal`, `Commerce · zákaznický portál`): the principal whose key the stored credential is, is the
 * portal that is replaced. The tenant gets the new principal and key in its place, and the old principal is returned in
 * `retired` for retireLegacyPortals. Stored credentials that no listed key is are dead and are replaced without a
 * revocation. Each new key is handed to `persist` with the whole map before the next tenant, so a
 * failure never leaves an issued key unstored. Returns the credentials map, the portal workloads and whether anything
 * is left to apply.
 */
export const ensureCommercePortal = async ({ resume = false, activating = false, bundle, config, log, persist, shellClient, store }) => {
  const owners = await readOwnerSecrets(store, config);
  const credentials = parseTenantCredentials(
    owners['commerce-customer-context']?.COMMERCE_TENANT_CREDENTIALS,
  );
  const workloads = [];
  const retired = [];
  let changed = false;
  for (const tenant of bundle.spec.tenants.filter(({ storefronts }) => storefronts.length > 0)) {
    const written = bundle.accounts.tenants.find(({ slug }) => slug === tenant.slug);
    const owner = written.accounts.find(({ grants }) => grants.owner);
    const cookie = await shellClient.signIn(owner.email, bundle.passwords.get(owner.email.toLowerCase()));
    const managed = await shellClient.listManaged(cookie);
    const found = managed.filter(({ displayName }) => displayName === COMMERCE_PORTAL_PRINCIPAL);
    if (found.length > 1) fail(`tenant ${tenant.slug} has ${found.length} principals named ${COMMERCE_PORTAL_PRINCIPAL}`);
    if (found[0] !== undefined && (found[0].kind !== 'service' || found[0].principalStatus !== 'active')) {
      fail(`${COMMERCE_PORTAL_PRINCIPAL} of ${tenant.slug} is not an active service principal`);
    }
    const current = found[0]?.key ?? null;
    const stored = storedCredentialOf(credentials, written.tenantId, tenant.slug);
    if ((resume || activating) && (current?.bindingStatus !== 'active' || !stored || !storedIsKey(stored, current) ||
      stored.coreIdentityApiKey !== stored.gatewayApiKey)) {
      fail(`resume requires an existing matching portal credential for ${tenant.slug}; repair or rotate it separately`);
    }
    if (current !== null && stored === undefined) {
      fail(`${COMMERCE_PORTAL_PRINCIPAL} of ${tenant.slug} has a key that COMMERCE_TENANT_CREDENTIALS lacks; rotate it deliberately`);
    }
    if (current !== null && !storedIsKey(stored, current)) {
      fail(`COMMERCE_TENANT_CREDENTIALS holds another key of ${tenant.slug} than ${COMMERCE_PORTAL_PRINCIPAL}'s; rotate it deliberately`);
    }
    // The portal this one replaces: the principal whose key the tenant's stored credential is, or, once the new key is
    // stored, the one its name records (a cut-off run still revokes it).
    const replaced = current === null ? undefined : replacedStart(current);
    const legacy = managed.filter(
      ({ key, principalId }) =>
        key !== null &&
        key !== undefined &&
        principalId !== found[0]?.principalId &&
        (current === null ? stored !== undefined && storedIsKey(stored, key) : replaced !== undefined && key.start === replaced),
    );
    if (resume && legacy.length) fail(`resume cannot retire a legacy portal key for ${tenant.slug}; rotate it separately`);
    // Stored credentials that no listed key is are dead (the Shell lists every active and disabled key): a fresh key
    // replaces them. Only a key the Shell names no prefix for could still be that credential, and is never guessed at.
    if (current === null && stored !== undefined && legacy.length === 0) {
      if (managed.some(({ key }) => key !== null && key !== undefined && !(typeof key.start === 'string' && key.start.length > 0))) {
        fail(`COMMERCE_TENANT_CREDENTIALS holds ${tenant.slug}, and the Shell names no key prefix to tell whether one of its keys is it; rotate it deliberately`);
      }
      log(`COMMERCE_TENANT_CREDENTIALS of ${tenant.slug} holds a key no principal lists; replacing it`);
    }
    if (legacy.length > 1) fail(`the portal key of ${tenant.slug} matches ${legacy.length} managed keys; rotate it deliberately`);
    if (legacy[0] !== undefined && (legacy[0].kind !== 'service' || legacy[0].principalStatus !== 'active')) {
      fail(`the portal key of ${tenant.slug} is the key of a principal that is not an active service principal; rotate it deliberately`);
    }
    const principalId =
      found[0]?.principalId ??
      (await shellClient.createServicePrincipal(
        cookie,
        COMMERCE_PORTAL_PRINCIPAL,
        `stable-${COMMERCE_PORTAL_PRINCIPAL}-${config.projectId}-${written.tenantId}`,
      ));
    if (current === null) {
      const key = await shellClient.issueManagedKey(cookie, principalId, replacedKeyName(legacy[0]?.key));
      credentials[written.tenantId] = { coreIdentityApiKey: key, gatewayApiKey: key };
      await persist(credentials);
      changed = true;
      log(
        legacy[0] === undefined
          ? `issued the Commerce portal key of ${tenant.slug} (value withheld)`
          : `replaced the key of ${legacy[0].displayName ?? legacy[0].principalId} of ${tenant.slug} with ${COMMERCE_PORTAL_PRINCIPAL}'s (value withheld)`,
      );
    }
    retired.push(...legacy.map((principal) => ({ cookie, principal, slug: tenant.slug })));
    // A channel token names the client, not the portal key holder. Bind only the AKROS
    // client provisioned by storefront-access and still held by this tenant's service.
    const channelPrincipalIds = [];
    if (tenant.storefronts.some(({ service }) => service === 'storefront')) {
      const entries = await store.list(config.services.storefront);
      const variable = 'ONTOS_STOREFRONT_CLIENT_ID';
      const name = 'akros-storefront-client';
      const ids = entries.filter((/** @type {{ key: string }} */ { key }) => key === variable);
      if (ids.length > 0) {
        const client = managed.find((item) => item.principalId === ids[0].content);
        if (ids.length !== 1 || client?.displayName !== name || client.kind !== 'service' || client.principalStatus !== 'active' || client.key?.bindingStatus !== 'active') {
          fail(`${variable} does not identify the active ${name} service of ${tenant.slug}`);
        }
        channelPrincipalIds.push(client.principalId);
      }
    }
    workloads.push({
      ...(channelPrincipalIds.length ? { channelPrincipalIds } : {}),
      apiKeyName: COMMERCE_PORTAL_PRINCIPAL,
      displayName: COMMERCE_PORTAL_PRINCIPAL,
      legalEntityId: written.legalEntity.legalEntityId,
      principalId,
      tenantId: written.tenantId,
    });
  }
  return { changed: changed || retired.length > 0, credentials, retired, workloads };
};

/** The Principal the Shell asks as before Privacy may relay an AKROS customer to Customer Context (ADR-0035). */
export const CONSENT_RELAY_PRINCIPAL = 'commerce-consent-relay';

/**
 * The AKROS tenant's consent relay: a service Principal with one managed key, no workload and no other grant. Its grant
 * lets signed-in customers read and change their own Consent (docs/runbooks/commerce-storefront-client-credentials.md,
 * "Own Consent"). Nobody presents the key, so its value is discarded. Only a release that may write (`provision`)
 * creates the Principal. An existing one without an active key was switched off by an operator, or its creation was cut
 * off: it stays off, because issuing a key here would undo the operator's decision. Returns the portal workloads with
 * the relay named where it is on.
 *
 * @typedef {{ key?: { bindingStatus: string } | null; displayName: string; kind: string; principalId: string; principalStatus: string }} ManagedPrincipal
 * @typedef {{ consentRelayPrincipalId?: string; principalId: string; tenantId: string }} PortalWorkload
 * @typedef {{ slug: string; storefronts: { service: string }[] }} SpecTenant
 * @typedef {{ accounts: { email: string; grants: { owner?: boolean } }[]; slug: string; tenantId: string }} WrittenTenant
 * @param {{
 *   bundle: { accounts: { tenants: WrittenTenant[] }; passwords: Map<string, string>; spec: { tenants: SpecTenant[] } };
 *   config: { projectId: string };
 *   log: (line: string) => void;
 *   provision: boolean;
 *   shellClient: {
 *     createServicePrincipal: (cookie: string, name: string, idempotencyKey: string) => Promise<string>;
 *     issueManagedKey: (cookie: string, principalId: string, name: string) => Promise<unknown>;
 *     listManaged: (cookie: string) => Promise<ManagedPrincipal[]>;
 *     signIn: (email: string, password: string | undefined) => Promise<string>;
 *   };
 *   workloads: PortalWorkload[];
 * }} input
 */
export const ensureConsentRelay = async ({ bundle, config, log, provision, shellClient, workloads }) => {
  const tenant = bundle.spec.tenants.find(({ storefronts }) => storefronts.some(({ service }) => service === 'storefront'));
  if (tenant === undefined) return workloads;
  const written = bundle.accounts.tenants.find(({ slug }) => slug === tenant.slug);
  const owner = written?.accounts.find(({ grants }) => grants.owner === true);
  if (written === undefined || owner === undefined) return fail(`tenant ${tenant.slug} has no owner account`);
  const cookie = await shellClient.signIn(owner.email, bundle.passwords.get(owner.email.toLowerCase()));
  const found = (await shellClient.listManaged(cookie)).filter(({ displayName }) => displayName === CONSENT_RELAY_PRINCIPAL);
  // The Shell lists one row per active or disabled key, so a replaced key gives the same Principal a second row.
  const principals = new Set(found.map((row) => row.principalId)).size;
  if (principals > 1) fail(`tenant ${tenant.slug} has ${principals} principals named ${CONSENT_RELAY_PRINCIPAL}`);
  const existing = found.find(({ key }) => key?.bindingStatus === 'active') ?? found[0];
  let principalId = existing?.principalId;
  if (existing === undefined) {
    if (!provision) return workloads;
    principalId = await shellClient.createServicePrincipal(
      cookie,
      CONSENT_RELAY_PRINCIPAL,
      `stable-${CONSENT_RELAY_PRINCIPAL}-${config.projectId}-${written.tenantId}`,
    );
    await shellClient.issueManagedKey(cookie, principalId, CONSENT_RELAY_PRINCIPAL);
    log(`created ${CONSENT_RELAY_PRINCIPAL} of ${tenant.slug} (key value discarded)`);
  } else if (existing.kind !== 'service' || existing.principalStatus !== 'active' || existing.key?.bindingStatus !== 'active') {
    log(`::warning::${CONSENT_RELAY_PRINCIPAL} of ${tenant.slug} has no active key, so customers cannot read or change their own consents. Issue it a key to switch them on.`);
    return workloads;
  }
  return workloads.map((workload) =>
    workload.tenantId === written.tenantId ? { ...workload, consentRelayPrincipalId: principalId } : workload,
  );
};

/**
 * Revokes the keys of the legacy portal principals ensureCommercePortal replaced. It runs only once the app runs the
 * new key, and it is the last step.
 */
export const retireLegacyPortals = async ({ log, retired, shellClient }) => {
  for (const { cookie, principal, slug } of retired) {
    const { authBindingId, bindingStatus } = principal.key;
    if (
      typeof authBindingId !== 'string' ||
      authBindingId.length === 0 ||
      (bindingStatus !== 'active' && bindingStatus !== 'disabled')
    ) {
      fail(`the key of the legacy portal principal of ${slug} is not an active or disabled managed key`);
    }
    await shellClient.revokeManagedKey(cookie, {
      authBindingId,
      expectedStatus: bindingStatus,
      principalId: principal.principalId,
      reason: `Legacy Commerce portal principal; ${COMMERCE_PORTAL_PRINCIPAL} replaces it`,
    });
    log(`revoked the key of the legacy portal principal of ${slug}`);
  }
};

/** The portal's owner secrets: tenant credentials and verification grants for Commerce, the deployment for the Shell. */
export const portalOwnerSecrets = (credentials, { deployment, verification }) => ({
  'commerce-customer-context': {
    COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS: JSON.stringify(verification),
    COMMERCE_TENANT_CREDENTIALS: JSON.stringify(credentials),
  },
  'shell-super-app': { ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT: JSON.stringify(deployment) },
});

/** Adds each portal principal's workloads to its tenant's registrations. */
export const withPortalWorkloads = (registrations, workloads) => ({
  ...registrations,
  tenants: registrations.tenants.map((tenant) => ({
    ...tenant,
    workloads: [
      ...tenant.workloads,
      ...workloads
        .filter(({ tenantId }) => tenantId === tenant.tenantId)
        .flatMap(({ channelPrincipalIds = [], legalEntityId, principalId }) =>
          [principalId, ...channelPrincipalIds].flatMap((id) =>
            COMMERCE_PORTAL_WORKLOADS.map((workloadKey) => ({ legalEntityId, principalId: id, workloadKey })),
          ),
        ),
    ],
  })),
});

/**
 * Write-if-missing for the generated owner keys: proves the project, reads the app's stored owner secrets and adds only
 * the generated keys they lack. Names what it adds, never a value. Without `apply` it only reads.
 */
export const ensureOwnerKeys = async ({ apply, config, deps, log }) => {
  await deps.assertServices(config);
  const additions = missingOwnerKeys(await readOwnerSecrets(deps.store, config), generatedOwnerKeys());
  const added = Object.entries(additions).flatMap(([owner, values]) => Object.keys(values).map((key) => `${owner}.${key}`));
  if (added.length === 0) {
    log('owner keys: every generated key is stored');
    return { added, applied: false };
  }
  for (const name of added) log(`owner key ${name}: ${apply ? 'create' : 'missing, would create'} (value withheld)`);
  if (!apply) return { added, applied: false };
  // Merged per owner (secrets.mjs mergeOwnerSecrets): the additions hold only keys no owner stored, so nothing rotates.
  await deps.applySecrets({
    apply: true,
    bundle: { projectId: config.projectId, schemaVersion: 1, services: { app: { [OWNER_SECRETS]: JSON.stringify(additions) } } },
    confirmRotation: true,
    config,
  });
  return { added, applied: true };
};

// A deployed CLI predating the read-only flags must never get a chance to ignore them.
const verifyAccessCommands = (resume = false) => {
  const checksums = ['scripts/authorization-catalog-publish.mts', 'scripts/demo/erp-editor-grants.mts', ...(resume ? ['scripts/demo/register-stage-workloads.mts'] : [])].map((file) => {
    const source = readFileSync(new URL(`../../app/${file}`, import.meta.url));
    return `${createHash('sha256').update(source).digest('hex')}  ${file}`;
  });
  return [
    "sha256sum -c - >/dev/null <<'CHECKSUMS'",
    ...checksums,
    'CHECKSUMS',
  ];
};

const accessCheckCommands = () => {
  return [
    ...verifyAccessCommands(),
    "echo 'Protected catalog check (keep superseded)'",
    'protected=0',
    'node scripts/authorization-catalog-publish.mts --check --keep-superseded || protected=$?',
    "echo 'Reviewed candidate impact (check only)'",
    'candidate=0',
    'node scripts/authorization-catalog-publish.mts --check || candidate=$?',
    'if [ "$protected" -ne 0 ]; then exit "$protected"; fi',
    'if [ "$candidate" -ne 0 ]; then exit "$candidate"; fi',
    'node scripts/demo/erp-editor-grants.mts --dry-run',
  ];
};

// The deployed publisher alone decides whether this evidence matches the live transition.
export const catalogPublication = (review) => {
  if (!review) return 'node scripts/authorization-catalog-publish.mts --keep-superseded --application-live';
  let evidence;
  try {
    evidence = JSON.parse(review);
  } catch {
    fail('Invalid reviewed transition JSON');
  }
  const nonempty = (value) => typeof value === 'string' && value.trim() !== '';
  if (!nonempty(evidence?.approvedRevision) || !nonempty(evidence.predecessorDigest) ||
      !nonempty(evidence.successorDigest) || !Array.isArray(evidence.missingFromBuild) ||
      !evidence.missingFromBuild.length || !evidence.missingFromBuild.every(nonempty) || Object.keys(evidence).length !== 4) {
    fail('Invalid reviewed transition evidence');
  }
  return [
    `review="$(printf %s ${quoted(base64(review))} | base64 -d)"`,
    'node scripts/authorization-catalog-publish.mts --application-live --reviewed-transition "$review"',
  ].join('\n');
};

// Reviewed evidence authorizes catalog publication, not additional grant writes.
const verifyEditorGrants = [
  'grants="$(node scripts/demo/erp-editor-grants.mts --dry-run)"',
  'case "$grants" in',
  `  *'[erp-editor-grants] would '*) echo 'ERP editor grants require reconciliation; reviewed publication cannot apply them' >&2; exit 1 ;;`,
  `  *'[erp-editor-grants] dry run: nothing is written'*'[erp-editor-grants] done') ;;`,
  `  *) echo 'Incomplete ERP editor grant dry run' >&2; exit 1 ;;`,
  'esac',
];

/**
 * The access catalog step on the app container, with the container's own administrative database identity and the
 * app host's active composition. Applied: the publication (`--application-live`: every workload already runs this
 * release), then reconcile ERP editor grants (verify only for reviewed publication). Otherwise the publication check and the grants'
 * dry run; the check exits non-zero while the build still has to be published.
 */
export const accessReleaseScript = (apply, review) => {
  if (review && !apply) fail('Reviewed publication cannot run as a check');
  return [
    'set -eu',
    'umask 077',
    `cd ${REMOTE_APP_ROOT}`,
    'export NODE_ENV=production ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage',
    `export ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL=${REMOTE_COMPOSITION_URL}`,
    // Finite commands own their pools, as the app host runs its one-shot children (finiteProcessEnvironment).
    'export ONTOS_DATABASE_POOL_SHARED=false',
    ...(apply
      ? [catalogPublication(review), ...(review ? verifyEditorGrants : ['node scripts/demo/erp-editor-grants.mts'])]
      : accessCheckCommands()),
  ].join('\n');
};

/** Proves the project and that the app runs, then the access catalog step on the app container. */
export const publishAccessRelease = async ({ apply, config, deps, log, review }) => {
  const services = await deps.assertServices(config);
  if (services.app.status !== 'ACTIVE') fail('the app must be active before its access catalog is published');
  log(`access release: ${review ? 'publish reviewed catalog, then verify ERP editor grants' : apply ? 'publish the access catalog, then the ERP editor grants' : 'check only'}`);
  await deps.remote(accessReleaseScript(apply, review));
  return { applied: apply };
};

/**
 * The historical field path recording on the app container: one run per sales-stable release catalog. The catalog goes
 * in through a quoted heredoc, not an argument (an argument cannot exceed 128 KiB). The remote script prints only the
 * summary line, including outstanding releases even when nothing matched; it never prints the per-path lines or the
 * file itself, so nothing reaches the logs but the summary.
 */
export const accessHistoryScript = (catalogText, apply, resume = false) =>
  [
    'set -eu',
    'umask 077',
    `cd ${REMOTE_APP_ROOT}`,
    'export NODE_ENV=production ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage',
    `export ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL=${REMOTE_COMPOSITION_URL}`,
    // Finite commands own their pools, as the app host runs its one-shot children (finiteProcessEnvironment).
    'export ONTOS_DATABASE_POOL_SHARED=false',
    ...(apply && !resume ? [] : verifyAccessCommands(resume)),
    'private="$(mktemp -d /tmp/ontos-stable-bootstrap.XXXXXX)"',
    'trap \'rm -rf "$private"\' EXIT',
    'base64 -d >"$private/catalog.json" <<\'CATALOG\'',
    ...base64(catalogText).match(/.{1,76}/gu),
    'CATALOG',
    'status=0',
    `node scripts/authorization-catalog-publish.mts --historical-declarations "$private/catalog.json"${apply ? '' : ' --check'} >"$private/out.txt" 2>&1 || status=$?`,
    // Only the exact single-line no-match refusal carries usable coverage. Older refusals lack that evidence.
    `if [ "$status" -eq 1 ] && grep -Eq '^Access catalog publication failed: access_catalog_release_declarations_refused: These declarations did not produce any release that lacks field paths; nothing was recorded[.] Releases still without paths: (none|[a-f0-9-]+(, [a-f0-9-]+)*)[.]$' "$private/out.txt" && [ "$(awk 'END {print NR}' "$private/out.txt")" -eq 1 ]; then`,
    `  sed 's/^.*; nothing was recorded[.] /No match. /' "$private/out.txt"`,
    '  exit 0',
    'fi',
    `if [ "$status" -eq 0 ] && grep -q '^Access catalog publication failed:' "$private/out.txt"; then status=1; fi`,
    'if [ "$status" -eq 0 ]; then grep -E \'^(Recorded|Would record) [0-9]+ field path\' "$private/out.txt"; exit 0; fi',
    'grep \'^Access catalog publication failed: \' "$private/out.txt" >&2 || echo \'the historical field path recording failed\' >&2',
    'exit "$status"',
  ].join('\n');

/**
 * Records (or checks) the historical field paths from each sales-stable release catalog, one app-container run per
 * catalog that reproduces a release still without paths. The union across files is what counts: check mode records
 * nothing, so every run reports the same lacking set, and a release is covered once any file matched it. Fails while a
 * release still has no field paths after every catalog was read.
 */
export const recordAccessHistory = async ({ resume = false, apply, catalogs, config, deps, log }) => {
  if (catalogs.length === 0) fail('no release catalog to read');
  const services = await deps.assertServices(config);
  if (services.app.status !== 'ACTIVE') fail('the app must be active before historical field paths are recorded');
  log(`access history: ${apply ? 'record' : 'check'} ${catalogs.length} release catalog(s)`);
  const matched = new Set();
  const lacking = new Set();
  const matchedFiles = [];
  for (const [index, { name, text }] of catalogs.entries()) {
    const out = String(deps.remote(accessHistoryScript(text, apply, resume)) ?? '').trim();
    const m = /^(?:No match|(?:Recorded|Would record) \d+ field path\(s\) for release\(s\) (.+))\. Releases still without paths: (.+)\.$/u.exec(out);
    if (m === null) fail(`${name}: the historical recording printed no summary`);
    const releases = m[1]?.split(', ') ?? [];
    const still = m[2] === 'none' ? [] : m[2].split(', ');
    for (const id of releases) matched.add(id);
    for (const id of still) lacking.add(id);
    if (releases.length > 0) matchedFiles.push(name);
    log(`${name}: ${out}`);
    // The writer reads the entire live release history. Once it confirms complete coverage, later
    // declarations cannot add any paths. Still reject malformed catalogs, in one local process.
    if (apply && still.length === 0 && deps.validateCovered && index + 1 < catalogs.length) {
      const covered = catalogs.slice(index + 1);
      await deps.validateCovered(covered);
      log(`access history: ${covered.length} remaining catalogs validated locally; no field paths outstanding`);
      break;
    }
  }
  const remaining = [...lacking].filter((id) => !matched.has(id));
  log(`access history: releases still without field paths: ${remaining.join(', ') || 'none'}`);
  if (remaining.length > 0) fail(`releases still without field paths: ${remaining.join(', ')}`);
  return { applied: apply, files: catalogs.length, matchedFiles, releasesWithoutPaths: remaining };
};

/** The release catalogs of DIR: its NNNN.json files in name order (oldest first). */
export const readCatalogs = (directory) =>
  readdirSync(directory)
    .filter((name) => /^\d{4}\.json$/u.test(name))
    .sort()
    .map((name) => ({ name, text: readFileSync(path.join(directory, name), 'utf8') }));

/** Waits until the public Shell answers its session endpoint again (after an app restart). */
export const waitForShell = async (origin, { fetchImpl = fetch, timeoutMs = 15 * 60_000, pollMs = 10_000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetchImpl(`${origin}/shell-super-app-api/auth/session`, { signal: AbortSignal.timeout(20_000) });
      if (response.status < 500) return;
    } catch {
      // Not serving yet.
    }
    if (Date.now() > deadline) fail(`${origin} did not serve the Shell again in time`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
};

/** What the platform's balancer, or a host that gave way to a release that is gone, answers when no app serves. */
const NO_APP_SERVES = new Set([502, 503, 504]);

/**
 * Whether any app answers behind the public origin. One answer of its own, whatever it says, is an app that serves.
 * Only a whole minute without one is an app that is down, so a hand-over or a restart is never taken for an outage.
 */
export const shellServes = async (origin, { fetchImpl = fetch, timeoutMs = 60_000, pollMs = 5000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetchImpl(`${origin}/shell-super-app-api/auth/session`, { signal: AbortSignal.timeout(20_000) });
      if (!NO_APP_SERVES.has(response.status)) return true;
    } catch {
      // No answer at all: ask again.
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
};

// Each setting is replaced as one JSON string. Keep the shared attester and every other tenant's grants.
const scopedPortalSettings = (live, desired, tenantId) => {
  const changes = {};
  for (const [owner, settings] of Object.entries(desired)) {
    for (const [key, value] of Object.entries(settings)) {
      if (key === 'COMMERCE_TENANT_CREDENTIALS') continue;
      let held;
      try {
        held = JSON.parse(live[owner]?.[key]);
      } catch {
        fail(`Scoped delivery requires existing ${key}`);
      }
      const next = JSON.parse(value);
      if (!Array.isArray(held?.grants) || held.grants.some((grant) => !grant?.tenantId) ||
          held.providerEndpointAudience !== next.providerEndpointAudience ||
          held.authenticationNamespaceId !== next.authenticationNamespaceId) {
        fail(`Incompatible scoped portal setting ${key}`);
      }
      const selected = (grant) => grant.tenantId === tenantId;
      if (isDeepStrictEqual(held.grants.filter(selected), next.grants)) continue;
      const index = held.grants.findIndex(selected);
      const grants = held.grants.filter((grant) => !selected(grant));
      grants.splice(index < 0 ? grants.length : index, 0, ...next.grants);
      (changes[owner] ??= {})[key] = JSON.stringify({ ...held, grants });
    }
  }
  return changes;
};

/**
 * ensureCommercePortal with each key stored as it is issued, then the portal's whole owner secrets (credentials,
 * verification grants, the Shell's identity deployment). Merged per owner (secrets.mjs mergeOwnerSecrets): the stored
 * auth secrets and every other setting stay. Returns ensureCommercePortal's answer, `changed` also when only the
 * derived secrets changed.
 *
 * @param {{
 *   activating?: boolean;
 *   bundle: any;
 *   config: any;
 *   deps: any;
 *   log: (line: string) => void;
 *   provision?: boolean;
 *   resume?: boolean | string;
 *   scoped?: boolean;
 * }} input
 */
const storeCommercePortal = async ({ resume, activating, bundle, config, deps, log, provision = true, scoped }) => {
  const storeOwnerSecrets = (owners, provisionStorefrontKeys = false) =>
    deps.applySecrets({
      apply: true,
      bundle: { projectId: config.projectId, schemaVersion: 1, services: { app: { [OWNER_SECRETS]: JSON.stringify(owners) } } },
      confirmRotation: true,
      provisionStorefrontKeys,
      config,
    });
  const portal = await ensureCommercePortal({
    activating,
    resume,
    bundle,
    config,
    log,
    persist: (credentials) =>
      storeOwnerSecrets({ 'commerce-customer-context': { COMMERCE_TENANT_CREDENTIALS: JSON.stringify(credentials) } }),
    shellClient: deps.shellClient,
    store: deps.store,
  });
  const deployed = await ensureConsentRelay({ bundle, config, log, provision, shellClient: deps.shellClient, workloads: portal.workloads });
  const owners = portalOwnerSecrets(portal.credentials, deps.portalDeployment(deployed));
  if (activating) {
    // Nothing may change the new container's environment after the rolling push. Also check the
    // container itself below: a matching provider store alone does not mean the app received it.
    const held = await readOwnerSecrets(deps.store, config);
    if (scoped && Object.keys(scopedPortalSettings(held, owners, portal.workloads[0].tenantId)).length) {
      fail('The prepared AKROS portal settings changed during delivery');
    }
    for (const [owner, settings] of Object.entries(owners)) {
      for (const key of Object.keys(settings)) {
        const stored = held[owner]?.[key];
        if (!stored || ((!scoped || key === 'COMMERCE_TENANT_CREDENTIALS') && stored !== settings[key])) {
          fail(`The prepared Commerce portal setting ${key} changed during delivery`);
        }
        settings[key] = stored;
      }
    }
    return { ...portal, owners };
  }
  if (scoped) {
    const changes = scopedPortalSettings(await readOwnerSecrets(deps.store, config), owners, portal.workloads[0].tenantId);
    if (resume !== 'check' && Object.keys(changes).length) await storeOwnerSecrets(changes);
    return { ...portal, changed: Object.keys(changes).length > 0 };
  }
  if (resume === 'check') return portal;
  if (resume) delete owners['commerce-customer-context'].COMMERCE_TENANT_CREDENTIALS;
  const stored = await storeOwnerSecrets(owners, !resume);
  return { ...portal, changed: portal.changed || stored.changes.some(({ action }) => action !== 'unchanged') };
};

/**
 * Every install of a running project (the first install runs after-app instead): each storefront tenant's Commerce
 * portal principal, key, secrets and workload, as after-app leaves them. A tenant whose portal is still a legacy
 * principal (the key its credentials hold, whatever the principal is named) gets its replacement here, so an upgraded
 * project completes registrations again without an operator. The app restarts only when something changed, and the
 * legacy keys are revoked last.
 *
 * `prepare` runs before the app push and signs in to the running app. When no app serves there is nothing to sign in
 * to, and the push is what brings one back, so it prepares nothing and changes nothing: the release keeps the portal
 * settings the app already holds (stage-commerce-portal.mjs preservePortalSettings). `activate` then proves them
 * against the new app exactly as always, and fails the delivery when they needed a change that was never prepared; the
 * next delivery, with the app up again, prepares it.
 *
 * @param {{ bundle: any; config: any; deps: any; log: (line: string) => void; phase?: string; resume?: string; scope?: string }} input
 */
export const commercePortal = async ({ resume, bundle, config, deps, log, scope = 'all', phase = 'install' }) => {
  if (scope !== 'all' && scope !== 'app-akros') fail('Invalid portal delivery scope');
  if (!['prepare', 'activate', 'install'].includes(phase) || (phase !== 'install' && resume)) fail('Invalid portal phase');
  const scoped = scope === 'app-akros';
  if (scoped) {
    const tenants = bundle.spec.tenants.filter(({ slug }) => slug === 'akros');
    if (tenants.length !== 1 || !tenants[0].storefronts.some(({ service }) => service === 'storefront') || !config.services.storefront) {
      fail('Scoped portal requires the AKROS storefront');
    }
    bundle = { ...bundle, spec: { ...bundle.spec, tenants } };
  }
  const services = await deps.assertServices(config);
  if (services.app.status !== 'ACTIVE') fail(`app is ${services.app.status}; deploy the app before the Commerce portal`);
  if (phase === 'prepare' && !(await deps.shellServes())) {
    log('::warning::No app serves the Shell, so the Commerce portal could not be prepared. The push goes on with the portal settings the app holds; the activation after it proves them.');
    return { changed: false, prepared: false };
  }
  const activating = phase === 'activate';
  const portal = await storeCommercePortal({
    resume: resume || scoped,
    activating,
    bundle,
    config,
    deps,
    log,
    provision: !resume && !activating,
    scoped,
  });
  if (phase === 'prepare') return { changed: portal.changed };
  if (resume === 'check') return { changed: false };
  const registrations = {
    schemaVersion: 1,
    tenants: bundle.spec.tenants
      .filter(({ storefronts }) => storefronts.length > 0)
      .map(({ slug }) => {
        const written = bundle.accounts.tenants.find((tenant) => tenant.slug === slug);
        const owner = written.accounts.find(({ grants }) => grants.owner);
        return { ownerPrincipalId: owner.principalId, tenantId: written.tenantId, workloads: [] };
      }),
  };
  log('workloads: Commerce portal registrations');
  const register = workloadsScript(withPortalWorkloads(registrations, portal.workloads), true);
  if (activating) {
    // Verify just the portal settings in the same SSH session as registration. Never send
    // the credentials back to the app or interpolate them into the remote script.
    const keys = Object.entries(portal.owners).flatMap(([owner, settings]) =>
      Object.keys(settings).map((key) => [owner, key]));
    const expected = createHash('sha256')
      .update(JSON.stringify(keys.map(([owner, key]) => portal.owners[owner][key]))).digest('hex');
    deps.remote([
      'set -eu',
      "node - <<'CHECK_PORTAL'",
      'try {',
      `  const keys = ${JSON.stringify(keys)};`,
      '  const live = JSON.parse(process.env.ONTOS_OWNER_SECRETS_JSON);',
      '  const values = keys.map(([owner, key]) => live[owner]?.[key]);',
      `  if (require('node:crypto').createHash('sha256').update(JSON.stringify(values)).digest('hex') !== '${expected}') throw new Error();`,
      "} catch { console.error('Serving app did not load the prepared Commerce portal settings'); process.exitCode = 1; }",
      'CHECK_PORTAL',
      register,
    ].join('\n'));
    await retireLegacyPortals({ log, retired: portal.retired, shellClient: deps.shellClient });
    return { changed: portal.changed, retired: portal.retired.map(({ slug }) => slug) };
  }
  deps.remote(register);
  if (!portal.changed) {
    log('Commerce portal: unchanged');
    return { changed: false };
  }
  log('restarting app so it runs the stored Commerce portal secrets');
  await deps.restartApp();
  await deps.waitForShell();
  await retireLegacyPortals({ log, retired: portal.retired, shellClient: deps.shellClient });
  return { changed: true, retired: portal.retired.map(({ slug }) => slug) };
};

export const afterApp = async ({ apply, bundle, config, deps, log }) => {
  const services = await deps.assertServices(config);
  if (services.app.status !== 'ACTIVE') fail(`app is ${services.app.status}; deploy the app before after-app`);
  const deployed = configuredWorkloads(config).filter((name) => name !== 'app' && services[name].status !== NEVER_DEPLOYED);
  if (deployed.length > 0) fail(`after-app is the first install only; ${deployed.join(', ')} already deployed`);
  log('accounts: native bootstrap on the app container');
  deps.remote(accountsScript(bundle.accounts, apply));
  if (!apply) {
    log('dry run: modules, storefront keys, workloads and sales setup follow the committed accounts; rerun with --apply');
    return { applied: false };
  }
  const ownerOf = (slug) => {
    const written = bundle.accounts.tenants.find((tenant) => tenant.slug === slug);
    const owner = written.accounts.find(({ grants }) => grants.owner);
    return { email: owner.email, password: bundle.passwords.get(owner.email.toLowerCase()), written };
  };
  for (const [slug, moduleKeys] of Object.entries(bundle.modules)) {
    const { email, password, written } = ownerOf(slug);
    log(`modules ${slug}: ${moduleKeys.join(', ')}`);
    deps.remote(modulesScript({ email, moduleKeys, password, tenantId: written.tenantId }, true));
  }
  const keysDir = mkdtempSync(path.join(tmpdir(), 'ontos-stable-keys-'));
  chmodSync(keysDir, 0o700);
  let registrations;
  try {
    registrations = await ensureStorefrontSecrets({ apply: true, bundle, config, keysDir, log, shellClient: deps.shellClient, store: deps.store });
  } finally {
    rmSync(keysDir, { force: true, recursive: true });
  }
  const portal = await storeCommercePortal({ bundle, config, deps, log });
  log('workloads: storefront and Commerce portal registrations');
  deps.remote(workloadsScript(withPortalWorkloads(registrations, portal.workloads), true));
  // Zerops gives a container its secret variables when it starts. A run that stored them earlier and failed before
  // this point left the app on the old ones, so the restart does not depend on what this run changed.
  log('restarting app so it runs the stored owner secrets');
  await deps.restartApp();
  await deps.waitForShell();
  await retireLegacyPortals({ log, retired: portal.retired, shellClient: deps.shellClient });
  const selling = Object.entries(bundle.modules)
    .filter(([, keys]) => keys.includes('demo.merchandise') || keys.includes('finance.billing') || keys.includes('commerce.tax'))
    .map(([slug]) => slug);
  for (const slug of selling) {
    const { email, password, written } = ownerOf(slug);
    const target = { email, password, shellUrl: config.origins.shell, tenantId: written.tenantId };
    // The restarted app answers its session before its owners serve: the first gateway assertion can answer 503.
    let plan;
    for (let attempt = 1; plan === undefined; attempt += 1) {
      try {
        plan = deps.taxBaseline({ ...target, mode: 'dry-run' });
      } catch (error) {
        if (attempt >= 20) throw error;
        log(`VAT baseline ${slug}: not ready (${error.message}); retrying in 30 s`);
        await new Promise((resolve) => setTimeout(resolve, 30_000));
      }
    }
    deps.taxBaseline({ ...target, mode: 'apply', reviewed: plan.fingerprint });
    deps.taxBaseline({ ...target, mode: 'verify' });
    log(`VAT baseline ${slug}: verified`);
  }
  const sales = {};
  for (const { slug } of bundle.spec.tenants.filter(({ storefronts }) => storefronts.length > 0)) {
    sales[slug] = deps.salesData(salesDataInput({ apply: true, bundle, config, slug })).pending;
    log(`sales setup ${slug}: ${sales[slug].length === 0 ? 'already complete' : sales[slug].join('; ')}`);
  }
  log(`next: deploy ${configuredWorkloads(config).filter((name) => name !== 'app').join(', ')}; their keys are stored`);
  return { applied: true, sales };
};

/**
 * DEV_EXTRA_ACCOUNTS_JSON (a private GitHub secret; parsed here, never printed or written): the DEV-only tenants and
 * their accounts beyond the bundle's, in the accounts file's own tenant and account shapes, the further people of the
 * bundle's own tenants (never an owner: a tenant has exactly one, the bundle's), and the modules each of the new
 * tenants runs (activated by its owner after the commit, as the bundle's `modules` are).
 *   { "schemaVersion": 1, "kind": "ontos.dev.extra-accounts", "tenants": [<a new tenant of the accounts file>],
 *     "members": { "<slug of a bundle tenant>": [<an account of the accounts file>, …] },
 *     "modules": { "<slug of one of the new tenants>": ["<module key>", …] } }
 */
export const EXTRA_ACCOUNTS_KIND = 'ontos.dev.extra-accounts';
const PLATFORM_TENANT_SLUG = 'ontos-platform';

/**
 * The bundle's accounts file with the DEV members added after each bundle tenant's own accounts and the DEV tenants
 * added after its tenants: every bundle tenant and account entry is kept exactly as it is (so no existing password
 * changes). An email appears once in the whole file, and no identifier of a new tenant or account is one the file already uses.
 * Errors name fields and emails, never passwords.
 */
export const mergeExtraAccounts = (base, text) => {
  const extra = parseJsonSecret('DEV_EXTRA_ACCOUNTS_JSON', text);
  const unknown = Object.keys(extra).filter((key) => !['schemaVersion', 'kind', 'tenants', 'members', 'modules', 'sharedFullAccess'].includes(key));
  if (unknown.length > 0) fail(`DEV_EXTRA_ACCOUNTS_JSON has unknown keys ${unknown.join(', ')}`);
  if (extra.schemaVersion !== 1 || extra.kind !== EXTRA_ACCOUNTS_KIND) {
    fail(`DEV_EXTRA_ACCOUNTS_JSON must be schemaVersion 1 of kind ${EXTRA_ACCOUNTS_KIND}`);
  }
  const tenants = extra.tenants;
  if (!Array.isArray(tenants) || !tenants.every(isRecord)) fail('DEV_EXTRA_ACCOUNTS_JSON tenants must be a list of tenants');
  for (const tenant of tenants) {
    if (!Array.isArray(tenant.accounts) || tenant.accounts.length === 0 || !tenant.accounts.every(isRecord)) {
      fail(`DEV_EXTRA_ACCOUNTS_JSON tenant ${tenant.slug} needs its accounts`);
    }
    // Core creates the platform tenant itself (core-runtime auth/platform-tenant.ts); only its commit, never the
    // dry run, meets that row, so the slug is refused here.
    if (tenant.slug === PLATFORM_TENANT_SLUG) fail(`DEV_EXTRA_ACCOUNTS_JSON tenant slug ${tenant.slug} is Core's own platform tenant`);
  }
  const members = extra.members ?? {};
  if (!isRecord(members)) fail('DEV_EXTRA_ACCOUNTS_JSON members must map bundle tenant slugs to accounts');
  for (const [slug, people] of Object.entries(members)) {
    if (!base.tenants.some((tenant) => tenant.slug === slug)) fail(`DEV_EXTRA_ACCOUNTS_JSON members names ${slug}, which is not a bundle tenant`);
    if (!Array.isArray(people) || people.length === 0 || !people.every(isRecord)) {
      fail(`DEV_EXTRA_ACCOUNTS_JSON members.${slug} must be a non-empty list of accounts`);
    }
    const owner = people.find(({ grants }) => grants?.owner !== false);
    if (owner !== undefined) fail(`DEV_EXTRA_ACCOUNTS_JSON members.${slug} names ${owner.email} as an owner; the bundle tenant has its one owner`);
  }
  const joined = base.tenants.map((tenant) =>
    members[tenant.slug] === undefined ? tenant : { ...tenant, accounts: [...tenant.accounts, ...members[tenant.slug]] },
  );
  const merged = { ...base, tenants: [...joined, ...tenants] };
  const once = (label, values) => {
    const seen = new Set();
    for (const value of values) {
      const key = String(value).toLowerCase();
      if (seen.has(key)) fail(`the merged accounts file holds ${label === 'email' ? `the email ${value}` : label} more than once`);
      seen.add(key);
    }
  };
  const accounts = merged.tenants.flatMap((tenant) => tenant.accounts);
  once('email', [...accounts.map(({ email }) => email), ...(base.retiredAccountEmails ?? [])]);
  once('a tenant slug', merged.tenants.map(({ slug }) => slug));
  once('a tenant id', [...merged.tenants.map(({ tenantId }) => tenantId), ...(base.retiredTenants ?? []).map(({ tenantId }) => tenantId)]);
  once('a legal entity id', [
    ...merged.tenants.map(({ legalEntity }) => legalEntity?.legalEntityId),
    ...(base.retiredTenants ?? []).map(({ legalEntityId }) => legalEntityId),
  ]);
  once('a module state id', merged.tenants.map(({ moduleStateId }) => moduleStateId));
  once('a principal id', [...accounts.map(({ principalId }) => principalId), ...(base.retiredTenants ?? []).flatMap(({ principalIds }) => principalIds)]);
  once('an auth binding id', accounts.map(({ authBindingId }) => authBindingId));
  return merged;
};

/**
 * A tour owner uses one login across companies. The native installer takes each email once per file:
 * reconcile the home account first, then each target with its own owner and a distinct local Principal.
 * No credential comes from the sharing request, and it can never transfer ownership.
 */
export const sharedAccessFiles = (accounts, text) => {
  const extra = parseJsonSecret('DEV_EXTRA_ACCOUNTS_JSON', text);
  const shares = extra.sharedFullAccess ?? {};
  if (!isRecord(shares)) fail('sharedFullAccess must map tenant slugs to DEV owner emails');
  return Object.entries(shares).map(([slug, email]) => {
    const target = accounts.tenants.find((tenant) => tenant.slug === slug);
    const source = extra.tenants.flatMap((tenant) => tenant.accounts).find((person) => person.email === email);
    if (!target || !source?.grants?.owner || !source.grants.roles.includes('full_access')) {
      fail('sharedFullAccess needs a known target and a full-access DEV owner');
    }
    if (target.accounts.some((person) => person.email === email)) fail('sharedFullAccess cannot duplicate a target account');
    const owner = target.accounts.find((person) => person.grants.owner);
    if (!owner) fail('sharedFullAccess target needs its owner');
    const member = {
      ...source,
      principalId: seededId(target.tenantId, `shared-principal:${source.principalId}`),
      authBindingId: seededId(target.tenantId, `shared-binding:${source.principalId}`),
      grants: { owner: false, roles: ['full_access'] },
    };
    return {
      schemaVersion: 2, retiredAccountEmails: [], retiredTenants: [],
      tenants: [{ ...target, accounts: [owner, member], workloads: [] }],
    };
  });
};

/**
 * The module activations of DEV_EXTRA_ACCOUNTS_JSON: per DEV tenant, the shipped module keys, in order, and the
 * owner who activates them. Errors name fields and slugs, never passwords.
 */
export const extraModuleActivations = (text, { catalog, accounts }) => {
  const extra = parseJsonSecret('DEV_EXTRA_ACCOUNTS_JSON', text);
  const modules = extra.modules ?? {};
  if (!isRecord(modules)) fail('DEV_EXTRA_ACCOUNTS_JSON modules must map tenant slugs to module keys');
  return Object.entries(modules).map(([slug, moduleKeys]) => {
    const tenant = (accounts?.tenants ?? extra.tenants ?? []).find((candidate) => candidate.slug === slug);
    if (tenant === undefined) fail(`DEV_EXTRA_ACCOUNTS_JSON modules names ${slug}, which is not a configured DEV tenant`);
    if (!Array.isArray(moduleKeys) || moduleKeys.length === 0 || new Set(moduleKeys).size !== moduleKeys.length) {
      fail(`DEV_EXTRA_ACCOUNTS_JSON modules.${slug} must be a non-empty list of unique module keys`);
    }
    const unshipped = moduleKeys.filter((key) => !catalog.moduleIds.has(key));
    if (unshipped.length > 0) fail(`DEV_EXTRA_ACCOUNTS_JSON modules.${slug} names modules the catalog does not ship: ${unshipped.join(', ')}`);
    const owner = tenant.accounts.find(({ grants }) => grants?.owner === true);
    if (owner === undefined) fail(`DEV_EXTRA_ACCOUNTS_JSON tenant ${slug} has no owner to activate its modules`);
    return { email: owner.email, moduleKeys, password: owner.password, slug, tenantId: tenant.tenantId };
  });
};

const ACCOUNT_PLAN_LINE =
  /^Dry run skipped the Better Auth account (?<email>\S+): the run would (?<action>create it|leave its password|replace its password and end its sessions)(?: and mark its email verified)?$/u;
/** Dry run lines of a change to somebody who already signs in: a departure, an ended app, a revocation. */
const DISRUPTIVE_PLAN_LINES = [
  /^Would retire /u,
  /^The Principal of /u,
  /^Would end connected app /u,
  /which somebody leaves$/u,
  /connected apps of the people it retires$/u,
  /connected apps whose departure an earlier run completed$/u,
];

/**
 * Checks a dry run of the merged file before it is committed: every account of the file is planned once, nobody's
 * password is replaced, nobody leaves and no session ends. After the commit (`committed`), the verifying dry run must
 * leave every account as it is. Returns the planned emails by action.
 */
export const checkAccountsPlan = (output, accounts, { committed = false } = {}) => {
  const lines = output.split('\n').map((line) => line.trim());
  if (!lines.some((line) => line.startsWith('Nothing was written.'))) fail('the accounts dry run printed no complete plan');
  const disruptive = lines.filter((line) => DISRUPTIVE_PLAN_LINES.some((pattern) => pattern.test(line)));
  const revocations = lines.map((line) => /^Would write (\d+) audit events/u.exec(line)?.[1]).filter((count) => count !== undefined);
  if (disruptive.length > 0 || revocations.some((count) => count !== '0')) {
    fail('the accounts plan would end somebody\'s access or sessions; refusing (the plan is above)');
  }
  const planned = new Map();
  for (const line of lines) {
    const match = ACCOUNT_PLAN_LINE.exec(line);
    if (match === null) continue;
    const email = match.groups.email.toLowerCase();
    if (planned.has(email)) fail(`the accounts plan names ${email} twice`);
    planned.set(email, match.groups.action);
  }
  const emails = accounts.tenants.flatMap((tenant) => tenant.accounts.map(({ email }) => email.toLowerCase()));
  const unplanned = emails.filter((email) => !planned.has(email));
  if (unplanned.length > 0 || planned.size !== emails.length) fail(`the accounts plan does not match the file (${unplanned.join(', ') || 'extra accounts'})`);
  const byAction = (action) => emails.filter((email) => planned.get(email) === action);
  const reset = byAction('replace its password and end its sessions');
  if (reset.length > 0) fail(`the accounts plan would replace the password of ${reset.join(', ')}; refusing`);
  const created = byAction('create it');
  if (committed && created.length > 0) fail(`after the commit, ${created.join(', ')} still do not exist`);
  return { created, kept: byAction('leave its password') };
};

/**
 * A native Zerops backup of the service, before a write: triggered, then waited for until a backup taken after the
 * trigger is listed. Returns its name.
 */
export const backupService = async ({ client, log, pollMs = 10_000, serviceId, timeoutMs = 30 * 60_000 }) => {
  const before = new Set((await client.listBackups(serviceId)).map(({ name }) => name));
  const triggered = await client.backupService(serviceId);
  log(`db18 backup triggered${triggered.async ? '; it runs in the background' : ''}`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const taken = (await client.listBackups(serviceId)).filter(({ name }) => !before.has(name));
    if (taken.length > 0) return taken.at(-1).name;
    if (Date.now() > deadline) fail('the db18 backup did not appear in time; nothing was committed');
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
};

/**
 * DEV account reconciliation, repeatable on a running project: the bundle's accounts file merged with the extra
 * accounts, then on the app container the native bootstrap's dry run, the plan check, (apply) a db18 backup, the
 * commit and the verifying dry run, with exactly the environment the first install runs it with; then each extra
 * tenant's owner activates its modules (idempotent: active modules are skipped).
 */
export const reconcileAccounts = async ({ activations = [], shares = [], apply, accounts, config, deps, log }) => {
  const services = await deps.assertServices(config);
  if (services.app.status !== 'ACTIVE') fail(`app is ${services.app.status}; start DEV before reconciling accounts`);
  for (const tenant of accounts.tenants) {
    const people = tenant.accounts.map(({ email, grants }) => `${email}${grants?.owner ? ' (owner)' : ''}`);
    log(`tenant ${tenant.slug} ${tenant.tenantId}: ${people.join(', ')}`);
  }
  log('accounts: dry run of the merged file on the app container');
  const plan = checkAccountsPlan(deps.remote(accountsRunScript(accounts, 'dry-run'), { capture: true }), accounts);
  log(`plan: create ${plan.created.join(', ') || 'nothing'}; keep ${plan.kept.length} existing accounts unchanged`);
  for (const { moduleKeys, slug } of activations) log(`modules ${slug} (after the commit): ${moduleKeys.join(', ')}`);
  for (const file of shares) {
    log(`shared full access: ${file.tenants[0].slug}`);
    checkAccountsPlan(deps.remote(accountsRunScript(file, 'dry-run'), { capture: true }), file);
  }
  if (!apply) {
    log('dry run only: rerun with --apply to back up db18 and commit');
    return { applied: false, ...plan };
  }
  const backup = await deps.backup(config.services.db18);
  log(`db18 backup ${backup} is listed`);
  log('accounts: commit');
  deps.remote(accountsRunScript(accounts, 'commit'), { capture: true });
  log('accounts: verifying dry run');
  const verified = checkAccountsPlan(deps.remote(accountsRunScript(accounts, 'dry-run'), { capture: true }), accounts, { committed: true });
  log(`verified: all ${verified.kept.length} accounts exist and keep their passwords`);
  for (const { email, moduleKeys, password, slug, tenantId } of activations) {
    log(`modules ${slug}: ${moduleKeys.join(', ')}`);
    deps.remote(modulesScript({ email, moduleKeys, password, tenantId }, true));
  }
  for (const file of shares) {
    // Both logins must now exist, with the original passwords. Never create or reset one here.
    const verify = () => checkAccountsPlan(deps.remote(accountsRunScript(file, 'dry-run'), { capture: true }), file, { committed: true });
    verify();
    deps.remote(accountsRunScript(file, 'commit'), { capture: true });
    verify();
  }
  return { applied: true, backup, created: plan.created, kept: verified.kept.length };
};

/**
 * What a run against the live project needs: the Zerops secret store, the Shell's identity client, the app container
 * over the project VPN, and the app's restart. The Commerce portal reconcile of every project (the DEV install and the
 * STABLE release) and the first install's after-app run through these.
 */
export const liveRunDependencies = ({ client, config, token }) => {
  const store = createSecretStore({ token });
  const assertServices = (stable) => assertProjectServices(stable, { client });
  return {
    applySecrets: (input) => applySecrets({ ...input, assertServices, store }),
    assertServices,
    portalDeployment: (workloads) => runPortalDeployment(workloads),
    restartApp: async () => {
      await client.stopService(config.services.app);
      await client.startService(config.services.app);
    },
    shellServes: () => shellServes(config.origins.shell),
    waitForShell: () => waitForShell(config.origins.shell),
    remote: (script) => runRemote(script),
    salesData: (input) => runSalesData(input),
    shellClient: makeShellIdentityClient({ origin: config.origins.shell }),
    store,
    taxBaseline: (input) => runTaxBaseline(input),
  };
};

const USAGE =
  'Usage: gha-bootstrap.mjs before-app|after-app --config STABLE.json --tag TAG [--apply] | accounts|accounts-access|owner-keys|access-release|commerce-portal --config DEV.json [--apply] | access-history --config DEV.json --catalogs DIR [--apply]';
const UNTAGGED_PHASES = ['accounts', 'accounts-access', 'owner-keys', 'access-release', 'access-history', 'commerce-portal'];

export const main = async (argv, { env = process.env, log = (line) => process.stderr.write(`${line}\n`) } = {}) => {
  const [phase, ...rest] = argv;
  if (!['before-app', 'after-app', ...UNTAGGED_PHASES].includes(phase)) fail(USAGE);
  const { values } = parseArgs({
    args: rest,
    options: { apply: { default: false, type: 'boolean' }, catalogs: { type: 'string' }, config: { type: 'string' }, tag: { type: 'string' } },
    strict: true,
  });
  if (!values.config || UNTAGGED_PHASES.includes(phase) === Boolean(values.tag)) fail(USAGE);
  if ((phase === 'access-history') !== Boolean(values.catalogs)) fail(USAGE);
  const review = env.DEV_REVIEWED_TRANSITION;
  if (review) {
    if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.DEV_RESUME !== 'apply' || !values.apply ||
        !['access-history', 'access-release'].includes(phase)) fail('Reviewed publication requires a verified DEV resume');
    if (phase === 'access-history') catalogPublication(review);
  }
  if (!env.ZEROPS_TOKEN) fail('ZEROPS_TOKEN is required');
  const config = await loadStableConfig(values.config);
  const client = createZeropsClient({ token: env.ZEROPS_TOKEN });
  const assertServices = (stable) => assertProjectServices(stable, { client });
  if (phase === 'owner-keys') {
    const store = createSecretStore({ token: env.ZEROPS_TOKEN });
    return ensureOwnerKeys({
      apply: values.apply,
      config,
      deps: { applySecrets: (input) => applySecrets({ ...input, assertServices, store }), assertServices, store },
      log,
    });
  }
  if (phase === 'access-release') {
    return publishAccessRelease({ apply: values.apply, review, config, deps: { assertServices, remote: (script) => runRemote(script) }, log });
  }
  if (phase === 'access-history') {
    return recordAccessHistory({
      apply: values.apply,
      resume: Boolean(env.DEV_RESUME),
      catalogs: readCatalogs(values.catalogs),
      config,
      deps: { assertServices, remote: (script) => runRemote(script, { capture: true }) },
      log,
    });
  }
  if (phase.startsWith('accounts')) {
    const accounts = mergeExtraAccounts(parseBundleAccounts(env.STABLE_BOOTSTRAP_JSON, { config }), env.DEV_EXTRA_ACCOUNTS_JSON);
    const activations = extraModuleActivations(env.DEV_EXTRA_ACCOUNTS_JSON, { accounts, catalog: loadCatalog() });
    const fulfilment = accounts.tenants.some((t) => t.slug === 'akros' && t.accounts.some((person) => person.email === 'expedice@akros.demo'));
    if (phase === 'accounts-access') {
      const services = await assertServices(config);
      if (services.app.status !== 'ACTIVE') fail('DEV app must be active before updating access');
      for (const activation of activations) {
        log(`modules ${activation.slug}: ${activation.moduleKeys.join(', ')}`);
        runRemote(modulesScript(activation, values.apply));
      }
      if (fulfilment) await reconcileFulfilment({ accounts, origin: config.origins.shell, apply: values.apply, log });
      return { applied: values.apply, tenants: activations.map(({ slug }) => slug) };
    }
    const result = await reconcileAccounts({
      shares: sharedAccessFiles(accounts, env.DEV_EXTRA_ACCOUNTS_JSON),
      activations,
      apply: values.apply,
      accounts,
      config,
      deps: {
        assertServices,
        backup: (serviceId) => backupService({ client, log, serviceId }),
        remote: (script, options) => runRemote(script, options),
      },
      log,
    });
    if (fulfilment && values.apply) await reconcileFulfilment({ accounts, origin: config.origins.shell, apply: true, log });
    return result;
  }
  const catalog = loadCatalog(env.RELEASE_CATALOG);
  const bundle =
    phase === 'commerce-portal'
      ? parsePortalBundle(env.STABLE_BOOTSTRAP_JSON, { catalog, config })
      : parseBootstrapBundle(env.STABLE_BOOTSTRAP_JSON, { catalog, config });
  if (phase === 'before-app') {
    const store = createSecretStore({ token: env.ZEROPS_TOKEN });
    const live = await liveDependencies({ config, token: env.ZEROPS_TOKEN });
    return beforeApp({
      apply: values.apply,
      bundle,
      config,
      deps: {
        applySecrets: (input) => applySecrets({ ...input, assertServices, store }),
        assertServices,
        initialize: (input) => initialize({ ...input, deps: live }),
      },
      log,
      smtpPassword: env.STAGE_SMTP_PASSWORD,
      tag: values.tag,
    });
  }
  const deps = liveRunDependencies({ client, config, token: env.ZEROPS_TOKEN });
  if (phase === 'commerce-portal') {
    if (!values.apply && env.DEV_RESUME !== 'check') fail('commerce-portal changes the running project; run it with --apply');
    return commercePortal({ resume: env.DEV_RESUME, bundle, config, deps, log });
  }
  return afterApp({ apply: values.apply, bundle, config, deps, log });
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
