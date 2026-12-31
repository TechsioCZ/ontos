#!/usr/bin/env node
// The STABLE release's owner map: the GitHub secret DEMO_IMMUTABLE_RELEASE_SECRETS written to the app's
// ONTOS_OWNER_SECRETS_JSON, plus the reviewed AKROS VAT handover, except the Commerce portal's settings, which the release's portal reconcile owns
// (stage-commerce-portal.mjs). Prints each key and whether it changed, never a value.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertProjectServices } from './maintenance.mjs';
import { createSecretStore } from './secret-store.mjs';
import { applySecrets } from './secrets.mjs';
import { STABLE_PORTAL_TARGET } from './stage-commerce-portal.mjs';
import { verifyStageOwners } from './stage-storefront-keys.mjs';

const OWNER_SECRETS = 'ONTOS_OWNER_SECRETS_JSON';

export const syncStageOwnerSecrets = async ({ desired, store, assertServices = assertProjectServices }) => {
  const config = STABLE_PORTAL_TARGET;
  /** @type {{ key: string, content: string }[]} */
  const entries = await store.list(config.services.app);
  const owners = verifyStageOwners(entries, desired);
  const installed = entries.find(entry => entry.key === OWNER_SECRETS);
  if (installed === undefined) throw new Error('Missing installed owner map');
  return applySecrets({
    apply: true,
    assertServices,
    bundle: {
      projectId: config.projectId,
      schemaVersion: 1,
      services: { app: { [OWNER_SECRETS]: JSON.stringify(owners) } },
    },
    config,
    confirmRotation: true,
    expectedOwnerMap: installed.content,
    store,
  });
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const env = process.env;
    if (
      process.argv.length !== 2 ||
      env.ZEROPS_PROJECT_ID !== STABLE_PORTAL_TARGET.projectId ||
      env.ZEROPS_APP_SERVICE_ID !== STABLE_PORTAL_TARGET.services.app
    ) {
      throw new Error('Unexpected STABLE target');
    }
    const { changes } = await syncStageOwnerSecrets({
      desired: env.OWNER_SECRETS,
      store: createSecretStore({ token: env.ZEROPS_TOKEN }),
    });
    for (const { action, key } of changes) process.stdout.write(`${key} is ${action === 'unchanged' ? 'unchanged' : 'written'}\n`);
  } catch (error) {
    process.stderr.write(`STABLE owner map sync failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  }
}
