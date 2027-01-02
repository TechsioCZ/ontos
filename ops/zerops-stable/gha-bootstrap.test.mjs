import { InitializationError } from './initialize.mjs';
import { operationalError } from '../rejection-test-helper.mjs';
import { remoteCalls } from '../remote-test-helper.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildAccountsFile, loadCatalog, storefrontServiceVariables } from './bootstrap.mjs';
import { StableConfigError, validateStableConfig } from './config.mjs';
import {
  BootstrapRunError,
  accessHistoryScript,
  accessReleaseScript,
  accountsScript,
  afterApp,
  backupService,
  checkAccountsPlan,
  extraModuleActivations,
  mergeExtraAccounts,
  sharedAccessFiles,
  parseBundleAccounts,
  reconcileAccounts,
  retireLegacyPortals,
  beforeApp,
  commercePortal,
  shellServes,
  ensureCommercePortal,
  ensureOwnerKeys,
  ensureStorefrontSecrets,
  main,
  modulesScript,
  parseBootstrapBundle,
  parsePortalBundle,
  portalOwnerSecrets,
  publishAccessRelease,
  readCatalogs,
  recordAccessHistory,
  runPortalDeployment,
  runRemote,
  salesDataInput,
  seededId,
  withPortalWorkloads,
  workloadsScript,
} from './gha-bootstrap.mjs';
import { applySecrets, mergeOwnerSecrets } from './secrets.mjs';

const catalog = loadCatalog();
const readExample = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8'));
const spec = readExample('bootstrap-spec.example.json');
spec.tenants[1].accounts[0].email = 'owner@akros.example';
spec.tenants[1].legalEntity.registrationNumber = 'STABLE-AKROS';
spec.tenants[2].accounts[0].email = 'owner@n1.example';
spec.tenants[2].legalEntity.registrationNumber = 'STABLE-N1';
const emails = spec.tenants.flatMap(({ accounts }) => accounts.map(({ email }) => email));
const passwords = new Map(emails.map((email) => [email, `secret-password-of-${email}`]));
let counter = 0;
const newId = () => `00000000-0000-4000-8000-${String((counter += 1)).padStart(12, '0')}`;
const accounts = buildAccountsFile(
  { schemaVersion: 1, tenants: spec.tenants.map((tenant) => ({ ...tenant, storefronts: tenant.storefronts ?? [] })) },
  passwords,
  undefined,
  { demoIdentities: new Set(), newId },
);
const derived = storefrontServiceVariables(
  { tenants: spec.tenants.map((tenant) => ({ ...tenant, storefronts: tenant.storefronts ?? [] })) },
  accounts,
);
const example = readExample('example.config.json');
const config = validateStableConfig({
  ...example,
  variables: {
    ...example.variables,
    n1: { ...derived.n1, STOREFRONT_IMAGE_HOSTS: 'n1.example.com' },
    shop: derived.shop,
    storefront: derived.storefront,
  },
});
const secrets = {
  projectId: config.projectId,
  schemaVersion: 1,
  services: {
    app: {
      ONTOS_OWNER_SECRETS_JSON: '{"shell-super-app":{"BETTER_AUTH_SECRET":"auth-secret-value"}}',
      PARTY_REGISTRY_DATABASE_PASSWORD: 'db-password-value',
    },
    spicedb: { SPICEDB_DATABASE_PASSWORD: 'spicedb-password-value' },
  },
};
const bundleValue = (overrides = {}) => ({
  accounts,
  databaseAdminUrl: 'postgresql://db18:admin-password-value@db18:5432/db18',
  kind: 'ontos.stable.bootstrap',
  modules: {
    akros: ['demo.merchandise', 'commerce.market-catalog', 'commerce.storefront-registry', 'commerce.tax', 'integration.symmy'],
    n1: ['demo.merchandise', 'commerce.market-catalog', 'commerce.storefront-registry', 'commerce.tax'],
    sroubshop: ['demo.merchandise', 'commerce.market-catalog', 'commerce.storefront-registry', 'commerce.tax'],
  },
  projectId: config.projectId,
  salesData: ['sroubshop'],
  schemaVersion: 1,
  secrets,
  spec,
  ...overrides,
});
const parse = (value) => parseBootstrapBundle(JSON.stringify(value), { catalog, config });
const refusal = (value) => assert.throws(() => parse(value), BootstrapRunError);

test('the bundle parses against the stable config and carries every account password', () => {
  const bundle = parse(bundleValue());
  assert.equal(bundle.passwords.get('obchod@sroubshop.example'), 'secret-password-of-obchod@sroubshop.example');
  assert.deepEqual(bundle.salesData, ['sroubshop']);
  assert.deepEqual(parse(bundleValue({ salesData: undefined })).salesData, []);
});

const reducedFixture = () => {
  const value = structuredClone(config);
  for (const name of ['shop', 'n1']) {
    delete value.services[name];
    delete value.variables[name];
  }
  const reduced = validateStableConfig(value);
  const input = bundleValue({
    accounts: { ...accounts, tenants: accounts.tenants.filter(({ slug }) => slug === 'akros') },
    modules: { akros: bundleValue().modules.akros },
    salesData: [],
    spec: { ...spec, tenants: spec.tenants.filter(({ slug }) => slug === 'akros') },
  });
  return { config: reduced, input, bundle: parseBootstrapBundle(JSON.stringify(input), { catalog, config: reduced }) };
};

test('reduced bootstrap has the same AKROS identity and catalog, with no forced shop/N1 accounts', async () => {
  const reduced = reducedFixture();
  assert.deepEqual(reduced.bundle.accounts.tenants, [accounts.tenants.find(({ slug }) => slug === 'akros')]);
  assert.deepEqual(reduced.config.variables.storefront, config.variables.storefront);
  const input = salesDataInput({ apply: true, bundle: reduced.bundle, config: reduced.config, slug: 'akros' });
  assert.deepEqual(input.products, [], 'AKROS keeps its real catalog; no synthetic products');
  assert.equal(input.legalEntityId, config.variables.storefront.ONTOS_STOREFRONT_LEGAL_ENTITY_ID);
  assert.throws(() => parseBootstrapBundle(JSON.stringify(bundleValue()), { catalog, config: reduced.config }), BootstrapRunError);
  const calls = [];
  const statuses = Object.fromEntries(Object.keys(reduced.config.services).map((name) => [name, { status: 'READY_TO_DEPLOY' }]));
  const deps = {
    assertServices: async () => statuses,
    applySecrets: async () => ({ changes: [] }),
    initialize: async () => { calls.push('initialize'); return { applied: true }; },
  };
  assert.equal((await beforeApp({ apply: true, bundle: reduced.bundle, config: reduced.config, deps, log: () => {}, smtpPassword: 'smtp', tag: 't' })).initialized, true);
  statuses.app.status = 'ACTIVE';
  const existing = await beforeApp({ apply: true, bundle: reduced.bundle, config: reduced.config, deps, log: () => {}, smtpPassword: 'smtp', tag: 't' });
  assert.equal(existing.initialized, false);
  assert.deepEqual(calls, ['initialize']);
  statuses.storefront.status = 'ACTIVE';
  await assert.rejects(afterApp({ apply: true, bundle: reduced.bundle, config: reduced.config, deps: { assertServices: async () => statuses, remote: () => assert.fail('an update must never bootstrap accounts') }, log: () => {} }), BootstrapRunError);
});

test('reduced storefront key bootstrap reuses the exact existing AKROS principal and secret', async () => {
  const { config, bundle } = reducedFixture();
  const principalId = newId();
  const principal = { displayName: 'akros-storefront', key: { bindingStatus: 'active' }, kind: 'service', principalId, principalStatus: 'active' };
  const reads = [];
  const registrations = await ensureStorefrontSecrets({
    apply: true, bundle, config,
    keysDir: mkdtempSync(`${tmpdir()}/gha-dev-keys-`),
    log: () => {},
    shellClient: {
      signIn: async () => 'session',
      listManaged: async () => [principal],
      createServicePrincipal: async () => assert.fail('existing AKROS principal must be preserved'),
      issueManagedKey: async () => assert.fail('existing AKROS key must not rotate'),
    },
    store: {
      list: async (serviceId) => {
        reads.push(serviceId);
        assert.equal(serviceId, config.services.storefront);
        return [{ key: 'ONTOS_AKROS_STOREFRONT_API_KEY', content: 'existing-real-akros-key' }];
      },
      create: async () => assert.fail('no replacement service secret'),
    },
  });
  assert.deepEqual(reads, [config.services.storefront]);
  assert.equal(registrations.tenants.length, 1);
  assert.ok(registrations.tenants[0].workloads.every((entry) => entry.principalId === principalId));
});

test('a bundle of another project, identity or module set is refused', () => {
  refusal(bundleValue({ projectId: 'OTHERproject0000000000' }));
  refusal(bundleValue({ accounts: { ...accounts, tenants: accounts.tenants.slice(1) } }));
  refusal(bundleValue({ modules: { sroubshop: ['demo.nonexistent'] } }));
  refusal(bundleValue({ modules: undefined, salesData: undefined }));
  assert.throws(() => parse(bundleValue({ databaseAdminUrl: 'https://db18' })), InitializationError);
  refusal(bundleValue({ secrets: { ...secrets, services: { ...secrets.services, migrator: { SHELL_GATEWAY_ISSUER_DATABASE_PASSWORD: 'db-password-value' } } } }));
  const swapped = structuredClone(accounts);
  swapped.tenants[0].legalEntity.legalEntityId = '11111111-1111-4111-8111-111111111111';
  refusal(bundleValue({ accounts: swapped }));
  refusal(bundleValue({ modules: { ...bundleValue().modules, n1: ['demo.merchandise', 'commerce.tax'] } }));
  assert.throws(() => parseBootstrapBundle('{', { catalog, config }), BootstrapRunError);
});

const services = (status) =>
  Object.fromEntries(['app', 'storefront', 'shop', 'n1', 'spicedb', 'db18'].map((name) => [name, { status: name === 'app' ? status : 'READY_TO_DEPLOY' }]));

test('before-app stores the secrets with the SMTP password first, then initializes', async () => {
  const calls = [];
  const deps = (status, changes) => ({
    applySecrets: async ({ apply, bundle }) => {
      calls.push(['secrets', apply, bundle.services.app.SMTP_PASSWORD]);
      return { changes };
    },
    assertServices: async () => services(status),
    initialize: async ({ apply, bundle }) => {
      calls.push(['initialize', apply, bundle.services.app.SMTP_PASSWORD]);
      return { applied: apply, plan: {} };
    },
  });
  const run = (apply, status, changes) =>
    beforeApp({ apply, bundle: parse(bundleValue()), config, deps: deps(status, changes), log: () => {}, smtpPassword: 'smtp', tag: 'sales-stable/2026-11-26' });
  assert.equal((await run(true, 'READY_TO_DEPLOY', [{ action: 'create', key: 'K', service: 'app' }])).initialized, true);
  assert.deepEqual(calls.splice(0), [['secrets', true, 'smtp'], ['initialize', true, 'smtp']]);
  await run(false, 'READY_TO_DEPLOY', [{ action: 'create', key: 'K', service: 'app' }]);
  assert.deepEqual(calls.splice(0), [['secrets', false, 'smtp']]);
  await run(true, 'ACTIVE', [{ action: 'unchanged', key: 'K', service: 'app' }]);
  assert.deepEqual(calls.splice(0), [['secrets', true, 'smtp']]);
  await assert.rejects(
    beforeApp({ apply: true, bundle: parse(bundleValue()), config, deps: deps('READY_TO_DEPLOY', []), log: () => {}, smtpPassword: '', tag: 't' }), BootstrapRunError);
});

test('app container steps carry secrets only on ssh stdin, never as an argument', () => {
  const bundle = parse(bundleValue());
  const script = [
    accountsScript(bundle.accounts, true),
    modulesScript({ email: 'obchod@sroubshop.example', moduleKeys: ['demo.merchandise'], password: "it's-secret-password-value", tenantId: accounts.tenants[0].tenantId }, true),
  ].join('\n');
  const seen = [];
  runRemote(script, {
    run: (command, args, options) => {
      seen.push({ args, command, input: options.input });
      return { status: 0 };
    },
  });
  assert.deepEqual(seen.map(({ command }) => command), ['ssh-keygen', 'ssh']);
  const [keygen, ssh] = seen;
  // The runner has no SSH identity: each call presents the throwaway key it just made, and runs POSIX sh, not bash.
  assert.equal(ssh.args[ssh.args.indexOf('-i') + 1], keygen.args[keygen.args.indexOf('-f') + 1]);
  assert.deepEqual(ssh.args.slice(-2), ['app.zerops', 'sh -l -s']);
  assert.deepEqual(remoteCalls(ssh.input), [
    ['scripts/bootstrap-stage-accounts.mts'], ['scripts/bootstrap-stage-accounts.mts', '--commit'],
    ['scripts/bootstrap-stage-accounts.mts'],
    ['scripts/activate-tenant-modules.mts', '--tenant-id', accounts.tenants[0].tenantId, '--modules', 'demo.merchandise', '--mode', 'apply'],
  ]);
  assert.doesNotMatch(ssh.args.join(' '), /password|base64/u);
  const failing = (failed) => (command) => ({ status: command === failed ? 255 : 0 });
  assert.throws(() => runRemote('exit 1', { run: failing('ssh') }), BootstrapRunError);
  assert.throws(() => runRemote('exit 1', { run: failing('ssh-keygen') }), BootstrapRunError);
});

test('a withheld app container step pipes its streams and propagates the exit status', () => {
  const stdio = [];
  const answer = (command, _args, options) => {
    if (command === 'ssh') stdio.push(options.stdio);
    return command === 'ssh' ? { status: 1, stderr: 'role ontos_admin at db18', stdout: 'line' } : { status: 0 };
  };
  const result = runRemote('exit 1', { run: answer, withhold: true });
  assert.equal(result.status, 1);
  assert.deepEqual(stdio, ['pipe']);
});

test('a failed workload dry run stops the script', () => {
  const calls = remoteCalls(workloadsScript({ schemaVersion: 1, tenants: [] }, true), 3);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(-2), ['--mode', 'dry-run']);
});

test('the access release publishes on the app container, then writes the ERP editor grants; a failed publication stops it', async () => {
  const applied = accessReleaseScript(true);
  const publish = ['scripts/authorization-catalog-publish.mts', '--keep-superseded', '--application-live'];
  assert.deepEqual(remoteCalls(applied), [publish, ['scripts/demo/erp-editor-grants.mts']]);
  assert.deepEqual(remoteCalls(applied, 4), [publish]);
  const ran = [];
  const live = (status) => ({
    assertServices: async () => ({ app: { status } }),
    remote: (script) => ran.push(script),
  });
  assert.deepEqual(await publishAccessRelease({ apply: true, config, deps: live('ACTIVE'), log: () => {} }), { applied: true });
  assert.deepEqual(remoteCalls(ran[0]), [publish, ['scripts/demo/erp-editor-grants.mts']]);
  await assert.rejects(publishAccessRelease({ apply: true, config, deps: live('STOPPED'), log: () => {} }), BootstrapRunError);
  assert.equal(ran.length, 1);
});

test('DEV checks both plans, preserves protected refusal and never runs an unverified CLI', (t) => {
  const bin = mkdtempSync(`${tmpdir()}/gha-check-`);
  t.after(() => rmSync(bin, { force: true, recursive: true }));
  writeFileSync(`${bin}/node`, `#!/bin/sh
printf '%s\\0' "$@" >> "$CALLS"
printf '\\0' >> "$CALLS"
case "$*" in
  *--keep-superseded) echo refusal >&2; exit "$HELD" ;;
  *--check) echo impact >&2; exit "$CANDIDATE" ;;
esac
`, { mode: 0o755 });
  mkdirSync(`${bin}/scripts/demo`, { recursive: true });
  for (const file of ['authorization-catalog-publish.mts', 'demo/erp-editor-grants.mts', 'demo/register-stage-workloads.mts']) {
    copyFileSync(new URL(`../../app/scripts/${file}`, import.meta.url), `${bin}/scripts/${file}`);
  }
  const script = accessReleaseScript(false).replace('cd /var/www/app', 'cd .');
  const run = (held, candidate, input = script) => spawnSync('sh', [], {
    cwd: bin,
    encoding: 'utf8',
    env: { CALLS: `${bin}/calls`, PATH: `${bin}:${process.env.PATH}`, HELD: String(held), CANDIDATE: String(candidate) },
    input,
  });
  for (const [held, candidate] of [[4, 0], [4, 2], [0, 2], [0, 0]]) {
    writeFileSync(`${bin}/calls`, '');
    const result = run(held, candidate);
    assert.equal(result.status, held || candidate);
    assert.deepEqual(readFileSync(`${bin}/calls`, 'utf8').split('\0\0').filter(Boolean).map((args) => args.split('\0')), [
      ['scripts/authorization-catalog-publish.mts', '--check', '--keep-superseded'],
      ['scripts/authorization-catalog-publish.mts', '--check'],
      ...(held || candidate ? [] : [['scripts/demo/erp-editor-grants.mts', '--dry-run']]),
    ]);
  }
  const history = accessHistoryScript('{}', false).replace('cd /var/www/app', 'cd .');
  const resume = accessHistoryScript('{}', true, true).replace('cd /var/www/app', 'cd .');
  writeFileSync(`${bin}/calls`, '');
  writeFileSync(`${bin}/scripts/demo/register-stage-workloads.mts`, 'stale');
  assert.equal(run(0, 0, resume).status, 1);
  writeFileSync(`${bin}/scripts/authorization-catalog-publish.mts`, 'stale');
  assert.equal(run(0, 0, history).status, 1);
  assert.equal(run(0, 0, script).status, 1);
  assert.equal(readFileSync(`${bin}/calls`).length, 0);
});

test('the historical recording sends the catalog on stdin, skips a file that reproduces no release', (t) => {
  const text = '{"marker":"catalog-content-marker"}';
  const script = accessHistoryScript(text, true);
  const bin = mkdtempSync(`${tmpdir()}/gha-node-`);
  const dir = mkdtempSync(`${tmpdir()}/gha-seen-`);
  t.after(() => {
    for (const path of [bin, dir]) rmSync(path, { force: true, recursive: true });
  });
  const run = () =>
    spawnSync('sh', [], {
      input: script.replace('cd /var/www/app', 'cd .'),
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, SEEN: dir },
    });
  writeFileSync(
    `${bin}/node`,
    [
      '#!/bin/sh',
      'cp "$3" "$SEEN/catalog.json"',
      'echo "Release r1: a.b governs x.y"',
      'echo "Recorded 1 field path(s) for release(s) r1. Releases still without paths: none."',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const recorded = run();
  assert.equal(recorded.status, 0);
  assert.equal(readFileSync(`${dir}/catalog.json`, 'utf8'), text);
  writeFileSync(
    `${bin}/node`,
    '#!/bin/sh\necho "Access catalog publication failed: access_catalog_release_declarations_refused: These declarations did not produce any release that lacks field paths; nothing was recorded. Releases still without paths: none." >&2\nexit 1\n',
    { mode: 0o755 },
  );
  const refused = run();
  assert.equal(refused.status, 0);
  writeFileSync(`${bin}/node`, '#!/bin/sh\necho "Access catalog publication failed: access_catalog_release_declarations_refused: invalid history" >&2\nexit 1\n');
  assert.equal(run().status, 1);
  writeFileSync(`${bin}/node`, '#!/bin/sh\necho "Access catalog publication failed: database unavailable" >&2\nexit 3\n', {
    mode: 0o755,
  });
  const broken = run();
  assert.equal(broken.status, 3);
});

test('historical recording covers a release once any catalog matched it and fails while one stays without paths', async () => {
  const scripts = [];
  const outputs = [];
  const deps = {
    assertServices: async () => ({ app: { status: 'ACTIVE' } }),
    remote: (script) => {
      scripts.push(script);
      return outputs.shift();
    },
  };
  const log = () => {};
  const catalogs = [
    { name: '0001.json', text: '{"catalog":"first"}' },
    { name: '0002.json', text: '{"catalog":"second"}' },
    { name: '0003.json', text: '{"catalog":"third"}' },
  ];
  outputs.push(
    'No match. Releases still without paths: none.',
    'Recorded 2 field path(s) for release(s) r1. Releases still without paths: r2.',
    'Recorded 1 field path(s) for release(s) r2. Releases still without paths: none.',
  );
  assert.deepEqual(await recordAccessHistory({ apply: true, catalogs, config, deps, log }), {
    applied: true,
    files: 3,
    matchedFiles: ['0002.json', '0003.json'],
    releasesWithoutPaths: [],
  });
  assert.equal(scripts.length, 3);
  outputs.push(
    'Would record 1 field path(s) for release(s) r1. Releases still without paths: r2.',
    'Would record 1 field path(s) for release(s) r2. Releases still without paths: r1.',
  );
  assert.deepEqual(
    (await recordAccessHistory({ apply: false, catalogs: catalogs.slice(0, 2), config, deps, log })).releasesWithoutPaths,
    [],
  );
  outputs.push('Would record 1 field path(s) for release(s) r1. Releases still without paths: r2.');
  await assert.rejects(recordAccessHistory({ apply: false, catalogs: catalogs.slice(0, 1), config, deps, log }), BootstrapRunError);
  outputs.push('No match. Releases still without paths: r2.', 'No match. Releases still without paths: none.');
  await assert.rejects(recordAccessHistory({ apply: false, catalogs: catalogs.slice(0, 2), config, deps, log }), BootstrapRunError);
  outputs.push('garbage');
  await assert.rejects(recordAccessHistory({ apply: true, catalogs: catalogs.slice(0, 1), config, deps, log }), BootstrapRunError);
  outputs.push('No match. Releases still without paths: none.', 'No match. Releases still without paths: none.');
  assert.deepEqual(
    (await recordAccessHistory({ apply: true, catalogs: catalogs.slice(0, 2), config, deps, log })).matchedFiles,
    [],
  );
  const stopped = {
    assertServices: async () => ({ app: { status: 'STOPPED' } }),
    remote: () => {
      throw new Error('remote must not run');
    },
  };
  await assert.rejects(recordAccessHistory({ apply: true, catalogs, config, deps: stopped, log }), BootstrapRunError);
});

test('access-history needs exactly its catalogs directory and reads only NNNN.json in order', async () => {
  await assert.rejects(main(['access-history', '--config', 'missing.json'], { env: {} }), BootstrapRunError);
  await assert.rejects(main(['access-release', '--config', 'missing.json', '--catalogs', 'x'], { env: {} }), BootstrapRunError);
  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-release-catalogs-'));
  try {
    writeFileSync(path.join(directory, '0002.json'), 'two');
    writeFileSync(path.join(directory, '0001.json'), 'one');
    writeFileSync(path.join(directory, 'notes.txt'), 'ignored');
    writeFileSync(path.join(directory, '10.json'), 'ignored too');
    assert.deepEqual(readCatalogs(directory), [
      { name: '0001.json', text: 'one' },
      { name: '0002.json', text: 'two' },
    ]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test('the workload plan fingerprint is read from the dry run output', () => {
  const fingerprint = 'ab'.repeat(32);
  const calls = remoteCalls(workloadsScript({ schemaVersion: 1, tenants: [] }, true), 0, fingerprint);
  assert.deepEqual(calls.map((args) => args[args.indexOf('--mode') + 1]), ['dry-run', 'apply', 'verify']);
  assert.deepEqual(calls[1].slice(-2), ['--reviewed-plan-sha256', fingerprint]);
});

test('storefront keys already on Zerops are reused, new ones go straight to their service', async () => {
  const bundle = parse(bundleValue());
  const principals = new Map([
    ['sroubshop-storefront', { displayName: 'sroubshop-storefront', key: { bindingStatus: 'active' }, kind: 'service', principalId: newId(), principalStatus: 'active' }],
  ]);
  const shellClient = {
    createServicePrincipal: async (cookie, displayName) => {
      const principalId = newId();
      principals.set(displayName, { displayName, key: null, kind: 'service', principalId, principalStatus: 'active' });
      return principalId;
    },
    issueManagedKey: async (cookie, principalId, name) => {
      principals.get(name).key = { bindingStatus: 'active' };
      return `issued-${name}`;
    },
    listManaged: async () => [...principals.values()],
    signIn: async () => 'session',
  };
  const stored = [];
  const store = {
    create: async (serviceId, key, content) => stored.push([serviceId, key, content]),
    list: async (serviceId) => (serviceId === config.services.shop ? [{ content: 'held-shop-key', id: 'x', key: 'ONTOS_AKROS_STOREFRONT_API_KEY' }] : []),
  };
  const keysDir = mkdtempSync(`${tmpdir()}/gha-keys-`);
  const registrations = await ensureStorefrontSecrets({ apply: true, bundle, config, keysDir, log: () => {}, shellClient, store });
  assert.deepEqual(stored, [
    [config.services.storefront, 'ONTOS_AKROS_STOREFRONT_API_KEY', 'issued-akros-storefront'],
    [config.services.n1, 'ONTOS_N1_STOREFRONT_API_KEY', 'issued-n1-storefront'],
  ]);
  assert.equal(registrations.tenants.length, 3);
});

test('after-app dry run reads the accounts plan only; sales data addresses stable records', async () => {
  const bundle = parse(bundleValue());
  const scripts = [];
  const result = await afterApp({
    apply: false,
    bundle,
    config,
    deps: { assertServices: async () => services('ACTIVE'), remote: (script) => scripts.push(script) },
    log: () => {},
  });
  assert.equal(result.applied, false);
  assert.deepEqual(scripts.map((script) => remoteCalls(script)), [[['scripts/bootstrap-stage-accounts.mts']]]);
  await assert.rejects(
    afterApp({ apply: true, bundle, config, deps: { assertServices: async () => services('READY_TO_DEPLOY') }, log: () => {} }), BootstrapRunError);
  const input = salesDataInput({ apply: true, bundle, config, slug: 'sroubshop' });
  assert.equal(input.marketId, seededId(accounts.tenants[0].tenantId, 'market:SROUBSHOP-CZ'));
  assert.equal(input.storefrontAppId, 'sroubshop-storefront');
  assert.equal(input.email, 'obchod@sroubshop.example');
  assert.match(input.marketId, /^[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u);
});

test('every storefront gets its own Czech market; only salesData tenants get synthetic products', () => {
  const bundle = parse(bundleValue());
  const setup = (slug) => salesDataInput({ apply: true, bundle, config, slug });
  const byTenant = (slug) => accounts.tenants.find((tenant) => tenant.slug === slug);
  const akros = setup('akros');
  assert.equal(akros.storefrontAppId, 'akros-storefront');
  assert.equal(akros.tenantId, byTenant('akros').tenantId);
  assert.equal(akros.legalEntityId, byTenant('akros').legalEntity.legalEntityId);
  assert.equal(akros.email, 'owner@akros.example');
  assert.deepEqual(akros.market.code, 'AKROS-CZ');
  assert.deepEqual(akros.market.locales, ['cs']);
  assert.equal(akros.marketId, seededId(byTenant('akros').tenantId, 'market:AKROS-CZ'));
  assert.deepEqual(akros.products, [], 'AKROS products come from Symmy');
  const n1 = setup('n1');
  assert.equal(n1.storefrontAppId, 'n1-storefront');
  assert.equal(n1.market.code, 'N1-CZ');
  assert.deepEqual(n1.market.locales, ['cs', 'en'], 'N1 serves /cs and /en from one market');
  assert.deepEqual(n1.products, []);
  assert.equal(setup('sroubshop').products.length, 8);
  assert.notEqual(n1.marketId, akros.marketId);
  assert.notEqual(n1.associationId, akros.associationId);
  assert.equal(parse(bundleValue({ salesData: [] })).salesData.length, 0);
  assert.deepEqual(salesDataInput({ apply: true, bundle: parse(bundleValue({ salesData: [] })), config, slug: 'sroubshop' }).products, []);
});

test('each storefront tenant gets one native Commerce portal key, kept in the app owner secrets', async () => {
  const bundle = parse(bundleValue());
  const principals = new Map();
  const issued = [];
  const shellClient = {
    createServicePrincipal: async (cookie, displayName) => {
      const principalId = newId();
      principals.set(cookie, [{ displayName, key: null, kind: 'service', principalId, principalStatus: 'active' }]);
      return principalId;
    },
    issueManagedKey: async (cookie, principalId, name) => {
      const key = `portal-key-${cookie}`;
      principals.get(cookie)[0].key = {
        authBindingId: `binding-${cookie}`,
        bindingStatus: 'active',
        start: key.slice(0, 6),
      };
      issued.push(name);
      return key;
    },
    listManaged: async (cookie) => principals.get(cookie) ?? [],
    signIn: async (email) => email,
  };
  let owners = { 'shell-super-app': { BETTER_AUTH_SECRET: 'auth' } };
  const store = { list: async () => [{ content: JSON.stringify(owners), id: 'o', key: 'ONTOS_OWNER_SECRETS_JSON' }] };
  const persisted = [];
  const persist = async (credentials) => persisted.push(Object.keys(credentials).length);
  const resume = () => ensureCommercePortal({ resume: true, bundle, config, log: () => {}, persist, shellClient, store });
  await assert.rejects(resume(), operationalError);
  assert.equal(principals.size, 0);
  assert.deepEqual(persisted, []);
  const first = await ensureCommercePortal({ bundle, config, log: () => {}, persist, shellClient, store });
  assert.equal(issued.length, 3);
  assert.deepEqual(persisted, [1, 2, 3], 'each key is stored as soon as it is issued');
  assert.deepEqual(first.credentials[accounts.tenants[0].tenantId], {
    coreIdentityApiKey: 'portal-key-obchod@sroubshop.example',
    gatewayApiKey: 'portal-key-obchod@sroubshop.example',
  });
  const secrets = portalOwnerSecrets(first.credentials, { deployment: { d: 1 }, verification: { v: 1 } });
  owners = { ...owners, ...secrets };
  assert.equal((await resume()).changed, false);
  const again = await ensureCommercePortal({ bundle, config, log: () => {}, persist, shellClient, store });
  assert.equal(issued.length, 3);
  assert.deepEqual(persisted, [1, 2, 3]);
  assert.deepEqual(again.credentials, first.credentials);
  const akros = accounts.tenants.find(({ slug }) => slug === 'akros');
  const id = newId();
  const clients = principals.get(akros.accounts.find(({ grants }) => grants.owner).email);
  clients.push({ displayName: 'akros-storefront-client', principalId: id, kind: 'service', principalStatus: 'active', key: { bindingStatus: 'active' } });
  const channelStore = { list: (/** @type {string} */ service) => service === config.services.storefront ? [{ key: 'ONTOS_STOREFRONT_CLIENT_ID', content: id }] : store.list() };
  const reconcile = () => ensureCommercePortal({ bundle, config, log: () => {}, persist, shellClient, store: channelStore });
  const channel = await reconcile();
  const enrolled = withPortalWorkloads({ tenants: accounts.tenants.map(({ tenantId }) => ({ tenantId, workloads: [] })) }, channel.workloads);
  assert.deepEqual(enrolled.tenants.flatMap(({ tenantId, workloads }) => workloads.filter(({ principalId }) => principalId === id).map(({ workloadKey }) => [tenantId, workloadKey])), [[akros.tenantId, 'core.identity-provider']]);
  clients.pop();
  await assert.rejects(reconcile(), operationalError);
  owners = { 'shell-super-app': { BETTER_AUTH_SECRET: 'auth' } };
  await assert.rejects(resume(), operationalError);
  assert.equal(issued.length, 3);
  assert.deepEqual(persisted, [1, 2, 3]);
  await assert.rejects(ensureCommercePortal({ bundle, config, log: () => {}, persist, shellClient, store }), operationalError);
  const registrations = withPortalWorkloads(
    { schemaVersion: 1, tenants: [{ ownerPrincipalId: 'o', tenantId: accounts.tenants[0].tenantId, workloads: [] }] },
    first.workloads,
  );
  assert.deepEqual(
    registrations.tenants[0].workloads.map(({ workloadKey }) => workloadKey),
    ['core.identity-provider'],
  );
});

test('owner-keys adds only the generated keys the stored owner secrets lack and never replaces one', async () => {
  const stored = { 'commerce-storefront-api': { ONTOS_STOREFRONT_CURSOR_KEY: 'kept-cursor' } };
  let entries = [{ content: JSON.stringify(stored), id: 'o', key: 'ONTOS_OWNER_SECRETS_JSON' }];
  const store = {
    create: async (_service, key, content) => { entries = [{ content, id: 'n', key }]; },
    list: async () => entries.map((entry) => ({ ...entry })),
    remove: async (id) => { entries = entries.filter((entry) => entry.id !== id); },
  };
  const proven = [];
  const assertServices = async (checked) => { proven.push(checked.projectId); };
  const run = (apply) =>
    ensureOwnerKeys({
      apply,
      config,
      deps: { applySecrets: (input) => applySecrets({ ...input, assertServices, store }), assertServices, store },
      log: () => {},
    });
  assert.deepEqual(await run(false), { added: ['commerce-search.COMMERCE_SEARCH_PREVIEW_KEYS'], applied: false });
  assert.equal(entries[0].content, JSON.stringify(stored), 'a dry run writes nothing');
  assert.deepEqual(await run(true), { added: ['commerce-search.COMMERCE_SEARCH_PREVIEW_KEYS'], applied: true });
  const owners = JSON.parse(entries[0].content);
  assert.equal(owners['commerce-storefront-api'].ONTOS_STOREFRONT_CURSOR_KEY, 'kept-cursor');
  const preview = owners['commerce-search'].COMMERCE_SEARCH_PREVIEW_KEYS;
  assert.equal(JSON.parse(preview).length, 1);
  assert.deepEqual(await run(true), { added: [], applied: false });
  assert.equal(JSON.parse(entries[0].content)['commerce-search'].COMMERCE_SEARCH_PREVIEW_KEYS, preview, 'a stored key is kept');
  assert.ok(proven.length >= 3 && proven.every((id) => id === config.projectId), 'the project is proven before every read');
  entries = [];
  await assert.rejects(run(true), operationalError);
});

test('a Commerce portal key issued before a failure is stored, so the rerun goes on instead of refusing it', async () => {
  const bundle = parse(bundleValue());
  const principals = new Map();
  let failOn = 'owner@akros.example';
  const shellClient = {
    createServicePrincipal: async (cookie, displayName) => {
      const principalId = newId();
      principals.set(cookie, [{ displayName, key: null, kind: 'service', principalId, principalStatus: 'active' }]);
      return principalId;
    },
    issueManagedKey: async (cookie) => {
      if (cookie === failOn) throw new Error('Shell answered HTTP 503');
      const key = `portal-key-${cookie}`;
      principals.get(cookie)[0].key = {
        authBindingId: `binding-${cookie}`,
        bindingStatus: 'active',
        start: key.slice(0, 6),
      };
      return key;
    },
    listManaged: async (cookie) => principals.get(cookie) ?? [],
    signIn: async (email) => email,
  };
  let owners = { 'shell-super-app': { BETTER_AUTH_SECRET: 'auth' } };
  const store = { list: async () => [{ content: JSON.stringify(owners), id: 'o', key: 'ONTOS_OWNER_SECRETS_JSON' }] };
  const persist = async (credentials) => {
    owners = { ...owners, 'commerce-customer-context': { COMMERCE_TENANT_CREDENTIALS: JSON.stringify(credentials) } };
  };
  const run = () => ensureCommercePortal({ bundle, config, log: () => {}, persist, shellClient, store });
  await assert.rejects(run(), operationalError);
  failOn = undefined;
  const rerun = await run();
  assert.deepEqual(Object.keys(rerun.credentials).sort(), accounts.tenants.map(({ tenantId }) => tenantId).sort());
});

test('storefront keys issued before a failure reach their services', async () => {
  const bundle = parse(bundleValue());
  const shellClient = {
    createServicePrincipal: async () => newId(),
    issueManagedKey: async (cookie, principalId, name) => {
      if (name === 'akros-storefront') throw new Error('Shell answered HTTP 503');
      return `issued-${name}`;
    },
    listManaged: async () => [],
    signIn: async () => 'session',
  };
  const stored = [];
  const store = { create: async (serviceId, key, content) => stored.push([serviceId, key, content]), list: async () => [] };
  const keysDir = mkdtempSync(`${tmpdir()}/gha-keys-`);
  await assert.rejects(ensureStorefrontSecrets({ apply: true, bundle, config, keysDir, log: () => {}, shellClient, store }), operationalError);
  assert.deepEqual(stored, [[config.services.shop, 'ONTOS_AKROS_STOREFRONT_API_KEY', 'issued-sroubshop-storefront']]);
});

/**
 * A Shell that remembers each tenant owner's principals, keys and revocations. `events` is the order of its writes; a
 * revoked key is no longer listed (the Shell lists only active and disabled keys).
 */
const portalShell = () => {
  const principals = new Map();
  const events = [];
  const find = (cookie, principalId) => principals.get(cookie).find((principal) => principal.principalId === principalId);
  return {
    createServicePrincipal: async (cookie, displayName) => {
      const principalId = newId();
      principals.set(cookie, [...(principals.get(cookie) ?? []), { displayName, key: null, kind: 'service', principalId, principalStatus: 'active' }]);
      events.push(`create ${displayName} ${cookie}`);
      return principalId;
    },
    events,
    issueManagedKey: async (cookie, principalId, name) => {
      const secret = `new-key-${cookie}`;
      find(cookie, principalId).key = { authBindingId: `new-binding-${cookie}`, bindingStatus: 'active', name, start: secret.slice(0, 6) };
      events.push(`issue ${name} ${cookie}`);
      return secret;
    },
    listManaged: async (cookie) => structuredClone(principals.get(cookie) ?? []),
    principals,
    revokeManagedKey: async (cookie, { authBindingId, expectedStatus, principalId }) => {
      const principal = find(cookie, principalId);
      assert.equal(principal.key.authBindingId, authBindingId);
      assert.equal(principal.key.bindingStatus, expectedStatus);
      principal.key = null;
      events.push(`revoke ${principal.displayName} ${cookie}`);
    },
    seed: (cookie, displayName, secret, bindingStatus = 'active') => {
      principals.set(cookie, [
        ...(principals.get(cookie) ?? []),
        {
          displayName,
          key: { authBindingId: `${displayName}-binding-${cookie}`, bindingStatus, start: secret.slice(0, 6) },
          kind: 'service',
          principalId: newId(),
          principalStatus: 'active',
        },
      ]);
    },
    signIn: async (email) => email,
  };
};

const portalOwnerEmails = (bundle) =>
  bundle.spec.tenants
    .filter(({ storefronts }) => storefronts.length > 0)
    .map(({ slug }) => bundle.accounts.tenants.find((tenant) => tenant.slug === slug))
    .map((written) => ({ email: written.accounts.find(({ grants }) => grants.owner).email, tenantId: written.tenantId }));

/** The app's stored owner secrets with these tenant credentials, as a store the reconcile reads. */
const portalStore = (credentials) => {
  const state = {
    content: mergeOwnerSecrets(
      undefined,
      JSON.stringify({
        'commerce-customer-context': { COMMERCE_TENANT_CREDENTIALS: JSON.stringify(credentials) },
        'shell-super-app': { BETTER_AUTH_SECRET: 'auth' },
      }),
    ),
    /** Stores owner secrets as secrets.mjs applySecrets does; true when they changed what is held. */
    merge: (owners) => {
      const next = mergeOwnerSecrets(state.content, owners);
      const changed = next !== state.content;
      state.content = next;
      return changed;
    },
  };
  state.store = { list: async () => [{ content: state.content, id: 'o', key: 'ONTOS_OWNER_SECRETS_JSON' }] };
  return state;
};

/** A project upgraded from the release whose portal was the token-only `commerce-portal` principal and key. */
const legacyPortal = () => {
  const bundle = parse(bundleValue());
  const shell = portalShell();
  const credentials = {};
  for (const { email, tenantId } of portalOwnerEmails(bundle)) {
    shell.seed(email, 'commerce-portal', `legacy-key-${email}`);
    credentials[tenantId] = { coreIdentityApiKey: `legacy-key-${email}`, gatewayApiKey: `legacy-key-${email}` };
  }
  return { bundle, credentials, shell, state: portalStore(credentials) };
};

const reconcile = ({ bundle, shell, state }, persisted = []) =>
  ensureCommercePortal({
    bundle,
    config,
    log: () => {},
    persist: async (credentials) => {
      shell.events.push('store');
      persisted.push(structuredClone(credentials));
      state.merge(JSON.stringify({ 'commerce-customer-context': { COMMERCE_TENANT_CREDENTIALS: JSON.stringify(credentials) } }));
    },
    shellClient: shell,
    store: state.store,
  });

test('a tenant on the token-only commerce-portal principal gets a new principal and key, stored before the old key is revoked', async () => {
  const project = legacyPortal();
  const { bundle, shell } = project;
  const persisted = [];
  const plan = await reconcile(project, persisted);
  const owners = portalOwnerEmails(bundle);
  assert.equal(plan.changed, true);
  assert.equal(plan.retired.length, owners.length);
  assert.deepEqual(
    plan.workloads.map(({ displayName }) => displayName),
    owners.map(() => 'commerce-identity-provider'),
  );
  for (const { email, tenantId } of owners) {
    assert.deepEqual(plan.credentials[tenantId], { coreIdentityApiKey: `new-key-${email}`, gatewayApiKey: `new-key-${email}` });
  }
  assert.equal(persisted.length, owners.length, 'each new key is stored as soon as it is issued');
  assert.equal(shell.events.filter((event) => event.startsWith('revoke')).length, 0, 'nothing is revoked while planning');
  await retireLegacyPortals({ log: () => {}, retired: plan.retired, shellClient: shell });
  const lastStore = shell.events.lastIndexOf('store');
  const firstRevoke = shell.events.findIndex((event) => event.startsWith('revoke'));
  assert.ok(lastStore < firstRevoke, `every new key is stored before the first old key is revoked: ${shell.events.join(', ')}`);
  assert.deepEqual(
    shell.events.filter((event) => event.startsWith('revoke')),
    owners.map(({ email }) => `revoke commerce-portal ${email}`),
  );
});

test('the Commerce portal reconcile is idempotent: once reconciled, a rerun issues, stores and revokes nothing', async () => {
  const project = legacyPortal();
  const plan = await reconcile(project);
  await retireLegacyPortals({ log: () => {}, retired: plan.retired, shellClient: project.shell });
  const before = [...project.shell.events];
  const persisted = [];
  const again = await reconcile(project, persisted);
  assert.equal(again.changed, false);
  assert.deepEqual(again.retired, []);
  assert.deepEqual(again.credentials, plan.credentials);
  assert.deepEqual(persisted, []);
  assert.deepEqual(project.shell.events, before);
});

test('a reconcile cut off after storing the new keys goes on to revoke the old ones, issuing nothing again', async () => {
  const project = legacyPortal();
  await reconcile(project);
  const issued = project.shell.events.filter((event) => event.startsWith('issue')).length;
  const persisted = [];
  const again = await reconcile(project, persisted);
  assert.equal(again.changed, true, 'the app still has to restart and the old keys are still live');
  assert.equal(again.retired.length, portalOwnerEmails(project.bundle).length);
  assert.equal(project.shell.events.filter((event) => event.startsWith('issue')).length, issued);
  assert.deepEqual(persisted, []);
});

test('a disabled legacy key is revoked with the status the Shell reports', async () => {
  const bundle = parse(bundleValue());
  const shell = portalShell();
  const credentials = {};
  for (const { email, tenantId } of portalOwnerEmails(bundle)) {
    shell.seed(email, 'commerce-portal', `legacy-key-${email}`, 'disabled');
    credentials[tenantId] = { coreIdentityApiKey: `legacy-key-${email}`, gatewayApiKey: `legacy-key-${email}` };
  }
  const project = { bundle, shell, state: portalStore(credentials) };
  const plan = await reconcile(project);
  await retireLegacyPortals({ log: () => {}, retired: plan.retired, shellClient: shell });
  assert.equal(shell.events.filter((event) => event.startsWith('revoke')).length, plan.retired.length);
});

test('the Commerce portal reconcile refuses stored credentials that do not match the Shell, issuing and revoking nothing', async () => {
  const refuse = async (mutate) => {
    const project = legacyPortal();
    mutate(project);
    await assert.rejects(reconcile(project), operationalError);
    assert.deepEqual(
      project.shell.events.filter((event) => /^(create|issue|revoke|store)/u.test(event)),
      [],
      'must stop before the first write',
    );
  };
  const [first] = portalOwnerEmails(legacyPortal().bundle);
  const set = (project, tenantId, value) => {
    project.state = portalStore({ ...project.credentials, [tenantId]: value });
  };
  // A malformed entry or value is never guessed at.
  await refuse((project) => set(project, first.tenantId, { coreIdentityApiKey: '', gatewayApiKey: '' }));
  await refuse((project) => set(project, first.tenantId, 'a string'));
  await refuse((project) => {
    project.state.store = { list: async () => [{ content: JSON.stringify({ 'commerce-customer-context': { COMMERCE_TENANT_CREDENTIALS: '{' } }), id: 'o', key: 'ONTOS_OWNER_SECRETS_JSON' }] };
  });
  await refuse((project) => {
    project.state.store = { list: async () => [{ content: JSON.stringify({ 'commerce-customer-context': { COMMERCE_TENANT_CREDENTIALS: '[]' } }), id: 'o', key: 'ONTOS_OWNER_SECRETS_JSON' }] };
  });
  // A key the Shell names no prefix for could be the stored one; it is never guessed at.
  await refuse((project) => {
    for (const principals of project.shell.principals.values()) for (const principal of principals) principal.key.start = null;
  });
  // Two principals whose keys the stored credential could be, and a principal that is no active service principal.
  await refuse((project) => project.shell.seed(first.email, 'other-service', 'legacy-second-key'));
  await refuse((project) => {
    for (const principal of project.shell.principals.get(first.email)) principal.kind = 'agent';
  });
  // A key of the new principal that the app does not hold, and a held key that is not the new principal's.
  await refuse((project) => {
    project.state = portalStore({});
    project.shell.seed(first.email, 'commerce-identity-provider', 'someone-elses-key');
  });
  await refuse((project) => project.shell.seed(first.email, 'commerce-identity-provider', 'someone-elses-key'));
});

/**
 * STABLE as it is: the portal principals carry the names their creators gave them, and the demo tenant's owner signs in
 * with a demo fixture login. Each tenant also holds storefront principals and a keyless one, which are never touched.
 */
const stableLikeProject = () => {
  const demoOwner = 'obchod@demo.ontos';
  const stableSpec = {
    ...spec,
    tenants: spec.tenants.map((tenant) =>
      tenant.slug === 'sroubshop'
        ? { ...tenant, accounts: tenant.accounts.map((account) => (account.owner ? { ...account, email: demoOwner } : account)) }
        : tenant,
    ),
  };
  const stablePasswords = new Map(stableSpec.tenants.flatMap(({ accounts: list }) => list.map(({ email }) => [email, `secret-password-of-${email}`])));
  const stableAccounts = buildAccountsFile(
    { schemaVersion: 1, tenants: stableSpec.tenants.map((tenant) => ({ ...tenant, storefronts: tenant.storefronts ?? [] })) },
    stablePasswords,
    undefined,
    { demoIdentities: new Set(), newId },
  );
  const text = JSON.stringify(bundleValue({ accounts: stableAccounts, spec: stableSpec }));
  const bundle = parsePortalBundle(text, { catalog, config });
  const shell = portalShell();
  const credentials = {};
  const legacyNames = { akros: 'akros-playground-commerce-portal', n1: 'n1-commerce-portal', sroubshop: 'Commerce · zákaznický portál' };
  for (const { email, tenantId } of portalOwnerEmails(bundle)) {
    const slug = stableAccounts.tenants.find((tenant) => tenant.tenantId === tenantId).slug;
    shell.seed(email, `${slug}-storefront`, `storefront-key-${email}`);
    shell.seed(email, legacyNames[slug], `legacy-key-${email}`);
    shell.seed(email, 'unused-service', 'unused-key');
    shell.principals.get(email).at(-1).key = null;
    credentials[tenantId] = { coreIdentityApiKey: `legacy-key-${email}`, gatewayApiKey: `legacy-key-${email}` };
  }
  return { bundle, credentials, demoOwner, legacyNames, shell, state: portalStore(credentials), text };
};

test('the portal bundle may sign in to an existing demo fixture login that provisioning refuses', () => {
  const { demoOwner, text } = stableLikeProject();
  assert.throws(() => parseBootstrapBundle(text, { catalog, config }), StableConfigError);
  const bundle = parsePortalBundle(text, { catalog, config });
  assert.equal(bundle.passwords.get(demoOwner), `secret-password-of-${demoOwner}`);
  assert.throws(() => parseBootstrapBundle(text.replace('obchod@demo.ontos', 'obchod@ontos.demo'), { catalog, config }), StableConfigError);
  assert.ok(parsePortalBundle(text.replaceAll('obchod@demo.ontos', 'admin@n1.ontos.demo'), { catalog, config }), 'a subdomain of the demo domain is no demo fixture login');
});

test('each tenant\'s legacy portal is the principal holding the stored key, whatever it is named, and nothing else is revoked', async () => {
  const project = stableLikeProject();
  const { bundle, legacyNames, shell } = project;
  const plan = await reconcile(project);
  assert.equal(plan.changed, true);
  assert.deepEqual(
    plan.retired.map(({ principal }) => principal.displayName).sort(),
    Object.values(legacyNames).sort(),
  );
  assert.deepEqual(
    shell.events.filter((event) => event.startsWith('create')).map((event) => event.split(' ')[1]),
    ['commerce-identity-provider', 'commerce-identity-provider', 'commerce-identity-provider'],
  );
  await retireLegacyPortals({ log: () => {}, retired: plan.retired, shellClient: shell });
  const revoked = shell.events.filter((event) => event.startsWith('revoke')).map((event) => event.slice('revoke '.length, event.lastIndexOf(' ')));
  assert.deepEqual(revoked.sort(), Object.values(legacyNames).sort());
  for (const { email } of portalOwnerEmails(bundle)) {
    const keyed = shell.principals.get(email).filter(({ key }) => key !== null).map(({ displayName }) => displayName);
    assert.equal(keyed.length, 2, 'the storefront principal and the new portal principal keep their keys');
    assert.ok(keyed.some((name) => name.endsWith('-storefront')) && keyed.includes('commerce-identity-provider'));
  }
  const again = await reconcile(project);
  assert.deepEqual([again.changed, again.retired], [false, []], 'a rerun after the revocation changes nothing');
});

test('a reconcile cut off before the old key is revoked still finds that key by the name of the new one', async () => {
  const project = stableLikeProject();
  await reconcile(project);
  const issued = project.shell.events.filter((event) => event.startsWith('issue')).length;
  const again = await reconcile(project);
  assert.equal(again.changed, true);
  assert.deepEqual(
    again.retired.map(({ principal }) => principal.displayName).sort(),
    Object.values(project.legacyNames).sort(),
  );
  assert.equal(project.shell.events.filter((event) => event.startsWith('issue')).length, issued);
});

test('stored credentials that no listed key is are dead: a fresh key replaces them and nothing is revoked', async () => {
  const project = legacyPortal();
  const [first] = portalOwnerEmails(project.bundle);
  project.state = portalStore({ ...project.credentials, [first.tenantId]: { coreIdentityApiKey: 'unrelated-key', gatewayApiKey: 'unrelated-key' } });
  const plan = await reconcile(project);
  assert.deepEqual(plan.credentials[first.tenantId], { coreIdentityApiKey: `new-key-${first.email}`, gatewayApiKey: `new-key-${first.email}` });
  assert.equal(plan.retired.some(({ slug }) => slug === project.bundle.accounts.tenants.find(({ tenantId }) => tenantId === first.tenantId).slug), false);
  assert.equal(plan.retired.length, portalOwnerEmails(project.bundle).length - 1, 'the other tenants still retire their legacy portals');
  const again = await reconcile(project);
  assert.equal(again.credentials[first.tenantId].coreIdentityApiKey, `new-key-${first.email}`);
});

test('a revocation without a managed key to revoke is refused', async () => {
  const principal = { key: { authBindingId: '', bindingStatus: 'revoked' }, principalId: 'p' };
  await assert.rejects(
    retireLegacyPortals({ log: () => {}, retired: [{ cookie: 'c', principal, slug: 'akros' }], shellClient: { revokeManagedKey: async () => assert.fail('revoked') } }), operationalError);
});

const commercePortalDeps = (project, calls) => ({
  applySecrets: (input) => applySecrets({
    ...input,
    assertServices: async () => {},
    store: {
      ...project.state.store,
      remove: async () => calls.push('remove'),
      create: async (_, key, content) => {
        assert.equal(key, 'ONTOS_OWNER_SECRETS_JSON');
        calls.push('secrets');
        project.state.content = content;
      },
    },
  }),
  assertServices: async () => ({ app: { status: 'ACTIVE' } }),
  portalDeployment: () => ({ deployment: { d: 1 }, verification: { v: 1 } }),
  remote: (script) => calls.push(remoteCalls(script).some(([tool]) => tool === 'scripts/demo/register-stage-workloads.mts') ? 'workloads' : 'remote'),
  restartApp: async () => calls.push('restart'),
  shellClient: {
    ...project.shell,
    revokeManagedKey: async (...args) => {
      calls.push('revoke');
      return project.shell.revokeManagedKey(...args);
    },
  },
  shellServes: async () => true,
  store: { list: (...args) => project.state.store.list(...args) },
  waitForShell: async () => calls.push('shell'),
});

/** The Shell behind an origin where no app serves: every call answers 502, as STABLE's did on 25 December 2026. */
const downShell = () => {
  const refused = async () => { throw new Error('POST /shell-super-app-api/auth/sign-in answered HTTP 502'); };
  return { createServicePrincipal: refused, issueManagedKey: refused, listManaged: refused, revokeManagedKey: refused, signIn: refused };
};

test('a delivery goes on while no app serves, changes no portal setting and still proves them on the new app', async () => {
  const project = legacyPortal();
  const calls = [];
  const deps = { ...commercePortalDeps(project, calls), portalDeployment: runPortalDeployment };
  const up = deps.shellClient;
  const run = (phase) => commercePortal({ bundle: project.bundle, config, deps, log: () => {}, phase });
  const before = project.state.content;
  // With no app to sign in to, preparing leaves everything as it is instead of blocking the push that ends the outage.
  Object.assign(deps, { shellClient: downShell(), shellServes: async () => false });
  assert.deepEqual(await run('prepare'), { changed: false, prepared: false });
  assert.deepEqual(calls, []);
  assert.equal(project.state.content, before);
  // The new app serves, but this portal still needed its replacement: activation refuses, it never assumes.
  Object.assign(deps, { shellClient: up, shellServes: async () => true });
  await assert.rejects(run('activate'), /matching portal credential/u);
  assert.deepEqual(calls, []);
  // The next delivery prepares it as usual, and from then on an outage no longer matters to the activation.
  assert.equal((await run('prepare')).changed, true);
  await run('activate');
  calls.length = 0;
  Object.assign(deps, { shellClient: downShell(), shellServes: async () => false });
  assert.deepEqual(await run('prepare'), { changed: false, prepared: false });
  Object.assign(deps, { shellClient: up, shellServes: async () => true });
  assert.deepEqual(await run('activate'), { changed: false, retired: [] });
  assert.deepEqual(calls, ['workloads']);
});

test('an app that answers but refuses the sign-in still fails the preparation', async () => {
  const project = legacyPortal();
  const deps = { ...commercePortalDeps(project, []), shellClient: downShell() };
  await assert.rejects(commercePortal({ bundle: project.bundle, config, deps, log: () => {}, phase: 'prepare' }), /answered HTTP 502/u);
});

test('only an origin that never answers for the whole wait counts as one where no app serves', async () => {
  const answering = (statuses) => {
    let call = 0;
    return async () => {
      const status = statuses[Math.min(call++, statuses.length - 1)];
      if (status === undefined) throw new Error('connection refused');
      return { status };
    };
  };
  const serves = (statuses) => shellServes('https://shell.example', { fetchImpl: answering(statuses), pollMs: 1, timeoutMs: 40 });
  assert.equal(await serves([502, 503, undefined, 504]), false);
  // A hand-over or a restart ends inside the wait; an app that answers anything of its own serves.
  assert.equal(await serves([502, undefined, 200]), true);
  for (const status of [200, 401, 500]) assert.equal(await serves([status]), true);
});

test('STABLE loads prepared keys on the rolling replacement, never stops the app, and revokes only after verification', async () => {
  const project = legacyPortal();
  const calls = [];
  const deps = commercePortalDeps(project, calls);
  const run = (phase) => commercePortal({ bundle: project.bundle, config, deps, log: () => {}, phase });
  let running = project.state.content;
  const register = deps.remote;
  deps.portalDeployment = runPortalDeployment;
  deps.remote = (script) => {
    const split = script.indexOf('CHECK_PORTAL\n') + 'CHECK_PORTAL\n'.length;
    const result = spawnSync('sh', [], {
      input: script.slice(0, split),
      encoding: 'utf8',
      env: { ONTOS_OWNER_SECRETS_JSON: running, PATH: process.env.PATH },
    });
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /new-key|legacy-key/u);
    if (result.status !== 0) throw new Error(result.stderr);
    register(script.slice(split));
  };
  await assert.rejects(run('activate'), /matching portal credential/u);
  assert.deepEqual(calls, []);
  assert.deepEqual(project.shell.events, []);
  assert.equal((await run('prepare')).changed, true);
  assert.ok(calls.includes('secrets'));
  assert.ok(calls.every((action) => ['remove', 'secrets'].includes(action)));
  calls.length = 0;
  await assert.rejects(run('activate'), /Serving app did not load/u);
  assert.deepEqual(calls, []);
  running = project.state.content;
  const result = await run('activate');
  assert.equal(result.retired.length, portalOwnerEmails(project.bundle).length);
  assert.deepEqual(calls, ['workloads', ...result.retired.map(() => 'revoke')]);
  calls.length = 0;
  assert.equal((await run('prepare')).changed, false);
  assert.deepEqual(await run('activate'), { changed: false, retired: [] });
  assert.deepEqual(calls, ['workloads']);
  calls.length = 0;
  deps.portalDeployment = () => ({ deployment: { changed: true }, verification: {} });
  await assert.rejects(run('activate'), /changed during delivery/u);
  assert.deepEqual(calls, []);
});

test('commercePortal stores, registers and restarts first, revokes the legacy keys last, and then does nothing', async () => {
  const project = legacyPortal();
  const calls = [];
  const deps = commercePortalDeps(project, calls);
  const result = await commercePortal({ bundle: project.bundle, config, deps, log: () => {} });
  assert.equal(result.changed, true);
  assert.equal(result.retired.length, portalOwnerEmails(project.bundle).length);
  assert.ok(calls.indexOf('secrets') < calls.indexOf('workloads'), calls.join(','));
  assert.ok(calls.indexOf('workloads') < calls.indexOf('restart'), calls.join(','));
  assert.ok(calls.indexOf('restart') < calls.indexOf('shell'), calls.join(','));
  assert.ok(calls.indexOf('shell') < calls.indexOf('revoke'), calls.join(','));
  assert.equal(calls.filter((call) => call === 'revoke').length, result.retired.length);
  const owners = JSON.parse(project.state.content);
  const cursor = owners['commerce-storefront-api'].ONTOS_STOREFRONT_CURSOR_KEY;
  const purchasing = owners['commerce-customer-context'].ONTOS_PURCHASING_CONTEXT_KEY;
  assert.equal(Buffer.from(cursor, 'base64').length, 32);
  assert.equal(Buffer.from(purchasing, 'base64').length, 32);
  assert.notEqual(cursor, purchasing);
  const rerun = [];
  const again = await commercePortal({ bundle: project.bundle, config, deps: commercePortalDeps(project, rerun), log: () => {} });
  assert.deepEqual(again, { changed: false });
  assert.ok(!rerun.includes('remove') && !rerun.includes('secrets'));
  assert.ok(!rerun.includes('restart') && !rerun.includes('revoke'), rerun.join(','));
  await assert.rejects(
    commercePortal({
      bundle: project.bundle,
      config,
      deps: { ...deps, assertServices: async () => ({ app: { status: 'READY_TO_DEPLOY' } }) },
      log: () => {},
    }), operationalError);
});

const relayName = 'commerce-consent-relay';
/** @typedef {ReturnType<typeof legacyPortal>} Project */
/** @typedef {{ operation: string; receivingAudience: string; sourceAudience: string; targetAudience: string; tenantId: string; workloadPrincipalId: string }} Grant */
/** @typedef {{ displayName: string; key: { bindingStatus: string } | null; principalId: string }} Principal */
/**
 * @param {Project} project
 * @returns {{ deployment: { grants: Grant[]; providerEndpointAudience: string }; verification: { grants: Grant[] } }}
 */
const portalSettings = (project) => {
  const owners = JSON.parse(project.state.content);
  return {
    deployment: JSON.parse(owners['shell-super-app'].ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT),
    verification: JSON.parse(owners['commerce-customer-context'].COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS),
  };
};
/** @param {Project} project */
const relayGrants = (project) => portalSettings(project).deployment.grants.filter(({ operation }) => operation === 'delegation-revalidate');
const akrosOwner = accounts.tenants.find((/** @type {{ slug: string }} */ { slug }) => slug === 'akros');
/**
 * @param {Project} project
 * @returns {any[]}
 */
const relaysOf = (project) =>
  [...project.shell.principals].flatMap(([email, list]) => list.filter((/** @type {Principal} */ { displayName }) => displayName === relayName).map((/** @type {Principal} */ principal) => ({ email, principal })));

test('a release switches on the own consents of existing AKROS customers, and of no other tenant', async () => {
  const project = legacyPortal();
  /** @type {string[]} */
  const calls = [];
  const deps = { ...commercePortalDeps(project, calls), portalDeployment: runPortalDeployment };
  /** @type {string[]} */
  const registered = [];
  deps.remote = (script) => { calls.push('workloads'); registered.push(script); };
  await commercePortal({ bundle: project.bundle, config, deps, log: () => {} });
  const [{ principal }, ...others] = relaysOf(project);
  assert.equal(others.length, 0);
  assert.equal(principal.key.bindingStatus, 'active');
  const grants = relayGrants(project);
  assert.deepEqual(
    grants.map(({ sourceAudience, targetAudience, tenantId, workloadPrincipalId }) => [sourceAudience, targetAudience, tenantId, workloadPrincipalId]),
    [['privacy', 'commerce-customer-context', akrosOwner.tenantId, principal.principalId]],
  );
  const { deployment, verification } = portalSettings(project);
  assert.equal(grants[0]?.receivingAudience, deployment.providerEndpointAudience);
  assert.equal(deployment.grants.filter(({ workloadPrincipalId }) => workloadPrincipalId === principal.principalId).length, 1, 'the relay holds nothing else');
  assert.equal(verification.grants.filter(({ workloadPrincipalId }) => workloadPrincipalId === principal.principalId).length, 1, 'Customer Context answers it');
  assert.ok(registered.every((script) => !script.includes(principal.principalId)), 'the relay gets no workload');
  const { content } = project.state;
  const events = project.shell.events.length;
  calls.length = 0;
  assert.equal((await commercePortal({ bundle: project.bundle, config, deps, log: () => {} })).changed, false);
  assert.equal(project.state.content, content);
  assert.equal(project.shell.events.length, events);
});

test('an AKROS-only delivery adds the relay to a prepared portal and changes no other tenant', async () => {
  const project = legacyPortal();
  const deps = { ...commercePortalDeps(project, []), portalDeployment: runPortalDeployment };
  const run = (/** @type {{ phase?: string; resume?: string; scope?: string }} */ options) => commercePortal({ bundle: project.bundle, config, deps, log: () => {}, ...options });
  await run({});
  // The state of a project the previous release left: everything but the relay.
  const { email } = relaysOf(project)[0];
  project.shell.principals.set(email, project.shell.principals.get(email).filter((/** @type {Principal} */ { displayName }) => displayName !== relayName));
  await run({ resume: 'apply' });
  assert.deepEqual(relayGrants(project), [], 'a resume creates no Principal');
  assert.deepEqual(relaysOf(project), []);
  const before = portalSettings(project).deployment.grants;
  assert.equal((await run({ phase: 'prepare', scope: 'app-akros' })).changed, true);
  const [relay] = relayGrants(project);
  assert.deepEqual(portalSettings(project).deployment.grants.filter((grant) => grant.workloadPrincipalId !== relay?.workloadPrincipalId), before);
  assert.deepEqual(await run({ phase: 'activate', scope: 'app-akros' }), { changed: false, retired: [] });
  assert.equal((await run({ phase: 'prepare', scope: 'app-akros' })).changed, false);
});

test('an operator who revokes or disables the relay key keeps it off: the next release removes the grant and issues no key', async () => {
  for (const switchOff of [(/** @type {any} */ principal) => { principal.key = null; }, (/** @type {any} */ principal) => { principal.key.bindingStatus = 'disabled'; }]) {
    const project = legacyPortal();
    const deps = { ...commercePortalDeps(project, []), portalDeployment: runPortalDeployment };
    /** @type {string[]} */
    const lines = [];
    const run = () => commercePortal({ bundle: project.bundle, config, deps, log: (line) => lines.push(line) });
    await run();
    switchOff(relaysOf(project)[0].principal);
    const issued = project.shell.events.length;
    await run();
    assert.deepEqual(relayGrants(project), []);
    assert.equal(project.shell.events.length, issued);
    assert.ok(lines.some((line) => line.startsWith(`::warning::${relayName}`)));
  }
});

test('a replacement key switches a disabled relay on again, and a second principal of its name is refused', async () => {
  // The Shell orders a principal's keys by creation, but a release must not depend on it.
  for (const order of [(/** @type {Principal[]} */ rows) => rows, (/** @type {Principal[]} */ rows) => rows.toReversed()]) {
    const project = legacyPortal();
    const deps = { ...commercePortalDeps(project, []), portalDeployment: runPortalDeployment };
    const run = () => commercePortal({ bundle: project.bundle, config, deps, log: () => {} });
    await run();
    const [{ email, principal }] = relaysOf(project);
    principal.key.bindingStatus = 'disabled';
    await run();
    assert.deepEqual(relayGrants(project), []);
    const others = project.shell.principals.get(email).filter((/** @type {Principal} */ row) => row !== principal);
    const replacement = { ...principal, key: { ...principal.key, authBindingId: 'replacement', bindingStatus: 'active' } };
    project.shell.principals.set(email, [...others, ...order([principal, replacement])]);
    await run();
    assert.deepEqual(relayGrants(project).map(({ workloadPrincipalId }) => workloadPrincipalId), [principal.principalId]);
    project.shell.seed(email, relayName, 'another-secret');
    await assert.rejects(run(), operationalError);
  }
});

test('a failed restart leaves the legacy keys live, so the running app keeps its working key', async () => {
  const project = legacyPortal();
  const calls = [];
  const deps = { ...commercePortalDeps(project, calls), restartApp: async () => { throw new Error('Zerops refused the restart'); } };
  await assert.rejects(commercePortal({ bundle: project.bundle, config, deps, log: () => {} }), operationalError);
  assert.ok(!calls.includes('revoke'));
});

const checkAfterApp = async (config, bundle) => {
  const calls = [];
  const setups = [];
  const owners = JSON.stringify({ 'shell-super-app': { BETTER_AUTH_SECRET: 'auth' } });
  const principal = (displayName) => ({ displayName, key: { bindingStatus: 'active', start: 'k' }, kind: 'service', principalId: newId(), principalStatus: 'active' });
  const result = await afterApp({
    apply: true,
    bundle,
    config,
    deps: {
      applySecrets: async () => {
        calls.push('secrets');
        return { changes: [{ action: 'unchanged', key: 'ONTOS_OWNER_SECRETS_JSON', service: 'app' }] };
      },
      assertServices: async () => Object.fromEntries(Object.keys(config.services).map((name) => [name, { status: name === 'app' ? 'ACTIVE' : 'READY_TO_DEPLOY' }])),
      portalDeployment: () => ({ deployment: {}, verification: {} }),
      remote: (script) => calls.push(remoteCalls(script).some(([tool]) => tool === 'scripts/demo/register-stage-workloads.mts') ? 'workloads' : 'remote'),
      restartApp: async () => calls.push('restart'),
      salesData: (input) => {
        calls.push('sales');
        setups.push([input.storefrontAppId, input.products.length]);
        return { pending: [] };
      },
      shellClient: {
        listManaged: async (/** @type {string} */ cookie) => [principal('commerce-identity-provider'), principal(relayName), principal('sroubshop-storefront'), principal('akros-storefront'), principal('n1-storefront')].filter(() => cookie),
        signIn: async () => 'session',
      },
      store: {
        list: async (serviceId) =>
          serviceId === config.services.app
            ? [{ content: JSON.stringify({ ...JSON.parse(owners), 'commerce-customer-context': { COMMERCE_TENANT_CREDENTIALS: JSON.stringify(Object.fromEntries(accounts.tenants.map(({ tenantId }) => [tenantId, { coreIdentityApiKey: 'k', gatewayApiKey: 'k' }]))) } }), id: 'o', key: 'ONTOS_OWNER_SECRETS_JSON' }]
            : [{ content: 'held', id: 'x', key: serviceId === config.services.n1 ? 'ONTOS_N1_STOREFRONT_API_KEY' : 'ONTOS_AKROS_STOREFRONT_API_KEY' }],
      },
      taxBaseline: ({ mode }) => {
        calls.push(`tax ${mode}`);
        return { fingerprint: 'f' };
      },
      waitForShell: async () => calls.push('shell'),
    },
    log: () => {},
  });
  assert.equal(result.applied, true);
  const at = (step) => calls.indexOf(step);
  assert.ok(at('secrets') < at('workloads') && at('workloads') < at('restart') && at('restart') < at('shell'), calls.join(','));
  assert.ok(at('shell') < at('tax dry-run') && calls.lastIndexOf('tax verify') < at('sales'), calls.join(','));
  assert.deepEqual(setups, bundle.spec.tenants.flatMap(({ slug, storefronts }) => storefronts.map(({ storefrontAppId }) => [storefrontAppId, bundle.salesData.includes(slug) ? 8 : 0])));
  assert.deepEqual(Object.keys(result.sales), bundle.spec.tenants.filter(({ storefronts }) => storefronts.length > 0).map(({ slug }) => slug));
};

test('STABLE after-app restarts before dependent steps, even when no secrets changed', async () => {
  await checkAfterApp(config, parse(bundleValue()));
});

test('reduced after-app keeps native first-install behavior for only the real AKROS tenant', async () => {
  const reduced = reducedFixture();
  await checkAfterApp(reduced.config, reduced.bundle);
});

const extraAccount = (email, n, owner = false) => ({
  authBindingId: `00000000-0000-4000-8000-0000000009${String(n).padStart(2, '0')}`,
  displayName: email,
  email,
  grants: { owner, roles: owner ? ['full_access'] : [] },
  password: `secret-password-of-${email}`,
  principalId: `00000000-0000-4000-8000-0000000008${String(n).padStart(2, '0')}`,
});
const platformTenant = {
  accounts: [extraAccount('superadmin@ontos.example', 1, true)],
  defaultLocale: 'cs',
  displayName: 'OntOS Platform',
  legalEntity: { legalEntityId: '00000000-0000-4000-8000-000000000701', legalName: 'OntOS Platform', registrationCountry: 'CZ', registrationNumber: 'DEV-ONTOS-PLATFORM' },
  moduleKey: 'party.registry',
  moduleStateId: '00000000-0000-4000-8000-000000000702',
  slug: 'ontos-platform-admin',
  tenantId: '00000000-0000-4000-8000-000000000703',
};
const extraText = (overrides = {}) =>
  JSON.stringify({
    kind: 'ontos.dev.extra-accounts',
    schemaVersion: 1,
    tenants: [platformTenant],
    ...overrides,
  });
const withAccount = (account) => extraText({ tenants: [{ ...platformTenant, accounts: [...platformTenant.accounts, account] }] });
const mergeRefusal = (text, base = accounts) => assert.throws(() => mergeExtraAccounts(base, text), BootstrapRunError);

test('reconciliation reads only the bundle accounts, so a reduced DEV topology does not refuse a full bundle', () => {
  const reduced = reducedFixture();
  assert.deepEqual(parseBundleAccounts(JSON.stringify(bundleValue()), { config: reduced.config }), accounts);
  assert.throws(() => parseBundleAccounts(JSON.stringify(bundleValue({ projectId: 'another' })), { config }), BootstrapRunError);
  assert.throws(() => parseBundleAccounts(undefined, { config }), BootstrapRunError);
});

test('the Commerce portal reconcile accepts a full STABLE bundle on the reduced DEV topology', async () => {
  const reduced = reducedFixture();
  const bundle = parsePortalBundle(JSON.stringify(bundleValue()), { catalog, config: reduced.config });
  assert.deepEqual(bundle.accounts, accounts);
  assert.deepEqual(bundle.spec, parseBootstrapBundle(JSON.stringify(bundleValue()), { catalog, config }).spec);
  assert.equal(bundle.passwords.get('owner@akros.example'), 'secret-password-of-owner@akros.example');
  assert.throws(
    () => parsePortalBundle(JSON.stringify(bundleValue({ projectId: 'another' })), { catalog, config: reduced.config }), BootstrapRunError);
  const shell = portalShell();
  const credentials = {};
  for (const { email, tenantId } of portalOwnerEmails(bundle)) {
    shell.seed(email, 'commerce-portal', `legacy-key-${email}`);
    credentials[tenantId] = { coreIdentityApiKey: `legacy-key-${email}`, gatewayApiKey: `legacy-key-${email}` };
  }
  const state = portalStore(credentials);
  const calls = [];
  const result = await commercePortal({
    bundle,
    config: reduced.config,
    deps: {
      applySecrets: async ({ bundle: secrets }) => {
        calls.push('secrets');
        const changed = state.merge(secrets.services.app.ONTOS_OWNER_SECRETS_JSON);
        return { changes: [{ action: changed ? 'replace' : 'unchanged', key: 'ONTOS_OWNER_SECRETS_JSON', service: 'app' }] };
      },
      assertServices: async () => ({ app: { status: 'ACTIVE' } }),
      portalDeployment: () => ({ deployment: { d: 1 }, verification: { v: 1 } }),
      remote: (script) => calls.push(remoteCalls(script).some(([tool]) => tool === 'scripts/demo/register-stage-workloads.mts') ? 'workloads' : 'remote'),
      restartApp: async () => calls.push('restart'),
      shellClient: shell,
      store: state.store,
      waitForShell: async () => calls.push('shell'),
    },
    log: () => {},
  });
  assert.equal(result.changed, true);
  assert.equal(result.retired.length, portalOwnerEmails(bundle).length);
  assert.ok(calls.indexOf('secrets') < calls.indexOf('workloads'), calls.join(','));
  assert.ok(calls.indexOf('restart') < calls.indexOf('shell'), calls.join(','));
});

test('extra accounts add tenants and never change an existing entry', () => {
  const before = structuredClone(accounts);
  const merged = mergeExtraAccounts(accounts, extraText());
  assert.deepEqual(accounts, before, 'the bundle file itself is not modified');
  assert.equal(merged.tenants.length, accounts.tenants.length + 1);
  for (const tenant of accounts.tenants) {
    const after = merged.tenants.find(({ slug }) => slug === tenant.slug);
    assert.deepEqual(after.accounts.slice(0, tenant.accounts.length), tenant.accounts, tenant.slug);
    assert.deepEqual({ ...after, accounts: undefined }, { ...tenant, accounts: undefined }, tenant.slug);
  }
  assert.deepEqual(merged.tenants.slice(0, accounts.tenants.length), accounts.tenants);
  assert.deepEqual(merged.tenants.at(-1), platformTenant);
  assert.deepEqual(Object.keys(merged).sort(), Object.keys(accounts).sort());
});

test('extra accounts refuse a second use of an email or identifier', () => {
  const existing = accounts.tenants[0].accounts[0];
  mergeRefusal(withAccount(extraAccount(existing.email.toUpperCase(), 3)));
  mergeRefusal(withAccount(extraAccount('superadmin@ontos.example', 3)));
  mergeRefusal(extraText({ tenants: [{ ...platformTenant, slug: 'akros' }] }));
  mergeRefusal(extraText({ tenants: [{ ...platformTenant, tenantId: accounts.tenants[0].tenantId }] }));
  mergeRefusal(extraText({ tenants: [{ ...platformTenant, moduleStateId: accounts.tenants[0].moduleStateId }] }));
  mergeRefusal(withAccount({ ...extraAccount('x@ontos.example', 3), principalId: existing.principalId }));
  mergeRefusal(withAccount({ ...extraAccount('x@ontos.example', 3), authBindingId: existing.authBindingId }));
  mergeRefusal(extraText({ tenantAccounts: {} }));
  mergeRefusal(extraText({ tenants: [{ ...platformTenant, slug: 'ontos-platform' }] }));
  mergeRefusal(extraText({ kind: 'other' }));
  mergeRefusal(extraText({ extra: true }));
  mergeRefusal(undefined);
  mergeRefusal('{"kind":"ontos.dev.extra-accounts","schemaVersion":1,"tenants":[],"x":"secret-password-value"}');
  const withRetired = { ...accounts, retiredAccountEmails: ['gone@example.com'] };
  mergeRefusal(withAccount(extraAccount('gone@example.com', 3)), withRetired);
});

test('extra members join a bundle tenant after its own accounts, never as its owner', () => {
  const [first, second] = accounts.tenants;
  const reader = extraAccount('reader@akros.example', 4);
  const merged = mergeExtraAccounts(accounts, extraText({ members: { [first.slug]: [reader] } }));
  assert.deepEqual(merged.tenants[0], { ...first, accounts: [...first.accounts, reader] });
  assert.deepEqual(merged.tenants[1], second);
  assert.equal(merged.tenants.length, accounts.tenants.length + 1);
  mergeRefusal(extraText({ members: { elsewhere: [reader] } }));
  mergeRefusal(extraText({ members: { [first.slug]: [] } }));
  mergeRefusal(extraText({ members: { [first.slug]: [extraAccount('o@akros.example', 4, true)] } }));
  mergeRefusal(extraText({ members: { [first.slug]: [{ ...reader, email: first.accounts[0].email }] } }));
});

const planOf = (file, action = () => 'leave its password', extra = []) =>
  [
    "Stage accounts dry run: the move transaction took the real run's locks and made its writes, then rolled back; nothing was written",
    'Would write 0 audit events (oauth.connection.revoked)',
    ...file.tenants.flatMap(({ accounts: list }) => list.map(({ email }) => `Dry run skipped the Better Auth account ${email}: the run would ${action(email)}`)),
    ...extra,
    'Nothing was written. Check every line above; the real run of the same, unchanged file is `node scripts/bootstrap-stage-accounts.mts --commit`',
  ].join('\n');

test('the plan check refuses a replaced password, a departure or a partial plan, and verifies the commit', () => {
  const merged = mergeExtraAccounts(accounts, extraText());
  const fresh = new Set(['superadmin@ontos.example']);
  const creating = (email) => (fresh.has(email) ? 'create it and mark its email verified' : 'leave its password');
  assert.deepEqual(checkAccountsPlan(planOf(merged, creating), merged).created, ['superadmin@ontos.example']);
  assert.throws(() => checkAccountsPlan(planOf(merged, creating), merged, { committed: true }), BootstrapRunError);
  assert.equal(checkAccountsPlan(planOf(merged), merged, { committed: true }).kept.length, merged.tenants.flatMap(({ accounts: list }) => list).length);
  const owner = accounts.tenants[0].accounts[0].email;
  assert.throws(() => checkAccountsPlan(planOf(merged, (email) => (email === owner ? 'replace its password and end its sessions' : 'leave its password')), merged), BootstrapRunError);
  for (const line of [
    'Would retire the Principal of x@y.z: tenant=t principal=p writes',
    'Would end connected app "a" (c) of x@y.z: tenant=t grant=g was=active lastUsed=never',
    'Would write 2 audit events (oauth.connection.revoked)',
    'Dry run skipped the authorization reconcile of tenant t, which somebody leaves',
  ]) {
    assert.throws(() => checkAccountsPlan(planOf(merged, undefined, [line]), merged), BootstrapRunError);
  }
  assert.throws(() => checkAccountsPlan(planOf(accounts), merged), BootstrapRunError);
  assert.throws(() => checkAccountsPlan('Stage accounts bootstrap failed (x): y', merged), BootstrapRunError);
});

test('reconciliation backs up db18 before the commit and runs the native bootstrap with the first install environment', async () => {
  const merged = mergeExtraAccounts(accounts, extraText());
  const fresh = new Set(['superadmin@ontos.example']);
  const calls = [];
  let committed = false;
  const deps = {
    assertServices: async () => ({ app: { status: 'ACTIVE' } }),
    backup: async (serviceId) => {
      calls.push(`backup ${serviceId}`);
      return '2026-12-08 01:00:00';
    },
    remote: (script, options) => {
      const [[tool, ...args]] = remoteCalls(script);
      if (tool === 'scripts/activate-tenant-modules.mts') {
        assert.equal(options, undefined);
        calls.push(args);
        return undefined;
      }
      assert.deepEqual(options, { capture: true });
      if (args.includes('--commit')) {
        calls.push('commit');
        committed = true;
        return 'Stage accounts bootstrap complete';
      }
      calls.push('dry run');
      return planOf(merged, (email) => (!committed && fresh.has(email) ? 'create it' : 'leave its password'));
    },
  };
  const planned = await reconcileAccounts({ apply: false, accounts: merged, config, deps, log: () => {} });
  assert.deepEqual(calls, ['dry run']);
  assert.equal(planned.applied, false);
  calls.length = 0;
  const result = await reconcileAccounts({ apply: true, accounts: merged, config, deps, log: () => {} });
  assert.deepEqual(calls, ['dry run', `backup ${config.services.db18}`, 'commit', 'dry run']);
  assert.deepEqual(result, { applied: true, backup: '2026-12-08 01:00:00', created: ['superadmin@ontos.example'], kept: 5 });
  calls.length = 0;
  committed = false;
  const activations = extraModuleActivations(extraText({ modules: { 'ontos-platform-admin': ['party.registry', 'finance.billing'] } }), { catalog: loadCatalog() });
  await reconcileAccounts({ activations, apply: false, accounts: merged, config, deps, log: () => {} });
  assert.deepEqual(calls, ['dry run'], 'a dry run activates nothing');
  calls.length = 0;
  await reconcileAccounts({ activations, apply: true, accounts: merged, config, deps, log: () => {} });
  assert.deepEqual(calls.slice(-2), ['dry run', ['--tenant-id', platformTenant.tenantId, '--modules', 'party.registry,finance.billing', '--mode', 'apply']], 'modules follow the verified commit');
  calls.length = 0;
  committed = false;
  await assert.rejects(reconcileAccounts({ apply: true, accounts: merged, config, deps: { ...deps, backup: async () => { throw new Error('backup refused'); } }, log: () => {} }), operationalError);
  assert.deepEqual(calls, ['dry run'], 'no commit without a backup');
  await assert.rejects(reconcileAccounts({ apply: true, accounts: merged, config, deps: { ...deps, assertServices: async () => ({ app: { status: 'STOPPED' } }) }, log: () => {} }), operationalError);
});

test('extra module activations name only extra tenants, shipped modules and the tenant owner', () => {
  const catalog = loadCatalog();
  assert.deepEqual(extraModuleActivations(extraText(), { catalog }), []);
  const [activation] = extraModuleActivations(extraText({ modules: { 'ontos-platform-admin': ['finance.billing'] } }), { catalog });
  assert.equal(activation.email, 'superadmin@ontos.example');
  assert.equal(activation.tenantId, platformTenant.tenantId);
  assert.ok(mergeExtraAccounts(accounts, extraText({ modules: { 'ontos-platform-admin': ['finance.billing'] } })));
  const refusal = (modules) => assert.throws(() => extraModuleActivations(extraText({ modules }), { catalog }), BootstrapRunError);
  refusal({ akros: ['finance.billing'] });
  const [akros] = extraModuleActivations(extraText({ modules: { akros: ['work.tasks'] } }), { accounts, catalog });
  assert.equal(akros.tenantId, accounts.tenants.find((tenant) => tenant.slug === 'akros').tenantId);
  assert.equal(akros.email, 'owner@akros.example');
  refusal({ 'ontos-platform-admin': [] });
  refusal({ 'ontos-platform-admin': ['finance.billing', 'finance.billing'] });
  refusal({ 'ontos-platform-admin': ['nowhere.module'] });
});

test('the db18 backup is waited for until a new native backup is listed', async () => {
  const listed = [[{ name: 'old' }], [{ name: 'old' }], [{ name: 'old' }, { name: '2026-12-08 01:00:00' }]];
  const seen = [];
  const client = {
    backupService: async (serviceId) => {
      seen.push(`trigger ${serviceId}`);
      return { async: true };
    },
    listBackups: async (serviceId) => {
      seen.push(`list ${serviceId}`);
      return listed.shift();
    },
  };
  assert.equal(await backupService({ client, log: () => {}, pollMs: 1, serviceId: 'db' }), '2026-12-08 01:00:00');
  assert.deepEqual(seen, ['list db', 'trigger db', 'list db', 'list db']);
  const never = { backupService: async () => ({ async: true }), listBackups: async () => [{ name: 'old' }] };
  await assert.rejects(backupService({ client: never, log: () => {}, pollMs: 1, serviceId: 'db', timeoutMs: 5 }), operationalError);
});

test('a tour login keeps its password, with distinct non-owner authority in each target', () => {
  const owner = platformTenant.accounts[0];
  const [first, second] = accounts.tenants;
  const files = sharedAccessFiles(accounts, extraText({ sharedFullAccess: { [first.slug]: owner.email, [second.slug]: owner.email } }));
  const [a, b] = files.map(({ tenants }) => tenants[0].accounts[1]);
  assert.equal(a.password, owner.password);
  assert.equal(a.email, owner.email);
  assert.deepEqual(a.grants, { owner: false, roles: ['full_access'] });
  assert.equal(new Set([a.principalId, b.principalId, owner.principalId]).size, 3);
  assert.equal(new Set([a.authBindingId, b.authBindingId, owner.authBindingId]).size, 3);
  assert.throws(() => sharedAccessFiles(accounts, extraText({ sharedFullAccess: { missing: owner.email } })), BootstrapRunError);
  assert.throws(() => sharedAccessFiles(accounts, extraText({ sharedFullAccess: { [first.slug]: 'other@example.org' } })), BootstrapRunError);
});


test('portal install repairs only a missing storefront key and refuses malformed or reused keys', async () => {
  const project = legacyPortal();
  const calls = [];
  const run = () => commercePortal({ bundle: project.bundle, config, deps: commercePortalDeps(project, calls), log: () => {} });
  await run();
  const owners = JSON.parse(project.state.content);
  const purchasing = owners['commerce-customer-context'].ONTOS_PURCHASING_CONTEXT_KEY;
  delete owners['commerce-storefront-api'].ONTOS_STOREFRONT_CURSOR_KEY;
  project.state.content = JSON.stringify(owners);
  calls.length = 0;
  await run();
  assert.ok(calls.includes('secrets') && calls.indexOf('secrets') < calls.indexOf('restart'));
  assert.equal(JSON.parse(project.state.content)['commerce-customer-context'].ONTOS_PURCHASING_CONTEXT_KEY, purchasing);
  for (const value of ['malformed', purchasing]) {
    owners['commerce-storefront-api'].ONTOS_STOREFRONT_CURSOR_KEY = value;
    project.state.content = JSON.stringify(owners);
    calls.length = 0;
    await assert.rejects(run(), operationalError);
    assert.ok(!calls.includes('remove') && !calls.includes('restart'));
  }
});

test('app-akros registers only AKROS and its storefront client, preserving shared settings and credentials', async () => {
  const project = legacyPortal();
  const { bundle, shell, state, credentials } = project;
  const { tenantId } = bundle.accounts.tenants.find(({ slug }) => slug === 'akros');
  const { email } = portalOwnerEmails(bundle).find((owner) => owner.tenantId === tenantId);
  shell.principals.get(email)[0].displayName = 'commerce-identity-provider';
  shell.seed(email, 'akros-storefront-client', 'client-secret');
  shell.seed(email, relayName, 'relay-secret');
  const [portal, client] = shell.principals.get(email);
  const other = { tenantId: Object.keys(credentials).find((id) => id !== tenantId), workloadPrincipalId: newId() };
  const held = { attesterPrincipalId: other.workloadPrincipalId, grants: [other], providerEndpointAudience: 'shell' };
  const verification = { grants: [other], providerEndpointAudience: 'commerce' };
  state.merge(JSON.stringify(portalOwnerSecrets(credentials, { deployment: held, verification })));
  const calls = [];
  const deps = commercePortalDeps(project, calls);
  deps.shellClient.signIn = async (login) => { assert.equal(login, email); return login; };
  deps.store.list = (id) => {
    if (id === config.services.storefront) return [{ key: 'ONTOS_STOREFRONT_CLIENT_ID', content: client.principalId }];
    assert.equal(id, config.services.app);
    return state.store.list(id);
  };
  const grants = [portal, client].map(({ principalId }) => ({ tenantId, workloadPrincipalId: principalId }));
  deps.portalDeployment = (workloads) => {
    assert.deepEqual(workloads.map(({ tenantId, channelPrincipalIds }) => [tenantId, channelPrincipalIds]), [[tenantId, [client.principalId]]]);
    return { deployment: { ...held, attesterPrincipalId: portal.principalId, grants }, verification: { ...verification, grants } };
  };
  deps.remote = (script) => {
    const { tenants } = JSON.parse(Buffer.from(script.match(/printf %s '([^']+)'/u)[1], 'base64').toString());
    assert.deepEqual(tenants.map((tenant) => tenant.tenantId), [tenantId]);
    assert.deepEqual(tenants[0].workloads.map(({ principalId }) => principalId), [portal.principalId, client.principalId]);
    calls.push('registered');
  };
  const run = (scope) => commercePortal({ bundle, config, deps, log: () => {}, scope });
  await assert.rejects(run('invalid'), operationalError);
  await run('app-akros');
  const owners = JSON.parse(state.content);
  const expected = portalOwnerSecrets(credentials, {
    deployment: { ...held, grants: [other, ...grants] }, verification: { ...verification, grants: [other, ...grants] },
  });
  expected['shell-super-app'].BETTER_AUTH_SECRET = 'auth';
  assert.deepEqual(owners, expected);
  assert.deepEqual(calls, ['remove', 'secrets', 'registered', 'restart', 'shell']);
  calls.length = 0;
  assert.deepEqual(await run('app-akros'), { changed: false });
  assert.deepEqual(calls, ['registered']);
  assert.deepEqual(shell.events, []);
});
