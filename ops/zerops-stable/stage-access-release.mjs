#!/usr/bin/env node
// The STABLE release's access catalog step: what zerops-dev.yml's access catalog step does for DEV, for the preserved
// STABLE project, on every app delivery (.github/workflows/zerops-stage.yml).
//
// The app's start only checks the access catalog (#2249: an instance of the previous build cannot read what a release
// records), so once the delivery has verified that STABLE serves the release, this is the first step: before the
// Commerce portal reconcile, which lists the tenants' managed API keys, a read with field groups. Until the field paths
// of the releases published before releases carried them are recorded, every read with field groups of their parents
// answers 503; until the build's catalog is published, what it adds reaches no tenant.
//
//   ZEROPS_TOKEN=… ZEROPS_PROJECT_ID=… ZEROPS_APP_SERVICE_ID=… node ops/zerops-stable/stage-access-release.mjs --catalogs DIR
//
// On the app container over the project VPN (`ssh app`), as gha-bootstrap.mjs runs it for DEV: first the field paths
// of earlier releases from DIR/NNNN.json, oldest first (recordAccessHistory), then catalog publication only.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { REMOTE_APP_ROOT, REMOTE_COMPOSITION_URL, readCatalogs, recordAccessHistory, runRemote } from './gha-bootstrap.mjs';
import { assertProjectServices, createZeropsClient } from './maintenance.mjs';
import { STABLE_PORTAL_TARGET } from './stage-commerce-portal.mjs';

const refuse = (message) => {
  throw new Error(message);
};

/** The app container of the live project, as the Commerce portal reconcile reaches it. */
const liveDependencies = (token) => {
  const client = createZeropsClient({ token });
  return {
    assertServices: (stable) => assertProjectServices(stable, { client }),
    remote: (script, options) => runRemote(script, options),
  };
};

export const stageAccessRelease = async ({
  argv = process.argv.slice(2),
  deps,
  env = process.env,
  log = (line) => process.stderr.write(`${line}\n`),
} = {}) => {
  const { values } = parseArgs({ args: argv, options: { catalogs: { type: 'string' } }, strict: true });
  if (!values.catalogs) refuse('Usage: stage-access-release.mjs --catalogs DIR');
  const config = STABLE_PORTAL_TARGET;
  if (env.ZEROPS_PROJECT_ID !== config.projectId || env.ZEROPS_APP_SERVICE_ID !== config.services.app) {
    refuse('Unexpected STABLE target');
  }
  if (!env.ZEROPS_TOKEN) refuse('ZEROPS_TOKEN is required');
  const catalogs = readCatalogs(values.catalogs);
  const live = deps ?? liveDependencies(env.ZEROPS_TOKEN);
  const history = await recordAccessHistory({
    apply: true,
    catalogs,
    config,
    deps: { assertServices: live.assertServices, remote: (script) => live.remote(script, { capture: true }) },
    log,
  });
  const services = await live.assertServices(config);
  if (services.app.status !== 'ACTIVE') refuse('the app must be active before its access catalog is published');
  await live.remote([
    'set -eu',
    'umask 077',
    `cd ${REMOTE_APP_ROOT}`,
    'export NODE_ENV=production ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage',
    `export ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL=${REMOTE_COMPOSITION_URL}`,
    'export ONTOS_DATABASE_POOL_SHARED=false',
    'node scripts/authorization-catalog-publish.mts --keep-superseded --application-live',
  ].join('\n'));
  return { history, release: { applied: true } };
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(await stageAccessRelease(), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
