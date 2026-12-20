import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { configuredOrigins, configuredWorkloads, StableConfigError, loadStableConfig, validateStableConfig } from './config.mjs';

const examplePath = fileURLToPath(new URL('example.config.json', import.meta.url));
const example = () => JSON.parse(readFileSync(examplePath, 'utf8'));
const rejects = (change) => {
  const config = example();
  change(config);
  assert.throws(() => validateStableConfig(config), StableConfigError);
};

test('the example config is valid, normalized and frozen', async () => {
  const config = await loadStableConfig(examplePath);
  assert.equal(config.projectId, 'STABLEproject000000000');
  assert.deepEqual(Object.keys(config.variables), ['app', 'storefront', 'shop', 'n1', 'spicedb']);
  assert.ok(Object.isFrozen(config.variables.app));
  assert.deepEqual(validateStableConfig(config), config);
});

test('normalizes UUIDs and JSON policies', () => {
  const config = example();
  config.variables.shop.ONTOS_STOREFRONT_LEGAL_ENTITY_ID = '00000000-0000-4000-8000-00000000000A';
  config.variables.storefront.ONTOS_STOREFRONT_ERP_OFFERS = JSON.stringify(
    JSON.parse(config.variables.storefront.ONTOS_STOREFRONT_ERP_OFFERS),
    null,
    2,
  );
  const normalized = validateStableConfig(config);
  assert.equal(normalized.variables.shop.ONTOS_STOREFRONT_LEGAL_ENTITY_ID, '00000000-0000-4000-8000-00000000000a');
  assert.doesNotMatch(normalized.variables.storefront.ONTOS_STOREFRONT_ERP_OFFERS, /\n/u);
});

test('the stable project is not the demo project', () => {
  rejects((config) => (config.projectId = config.demoProjectId));
  rejects((config) => (config.services.app = config.demoProjectId));
  rejects((config) => (config.services.shop = config.services.storefront));
  rejects((config) => delete config.services.db18);
});

test('origins are distinct bare https origins', () => {
  rejects((config) => (config.origins.shell = 'http://ontos.example.com'));
  rejects((config) => (config.origins.shell = 'https://ontos.example.com/'));
  rejects((config) => (config.origins.shell = 'https://ontos.example.com:8443'));
  rejects((config) => (config.origins.n1 = config.origins.shop));
  rejects((config) => delete config.origins.n1);
});

test('storefront identities are explicit and distinct', () => {
  rejects((config) => delete config.variables.storefront.STOREFRONT_BRAND);
  rejects((config) => delete config.variables.n1.ONTOS_STOREFRONT_TENANT_ID);
  rejects(
    (config) => (config.variables.shop.ONTOS_STOREFRONT_APP_ID = config.variables.storefront.ONTOS_STOREFRONT_APP_ID));
  rejects((config) => (config.variables.n1.STOREFRONT_IMAGE_HOSTS = 'n1.example.com, cdn.example.com'));
});

test('an ERP offer is keyed by its own storefront only', () => {
  rejects((config) => {
    config.variables.shop.ONTOS_STOREFRONT_ERP_OFFERS = config.variables.storefront.ONTOS_STOREFRONT_ERP_OFFERS;
  });
});

test('mail sender and account are explicit', () => {
  rejects((config) => delete config.variables.app.SMTP_FROM);
  rejects((config) => (config.variables.app.SMTP_FROM = 'OntOS'));
  rejects((config) => (config.variables.app.CLOUDFLARE_EMAIL_ACCOUNT_ID = 'account'));
});

test('takes no variable outside its setup allow-list', () => {
  const secret = 'postgresql://user:hunter2-not-for-logs@db/x';
  const config = example();
  config.variables.app.DATABASE_URL = secret;
  assert.throws(() => validateStableConfig(config), StableConfigError);
  const invalid = example();
  invalid.variables.app.SMTP_FROM = 'hunter2-not-for-logs';
  assert.throws(() => validateStableConfig(invalid), StableConfigError);
  rejects((value) => (value.variables.spicedb.SPICEDB_LOG_LEVEL = 'debug'));
});

const devConfig = () => {
  const config = example();
  config.projectId = 'TMULOfPyTFWAKabzFcvANQ';
  for (const name of ['shop', 'n1']) {
    delete config.services[name];
    delete config.variables[name];
  }
  return config;
};

test('DEV has only its four services and three variable setups; identity origins stay explicit', () => {
  const value = devConfig();
  value.variables.storefront.STOREFRONT_THEME_PREVIEW_ENABLED = 'true';
  const config = validateStableConfig(value);
  assert.deepEqual(Object.keys(config.services), ['app', 'storefront', 'spicedb', 'db18']);
  assert.deepEqual(Object.keys(config.variables), ['app', 'storefront', 'spicedb']);
  assert.deepEqual(config.variables.storefront, value.variables.storefront, 'the real catalog and principal identity are unchanged');
  assert.deepEqual(configuredWorkloads(config), ['app', 'storefront']);
  assert.deepEqual(configuredOrigins(config), { shell: value.origins.shell, storefront: value.origins.storefront });
  assert.deepEqual(config.origins, value.origins, 'shop/N1 origins remain explicit auth metadata, not deployments');
  assert.ok(Object.isFrozen(config.variables.storefront));
});

test('a reduced config rejects extra entries, partial full topology, and missing identity origins', () => {
  for (const change of [
    (config) => { config.services.shop = example().services.shop; },
    (config) => { config.services.n1 = example().services.n1; },
    (config) => { config.services.cache = 'CACHEservice000000000'; },
    (config) => { config.variables.shop = example().variables.shop; },
    (config) => { config.variables.n1 = example().variables.n1; },
    (config) => { delete config.origins.shop; },
    (config) => { config.origins.extra = 'https://extra.example.com'; },
  ]) {
    const config = devConfig();
    change(config);
    assert.throws(() => validateStableConfig(config), StableConfigError);
  }
});

test('theme preview is an explicit boolean string on the AKROS storefront only', () => {
  for (const value of ['true', 'false']) {
    const config = devConfig();
    config.variables.storefront.STOREFRONT_THEME_PREVIEW_ENABLED = value;
    assert.equal(validateStableConfig(config).variables.storefront.STOREFRONT_THEME_PREVIEW_ENABLED, value);
  }
  for (const value of [true, false, '1', 'TRUE', ' true']) {
    const config = devConfig();
    config.variables.storefront.STOREFRONT_THEME_PREVIEW_ENABLED = value;
    assert.throws(() => validateStableConfig(config), StableConfigError);
  }
  rejects((config) => { config.variables.shop.STOREFRONT_THEME_PREVIEW_ENABLED = 'true'; });
});

test('STABLE keeps all six services and all four deployed public origins', () => {
  const value = example();
  value.projectId = 't1ljmn3DRDafgi8AuPvhdQ';
  const config = validateStableConfig(value);
  assert.deepEqual(Object.keys(config.services), ['app', 'storefront', 'shop', 'n1', 'spicedb', 'db18']);
  assert.deepEqual(configuredWorkloads(config), ['app', 'storefront', 'shop', 'n1']);
  assert.deepEqual(configuredOrigins(config), config.origins);
});

test('loadStableConfig names an unreadable file', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ontos-stable-config-'));
  const file = path.join(directory, 'config.json');
  writeFileSync(file, '{ not json');
  await assert.rejects(loadStableConfig(file), StableConfigError);
});
