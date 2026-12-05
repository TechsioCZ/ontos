#!/usr/bin/env node
// DEV power controls. GitHub serializes these with delivery in zerops-dev-delivery.
// A push intentionally wakes DEV; stopping it is explicit, never a guessed idle timeout.
import { parseArgs } from 'node:util';
import { loadStableConfig, validateStableConfig } from '../zerops-stable/config.mjs';
import { assertProjectServices, zeropsClientFromEnv } from '../zerops-stable/maintenance.mjs';

export const DEV_PROJECT_ID = 'TMULOfPyTFWAKabzFcvANQ';
export const DEV_SERVICES = Object.freeze(['app', 'db18', 'spicedb', 'storefront']);
const ORIGINS = Object.freeze({
  shell: 'https://ontos.web-revolution.cz',
  storefront: 'https://ontos-akros.web-revolution.cz',
  shop: 'https://ontos-shop.web-revolution.cz',
  n1: 'https://ontos-n1.web-revolution.cz',
});
// Retired runtime identities are fixed, not arbitrary IDs accepted from an operator.
const RETIRED = Object.freeze({ shop: 'kWAsjGyoTHClG0pL4S1GJA', n1: 'DOm5nrfsTfeetHBZ0cOdPg' });
const START_ORDER = ['db18', 'spicedb', 'app', 'storefront'];
const STOP_ORDER = ['storefront', 'app', 'spicedb', 'db18'];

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
export const powerDev = async ({ config: value, action, includeDatastores = false, deployedOnly = false, client = zeropsClientFromEnv(), log = () => {} }) => {
  const config = assertDevConfig(value);
  if (!['start', 'stop'].includes(action)) throw new Error('DEV power action must be start or stop');
  const before = await assertProjectServices(config, { client });
  const order = action === 'start' ? START_ORDER : STOP_ORDER.filter((name) => includeDatastores || !['db18', 'spicedb'].includes(name));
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
    after[name] = await client[action === 'start' ? 'startService' : 'stopService'](config.services[name]);
    if (after[name].status !== wanted) throw new Error(`DEV ${name} did not become ${wanted}`);
  }
  return { projectId: DEV_PROJECT_ID, action, services: Object.fromEntries(Object.entries(after).map(([name, service]) => [name, service.status])) };
};

/** Retire only the two known redundant DEV runtimes, preserving their disks, configuration and data. */
export const retireDevStorefronts = async ({ config: value, client = zeropsClientFromEnv(), log = () => {} }) => {
  const config = assertDevConfig(value);
  const retained = await assertProjectServices(config, { client });
  if (['app', 'storefront'].some((name) => retained[name].status !== 'ACTIVE')) {
    throw new Error('Keep the old DEV storefronts until the retained app and storefront are ACTIVE');
  }
  const targets = {};
  for (const [name, id] of Object.entries(RETIRED)) {
    const service = await client.service(id);
    if (service.id !== id || service.projectId !== DEV_PROJECT_ID || service.name !== name) {
      throw new Error(`Retired DEV ${name} identity mismatch`);
    }
    if (!['ACTIVE', 'STOPPED', 'READY_TO_DEPLOY'].includes(service.status)) {
      throw new Error(`Retired DEV ${name} is transitioning; refusing retirement`);
    }
    targets[name] = service;
  }
  for (const [name, service] of Object.entries(targets)) {
    if (service.status !== 'ACTIVE') continue;
    log(`retire: ${name}`);
    targets[name] = await client.stopService(service.id);
    if (targets[name].status !== 'STOPPED') throw new Error(`Retired DEV ${name} did not stop`);
  }
  return { projectId: DEV_PROJECT_ID, retired: Object.fromEntries(Object.entries(targets).map(([name, service]) => [name, service.status])) };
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
  const client = zeropsClientFromEnv(env);
  const options = { config, client, log: (message) => process.stderr.write(`${message}\n`) };
  return action === 'retire' ? retireDevStorefronts(options) : powerDev({ ...options, action: action === 'wake' ? 'start' : action, deployedOnly: action === 'wake', includeDatastores: values['include-datastores'] });
};

if (import.meta.main) {
  try { process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)), null, 2)}\n`); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
