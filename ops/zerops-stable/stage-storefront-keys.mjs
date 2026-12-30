#!/usr/bin/env node
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { stageBuyerVat, VAT_SETTING } from './stage-buyer-vat.mjs';
import { assertProjectServices } from './maintenance.mjs';
import { createSecretStore } from './secret-store.mjs';
import { checkStorefrontKeys, ensureStorefrontKeys, ownerRecord, storefrontKeys as keys } from './secrets.mjs';
import { preservePortalSettings, STABLE_PORTAL_TARGET } from './stage-commerce-portal.mjs';

/** Offline only. Never generate a key during delivery: all replicas and later releases must agree. */
export async function extendStageOwners(input, output) {
  const metadata = await lstat(input);
  if (!metadata.isFile() || (metadata.mode & 0o077) !== 0) throw new Error('Expected a private owner file');
  const owners = ownerRecord(await readFile(input, 'utf8'));
  if (!owners['shell-super-app']?.BETTER_AUTH_SECRET) throw new Error('Expected the complete stage owner map');
  ensureStorefrontKeys(owners);
  await writeFile(output, JSON.stringify(owners), { flag: 'wx', mode: 0o600 });
}

// Only fixed diagnostics about the check itself may reach the public workflow log.
class StageOwnerError extends Error {}

export function verifyStageOwners(entries, desired) {
  const stored = entries.filter(({ key }) => key === 'ONTOS_OWNER_SECRETS_JSON');
  if (stored.length !== 1) throw new StageOwnerError('Expected one installed owner map');
  const current = ownerRecord(stored[0].content);
  // The portal provisions its own settings after first install. Compare exactly the
  // GitHub-owned part of both maps and return the same update the sync may apply.
  const next = preservePortalSettings(ownerRecord(desired), current);
  try {
    stageBuyerVat(entries, current, next);
  } catch {
    throw new StageOwnerError(`Invalid or conflicting STABLE handovers for ${VAT_SETTING}`);
  }
  checkStorefrontKeys(next);
  if (!current['shell-super-app']?.BETTER_AUTH_SECRET) throw new StageOwnerError('Incomplete installed owner map');
  for (const [owner, key] of keys) {
    const direct = entries.filter((entry) => entry.key === key);
    if (direct.length > 1 || (direct.length === 1 && direct[0].content !== next[owner][key])) {
      throw new StageOwnerError(`Conflicting direct service setting for ${key}`);
    }
  }
  const migrating = keys.some(([owner, key]) => current[owner]?.[key] === undefined);
  for (const [owner, settings] of Object.entries(preservePortalSettings(current, current))) {
    for (const [key, value] of Object.entries(settings)) {
      if (owner === 'tax' && key === VAT_SETTING) continue; // History checked above.
      const immutable = migrating || keys.some(([id, name]) => id === owner && name === key);
      if (!next[owner]?.[key]) throw new StageOwnerError('Incomplete GitHub-managed owner map');
      if (immutable && next[owner][key] !== value) throw new StageOwnerError('Installed immutable setting differs');
    }
  }
  return next;
}

async function main() {
  const [, , command, input, output] = process.argv;
  if (command === 'extend' && process.argv.length === 5) return extendStageOwners(input, output);
  const { projectId, services: { app } } = STABLE_PORTAL_TARGET;
  if (command !== 'verify' || process.argv.length !== 3 || process.env.ZEROPS_PROJECT_ID !== projectId ||
      process.env.ZEROPS_APP_SERVICE_ID !== app) throw new StageOwnerError('Unexpected STABLE target or command');
  await assertProjectServices(STABLE_PORTAL_TARGET);
  const store = createSecretStore({ token: process.env.ZEROPS_TOKEN });
  verifyStageOwners(await store.list(app), process.env.OWNER_SECRETS);
}

if (import.meta.main) {
  main().catch((error) => {
    const reason = error instanceof StageOwnerError ? error.message : 'Unable to verify the private bundle or service settings';
    process.stderr.write(`STABLE owner check failed: ${reason}. See ops/zerops-stable/README.md.\n`);
    process.exitCode = 1;
  });
}
