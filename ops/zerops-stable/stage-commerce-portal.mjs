#!/usr/bin/env node
// The STABLE release's Commerce portal: what zerops-dev.yml's "Reconcile the Commerce portal" step does for DEV, for the
// preserved STABLE project, on every delivery (.github/workflows/zerops-stage.yml).
//
// A tenant whose portal is still a legacy principal of an earlier release (or holds a key no principal lists) is refused by Core on
// every binding read (HTTP 403), so each of its customers' enrollments ends FAILED however often it restarts.
// gha-bootstrap.mjs `commercePortal` gives the tenant the `commerce-identity-provider` principal, a new key, the
// deployment secrets before the rolling app push. Only after the new app serves with those settings does the
// release register the workloads and retire the old key. STABLE never stops its only app to reload secrets.
//
// Two things make that hold on STABLE, where DEV's secrets are written by the install:
//   - the release writes the whole GitHub owner map to the app (stage-owner-secrets.mjs), so the portal's settings
//     would return to the token-only key with every release. They are the reconcile's, not the map's: a release keeps
//     the live value of each of them (preservePortalSettings).
//   - the tenants' owners sign in to issue the key: STABLE_BOOTSTRAP_JSON of the stage-edge environment holds the
//     bundle's spec and accounts, the file DEV's step reads (kind ontos.stable.bootstrap, projectId STABLE's).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCatalog } from './bootstrap.mjs';
import { commercePortal, liveRunDependencies, parsePortalBundle, portalOwnerSecrets } from './gha-bootstrap.mjs';
import { createZeropsClient } from './maintenance.mjs';

/** The preserved STABLE project and the one service the reconcile writes; demoProjectId is DEV, the guard's other side. */
export const STABLE_PORTAL_TARGET = Object.freeze({
  demoProjectId: 'TMULOfPyTFWAKabzFcvANQ',
  origins: Object.freeze({ shell: 'https://ontos-stage.web-revolution.cz' }),
  projectId: 't1ljmn3DRDafgi8AuPvhdQ',
  services: Object.freeze({ app: 'AcUzxMdtSoSjmtPOShXrjg' }),
});

/** [owner, setting] of every value the portal reconcile writes (gha-bootstrap.mjs portalOwnerSecrets). */
export const PORTAL_SETTINGS = Object.freeze(
  Object.entries(portalOwnerSecrets({}, { deployment: {}, verification: {} })).flatMap(([owner, settings]) =>
    Object.keys(settings).map((setting) => [owner, setting]),
  ),
);

/**
 * The owner map a release writes: the GitHub map, except every portal setting the app already holds. The reconcile
 * owns those from the first run on; the app's first value (the one the map itself wrote) is the old portal's.
 */
export const preservePortalSettings = (desired, live) => {
  const owners = Object.fromEntries(Object.entries(desired).map(([owner, settings]) => [owner, { ...settings }]));
  for (const [owner, setting] of PORTAL_SETTINGS) {
    if (live[owner]?.[setting] !== undefined) delete owners[owner]?.[setting];
  }
  return owners;
};

const refuse = (message) => {
  throw new Error(message);
};

export const stageCommercePortal = async ({ env = process.env, log = (line) => process.stderr.write(`${line}\n`) } = {}) => {
  const scope = env.STAGE_DELIVERY_SCOPE;
  if (scope !== 'all' && scope !== 'app-akros') refuse('Expected STAGE_DELIVERY_SCOPE all or app-akros');
  const storefront = env.ZEROPS_STOREFRONT_SERVICE_ID;
  if (!storefront?.trim()) refuse('Expected the STABLE AKROS storefront service');
  const config = { ...STABLE_PORTAL_TARGET, services: { ...STABLE_PORTAL_TARGET.services, storefront } };
  if (env.ZEROPS_PROJECT_ID !== config.projectId || env.ZEROPS_APP_SERVICE_ID !== config.services.app) {
    refuse('Unexpected STABLE target');
  }
  if (!env.ZEROPS_TOKEN) refuse('ZEROPS_TOKEN is required');
  const phase = env.STAGE_PORTAL_PHASE;
  if (phase !== 'prepare' && phase !== 'activate') refuse('Expected STAGE_PORTAL_PHASE prepare or activate');
  const bundle = parsePortalBundle(env.STABLE_BOOTSTRAP_JSON, { catalog: loadCatalog(), config });
  const deps = liveRunDependencies({ client: createZeropsClient({ token: env.ZEROPS_TOKEN }), config, token: env.ZEROPS_TOKEN });
  return commercePortal({ bundle, config, deps, log, phase, scope });
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(await stageCommercePortal(), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
