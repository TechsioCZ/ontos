#!/usr/bin/env node
// DEV power controls. GitHub serializes these with delivery in zerops-dev-delivery.
// A push intentionally wakes DEV; stopping it is explicit, never a guessed idle timeout.
import { parseArgs } from 'node:util';
import { loadStableConfig, validateStableConfig } from '../zerops-stable/config.mjs';
import { assertProjectServices, createZeropsClient, ZEROPS_PUBLIC_API_URL, zeropsClientFromEnv } from '../zerops-stable/maintenance.mjs';

export const DEV_PROJECT_ID = 'TMULOfPyTFWAKabzFcvANQ';
export const DEV_SERVICES = Object.freeze(['app', 'db18', 'spicedb', 'storefront']);
const ORIGINS = Object.freeze({
  shell: 'https://ontos.web-revolution.cz',
  storefront: 'https://ontos-akros.web-revolution.cz',
  shop: 'https://ontos-shop.web-revolution.cz',
  n1: 'https://ontos-n1.web-revolution.cz',
});
export const DEV_SHOP_ID = 'kWAsjGyoTHClG0pL4S1GJA';
const N1_ID = 'DOm5nrfsTfeetHBZ0cOdPg';

// The maintenance client intentionally projects away version metadata.
export const devClient = (token, fetchImpl = fetch) => ({
  ...createZeropsClient({ token, fetchImpl }),
  async shop() {
    const response = await fetchImpl(`${ZEROPS_PUBLIC_API_URL}/service-stack/${DEV_SHOP_ID}`, {
      headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error('Cannot read DEV shop');
    return response.json();
  },
});

export const readDevShop = async (client) => {
  const shop = await client.shop();
  if (shop.id !== DEV_SHOP_ID || shop.projectId !== DEV_PROJECT_ID || shop.name !== 'shop') {
    throw new Error('DEV shop identity mismatch');
  }
  return shop;
};
export const REFERENCE_KEY = 'ONTOS_REFERENCE_RELEASE';
const referencePattern = /^reference-[a-f0-9]{40}-[a-f0-9]{64}$/u;
export const installedVersion = (shop) => {
  const version = shop.activeAppVersion;
  if (typeof version?.id !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(version.id) ||
      version.projectId !== DEV_PROJECT_ID || version.serviceStackId !== DEV_SHOP_ID ||
      version.status !== 'ACTIVE' || !Array.isArray(version.userDataList)) return null;
  const labels = version.userDataList.filter(({ key }) => key === REFERENCE_KEY);
  if (labels.length === 0) return { id: version.id, name: null };
  const name = labels[0].content;
  if (labels.length !== 1 || typeof name !== 'string' || !referencePattern.test(name)) return null;
  return { id: version.id, name };
};

export const resumeReference = async (client, expected) => {
  const verify = async (status) => {
    const shop = await readDevShop(client);
    const current = installedVersion(shop);
    if (shop.status !== status || !current || !referencePattern.test(current.name) ||
        current.id !== expected.id || current.name !== expected.name) throw new Error('DEV reference version changed');
    return shop;
  };
  await verify('STOPPED');
  await client.startService(DEV_SHOP_ID);
  return verify('ACTIVE');
};

const START_ORDER = ['db18', 'spicedb', 'app', 'storefront'];
const STOP_ORDER = ['shop', 'storefront', 'app', 'spicedb', 'db18'];

export const assertDevConfig = (value) => {
  // Refuse STABLE and every other project before validation or any network activity.
  if (value?.projectId !== DEV_PROJECT_ID) throw new Error('Only the OntOS - DEV project is allowed');
  const config = validateStableConfig(value);
  if (Object.keys(config.services).sort().join(',') !== DEV_SERVICES.join(',')) {
    throw new Error('DEV must contain exactly app, db18, spicedb and storefront');
  }
  if (Object.keys(config.origins).length !== Object.keys(ORIGINS).length ||
      Object.entries(ORIGINS).some(([name, origin]) => config.origins[name] !== origin)) {
    throw new Error('DEV origin identities do not match the approved DEV hosts');
  }
  return config;
};

/** Validate every target before the first write; an identity mismatch never partly stops a project. */
export const powerDev = async ({ config: value, action, includeDatastores = false, deployedOnly = false, client = devClient(process.env.ZEROPS_TOKEN), log = () => {} }) => {
  const config = assertDevConfig(value);
  if (!['start', 'stop'].includes(action)) throw new Error('DEV power action must be start or stop');
  const before = await assertProjectServices(config, { client });
  before.shop = await readDevShop(client);
  const installed = action === 'start' && before.shop.status === 'STOPPED' ? installedVersion(before.shop) : null;
  const order = action === 'start' ? [...START_ORDER] : STOP_ORDER.filter((name) => includeDatastores || !['db18', 'spicedb'].includes(name));
  if (installed && referencePattern.test(installed.name)) order.push('shop');
  // A power control must not silently bootstrap a new app or reset accounts.
  if (action === 'start' && !deployedOnly && order.some((name) => before[name].status === 'READY_TO_DEPLOY')) {
    throw new Error('DEV contains a never-deployed service; deploy it explicitly before using start');
  }
  for (const name of order) {
    if (!['ACTIVE', 'STOPPED', 'READY_TO_DEPLOY'].includes(before[name].status)) {
      throw new Error(`DEV ${name} is transitioning; finish its operation before ${action}`);
    }
  }
  const after = { ...before };
  for (const name of order) {
    const wanted = action === 'start' ? 'ACTIVE' : 'STOPPED';
    if (before[name].status === wanted || ((action === 'stop' || deployedOnly) && before[name].status === 'READY_TO_DEPLOY')) {
      log(`${name}: already ${before[name].status}`);
      continue;
    }
    log(`${action}: ${name}`);
    after[name] = name === 'shop' && action === 'start' ? await resumeReference(client, installed) : await client[action === 'start' ? 'startService' : 'stopService'](name === 'shop' ? DEV_SHOP_ID : config.services[name]);
    if (after[name].status !== wanted) throw new Error(`DEV ${name} did not become ${wanted}`);
  }
  return { projectId: DEV_PROJECT_ID, action, services: Object.fromEntries(Object.entries(after).map(([name, service]) => [name, service.status])) };
};

/** Retire only n1, preserving its disk, configuration and data. */
export const retireDevStorefronts = async ({ config: value, client = zeropsClientFromEnv(), log = () => {} }) => {
  const config = assertDevConfig(value);
  const retained = await assertProjectServices(config, { client });
  if (['app', 'storefront'].some((name) => retained[name].status !== 'ACTIVE')) {
    throw new Error('Keep n1 until the retained app and storefront are ACTIVE');
  }
  const service = await client.service(N1_ID);
  if (service.id !== N1_ID || service.projectId !== DEV_PROJECT_ID || service.name !== 'n1') {
    throw new Error('Retired DEV n1 identity mismatch');
  }
  if (!['ACTIVE', 'STOPPED', 'READY_TO_DEPLOY'].includes(service.status)) {
    throw new Error('Retired DEV n1 is transitioning; refusing retirement');
  }
  let status = service.status;
  if (status === 'ACTIVE') {
    log('retire: n1');
    status = (await client.stopService(N1_ID)).status;
    if (status !== 'STOPPED') throw new Error('Retired DEV n1 did not stop');
  }
  return { projectId: DEV_PROJECT_ID, retired: { n1: status } };
};

export const main = async (argv, env = process.env) => {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    config: { type: 'string' }, 'include-datastores': { type: 'boolean', default: false },
  } });
  const [action] = positionals;
  if (positionals.length !== 1 || !['inspect', 'start', 'wake', 'stop', 'retire'].includes(action) || !values.config) {
    throw new Error('Usage: lifecycle.mjs inspect|start|wake|stop|retire --config CONFIG [--include-datastores]');
  }
  const config = assertDevConfig(await loadStableConfig(values.config));
  if (action === 'inspect') return { projectId: DEV_PROJECT_ID, services: Object.keys(config.services) };
  const client = devClient(env.ZEROPS_TOKEN);
  const options = { config, client, log: (message) => process.stderr.write(`${message}\n`) };
  return action === 'retire' ? retireDevStorefronts(options) : powerDev({ ...options, action: action === 'wake' ? 'start' : action, deployedOnly: action === 'wake', includeDatastores: values['include-datastores'] });
};

if (import.meta.main) {
  try { process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)), null, 2)}\n`); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
