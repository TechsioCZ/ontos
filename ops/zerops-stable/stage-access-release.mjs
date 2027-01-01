#!/usr/bin/env node
// The STABLE release's access catalog step: what zerops-dev.yml's access catalog step does for DEV, for the preserved
// STABLE project, on every app delivery (.github/workflows/zerops-stage.yml).
//
// The app's start proves access, not the new catalog (#2249: an instance of the previous build cannot read what a release
// records), so once the delivery has verified that STABLE serves the release, this is the first step: before the
// Commerce portal reconcile, which lists the tenants' managed API keys, a read with field groups. Until the field paths
// of the releases published before releases carried them are recorded, every read with field groups of their parents
// answers 503; until the build's catalog is published, what it adds reaches no tenant.
//
//   ZEROPS_TOKEN=… ZEROPS_PROJECT_ID=… ZEROPS_APP_SERVICE_ID=… node ops/zerops-stable/stage-access-release.mjs --catalogs DIR
//
// On the app container over the project VPN (`ssh app`), as gha-bootstrap.mjs runs it for DEV: first the field paths
// of earlier releases from DIR/NNNN.json, oldest first (recordAccessHistory), then catalog publication. Only
// ordinary promotions also reconcile the declared shop roles: reviewed evidence authorizes publication alone.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { REMOTE_APP_ROOT, REMOTE_COMPOSITION_URL, catalogPublication, readCatalogs, recordAccessHistory, runRemote } from './gha-bootstrap.mjs';
import { assertProjectServices, createZeropsClient } from './maintenance.mjs';
import { STABLE_PORTAL_TARGET } from './stage-commerce-portal.mjs';

const refuse = (message) => {
  throw new Error(message);
};

// The publisher emits its outcome before any follow or refusal. A kept release can exit
// successfully (omissions only), but it never proves this build was published.
const protectedPublication = (publish) => {
  const publisher = 'scripts/authorization-catalog-publish.mts';
  const digest = createHash('sha256').update(readFileSync(new URL(`../../app/${publisher}`, import.meta.url))).digest('hex');
  return [
    'private="$(mktemp -d)"',
    `trap 'rm -rf "$private"' EXIT`,
    'status=0',
    `${publish} >"$private/result" || status=$?`,
    'cat "$private/result"',
    `outcome="$(awk '$1 == "Access" && $2 == "catalog" && $3 == "publication:" && $5 ~ /^release=/ && $6 ~ /^attempt=/ && $7 ~ /^composition=/ { print $4; exit }' "$private/result")"`,
    'if [ "$outcome" = kept_current ]; then',
    '  if [ "$status" -eq 0 ]; then status=1; fi',
    `  if printf '%s\\n' '${digest}  ${publisher}' | sha256sum -c - >/dev/null; then`,
    `    node ${publisher} --check || :`,
    '  fi',
    'elif [ "$status" -eq 0 ]; then',
    '  case "$outcome" in published|unchanged|no_release_yet) ;; *) echo "Missing or unexpected catalog publication outcome" >&2; exit 1 ;; esac',
    'fi',
    'if [ "$status" -ne 0 ]; then exit "$status"; fi',
    // At boot the previous catalog was still in force. Reconcile only after publication and full-access follow
    // succeeded. The command's per-operator output (including logins) must not enter the delivery log.
    'if [ "$outcome" != no_release_yet ]; then',
    '  node scripts/demo/erp-editor-grants.mts >"$private/grants" 2>&1 || { echo "Shop role reconciliation failed after catalog publication" >&2; exit 1; }',
    '  echo "Shop roles reconciled against the served catalog"',
    'fi',
  ].join('\n');
};

/** The app container of the live project, as the Commerce portal reconcile reaches it. */
const liveDependencies = (token) => {
  const client = createZeropsClient({ repeatServiceRead: true, token });
  return {
    assertServices: (stable) => assertProjectServices(stable, { client }),
    remote: (script, options) => runRemote(script, options),
    validateCovered: (directory, covered) => {
      const validator = fileURLToPath(new URL('../../app/scripts/zerops/validate-release-catalogs.mts', import.meta.url));
      execFileSync(process.execPath, [validator, ...covered.map(({ name }) => path.join(directory, name))], { stdio: 'inherit' });
    },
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
  const review = env.STABLE_REVIEWED_TRANSITION;
  if (review && env.GITHUB_EVENT_NAME !== 'workflow_dispatch') refuse('Reviewed publication requires STABLE dispatch');
  const publish = catalogPublication(review);
  const catalogs = readCatalogs(values.catalogs);
  const live = deps ?? liveDependencies(env.ZEROPS_TOKEN);
  const history = await recordAccessHistory({
    apply: true,
    catalogs,
    config,
    deps: {
      assertServices: live.assertServices,
      remote: (script) => live.remote(script, { capture: true }),
      validateCovered: (covered) => live.validateCovered(values.catalogs, covered),
    },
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
    // The project verified above: erp-editor-grants.mts extends AKROS's Retail customer role on STABLE only, and
    // DEV declares the same deployment environment.
    `export ZEROPS_PROJECT_ID=${config.projectId}`,
    review ? publish : protectedPublication(publish),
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
