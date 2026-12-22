#!/usr/bin/env node
// Measured DEV policy at STABLE's resource envelope, not STABLE provisioning defaults.
// app: 4..8 dedicated cores (4 at start) and 4..8 GiB. Measured on DEV (2026-12-11): the Shell, the owners and the
// host on two shared cores ran at about a third of a core each under heavy host steal (host load ~90) while the Shell's
// event loop read 55 % busy; 50 storefront searches in flight all hit the 10 s deadline. Four dedicated cores, eight
// under load fixed that. Memory: one process each summed to about 3 GiB of RSS, two owners and one Shell about 5.1
// GiB; two owners, one storefront search process and one Shell take about 5 GiB (app/scripts/zerops/http-processes.mts).
// From 2026-12-12 to 2026-12-22 capacity testing held the app at a fixed 8 GiB floor and 8 dedicated cores with three
// owner, four search and two Shell processes (~7 GiB RSS), which made DEV cost about twice STABLE; this policy reverts
// to STABLE's 4..8 GiB autoscaling envelope.
// storefront (2026-12-05): 943 unique runtime samples, RSS 122–139 MiB, observed CPU below 0.05 core. One shared core
// fixed (STABLE's envelope); memory 0.25..1 GiB.
// db18: STABLE's 1..2 shared cores and 2..4 GiB, no autoscaling profile. Zerops derives max_connections from the memory
// step, 50 per GiB (docs.zerops.io/postgresql/how-to/connect), and restarts PostgreSQL whenever autoscaling crosses a
// step (1, 2, 4, then every 8 GiB): at a 1 GiB floor it allowed 50 connections and restarted twice on 2026-12-11
// (57P03 in the app). Capacity testing used 4..8 dedicated cores and 8..15 GiB for 400 connections and no step
// restart; STABLE's 2..4 GiB is the current budget.
import { parseArgs } from 'node:util';
import { loadStableConfig } from '../zerops-stable/config.mjs';
import { assertProjectServices, zeropsClientFromEnv, ZEROPS_PUBLIC_API_URL } from '../zerops-stable/maintenance.mjs';
import { assertDevConfig, DEV_PROJECT_ID } from './lifecycle.mjs';

const fixed = (value) => Object.freeze(value);
export const DEV_SCALING = fixed({
  app: fixed({
    verticalAutoscaling: {
      cpuMode: 'DEDICATED', startCpuCoreCount: 4, swapEnabled: false,
      minResource: { cpuCoreCount: 4, memoryGBytes: 4, diskGBytes: 10 },
      maxResource: { cpuCoreCount: 8, memoryGBytes: 8, diskGBytes: 20 },
      minFreeResource: { cpuCoreCount: 0.1, cpuCorePercent: 0, memoryGBytes: 0.5, memoryPercent: 0 },
    }, horizontalAutoscaling: { minContainerCount: 1, maxContainerCount: 1 },
  }),
  storefront: fixed({
    verticalAutoscaling: {
      cpuMode: 'SHARED', startCpuCoreCount: 1, swapEnabled: true,
      minResource: { cpuCoreCount: 1, memoryGBytes: 0.25, diskGBytes: 1 },
      maxResource: { cpuCoreCount: 1, memoryGBytes: 1, diskGBytes: 2 },
      // Custom values accept at most three decimals, unlike the provider's 0.0625 default.
      minFreeResource: { cpuCoreCount: 0.1, cpuCorePercent: 0, memoryGBytes: 0.064, memoryPercent: 0 },
    }, horizontalAutoscaling: { minContainerCount: 1, maxContainerCount: 1 },
  }),
  db18: fixed({
    verticalAutoscaling: {
      cpuMode: 'SHARED', startCpuCoreCount: 1, swapEnabled: true,
      minResource: { cpuCoreCount: 1, memoryGBytes: 2, diskGBytes: 1 },
      maxResource: { cpuCoreCount: 2, memoryGBytes: 4, diskGBytes: 10 },
      minFreeResource: { cpuCoreCount: 0.1, cpuCorePercent: 20, memoryGBytes: 0.25, memoryPercent: 20 },
    },
  }),
  // SpiceDB already has one fixed-size Docker VM at 1 shared core and 1 GiB; it does not use runtime autoscaling.
});

/** A policy matches a service when its profile (none for runtimes) and every stated setting are in place. */
const sized = (service, { profile = null, ...settings }) => (service.autoscalingProfileId ?? null) === profile &&
  matches(service.currentAutoscaling, settings) && matches(service.customAutoscaling, settings);
const matches = (actual, expected) => Object.entries(expected).every(([key, value]) =>
  value !== null && typeof value === 'object' ? actual?.[key] != null && matches(actual[key], value) :
  typeof value === 'number' ? typeof actual?.[key] === 'number' && Math.abs(actual[key] - value) < 0.00001 : actual?.[key] === value);

export const createResourceApi = ({ token, fetchImpl = fetch }) => {
  if (!token) throw new Error('ZEROPS_TOKEN is required');
  const request = async (method, route, body) => {
    const response = await fetchImpl(`${ZEROPS_PUBLIC_API_URL}${route}`, {
      method, headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000),
    });
    const answer = await response.json();
    if (!response.ok) {
      const code = typeof answer?.error?.code === 'string' ? answer.error.code : 'unknown';
      const fields = Array.isArray(answer?.error?.meta) ? answer.error.meta.flatMap((item) =>
        Object.keys(item.metadata ?? {}).filter((key) => /^[\w.]+$/u.test(key))) : [];
      throw new Error(`DEV resource API failed: HTTP ${response.status} ${code}${fields.length > 0 ? ` (${fields.join(', ')})` : ''}`);
    }
    return answer;
  };
  return {
    read: (id) => request('GET', `/service-stack/${encodeURIComponent(id)}`),
    configure: async (id, { profile = null, ...settings }) => {
      const answer = await request('PUT', `/service-stack/${encodeURIComponent(id)}/autoscaling`, {
        autoscalingProfileId: profile, autoscalingProfileOverrides: null, customAutoscaling: settings,
      });
      // ConfigureAutoscaling returns ResponseProcessNil, unlike the direct process from start/stop.
      if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('DEV sizing returned an invalid ResponseProcessNil');
      return answer.process ?? null;
    },
    process: (id) => request('GET', `/process/${encodeURIComponent(id)}`),
  };
};

/** Plan every target before changing any; never apply this policy to a STABLE or unrecognized service. */
export const sizeDev = async ({ config: value, apply = false, client, api, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = () => {} }) => {
  const config = assertDevConfig(value);
  await assertProjectServices(config, { client });
  const plan = [];
  for (const [name, desired] of Object.entries(DEV_SCALING)) {
    const id = config.services[name], service = await api.read(id);
    if (service.id !== id || service.projectId !== DEV_PROJECT_ID || service.name !== name) throw new Error(`DEV ${name} resource identity mismatch`);
    if (service.status !== 'ACTIVE') throw new Error(`DEV ${name} must be ACTIVE before sizing`);
    plan.push({ name, id, desired, changed: !sized(service, desired) });
  }
  if (apply) for (const step of plan) {
    if (step.changed) {
      log(`size: ${step.name}`);
      let process = await api.configure(step.id, step.desired);
      const deadline = Date.now() + 15 * 60_000;
      if (process != null && typeof process.id !== 'string') throw new Error(`DEV ${step.name} resource operation returned an invalid process`);
      while (process != null && process.status !== 'FINISHED') {
        if (['FAILED', 'CANCELED'].includes(process.status)) throw new Error(`DEV ${step.name} resource process failed`);
        if (Date.now() > deadline) throw new Error(`DEV ${step.name} resource process timed out`);
        await pause(3000); process = await api.process(process.id);
      }
      await client.settledService(step.id);
    }
    const after = await api.read(step.id);
    if (after.id !== step.id || after.projectId !== DEV_PROJECT_ID || after.name !== step.name ||
        after.status !== 'ACTIVE' || !sized(after, step.desired)) throw new Error(`DEV ${step.name} resource readback does not match the policy`);
  }
  return { projectId: DEV_PROJECT_ID, applied: apply, services: plan.map(({ name, changed, desired }) => ({ name, changed, desired })) };
};

export const main = async (argv, env = process.env) => {
  const { values } = parseArgs({ args: argv, options: { config: { type: 'string' }, apply: { type: 'boolean', default: false } } });
  if (!values.config) throw new Error('Usage: resources.mjs --config CONFIG [--apply]');
  const config = assertDevConfig(await loadStableConfig(values.config));
  return sizeDev({ config, apply: values.apply, client: zeropsClientFromEnv(env), api: createResourceApi({ token: env.ZEROPS_TOKEN }), log: (message) => process.stderr.write(`${message}\n`) });
};
if (import.meta.main) {
  try { process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)), null, 2)}\n`); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
