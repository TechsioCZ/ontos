#!/usr/bin/env node
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { assertProjectServices } from './maintenance.mjs';
import { createSecretStore } from './secret-store.mjs';
import { checkStorefrontKeys, ensureStorefrontKeys, ownerRecord, storefrontKeys as keys } from './secrets.mjs';

// The preserved stage-edge environment supplies the *entire* owner map, not the DEV bootstrap bundle.
const projectId = 't1ljmn3DRDafgi8AuPvhdQ';
const app = 'AcUzxMdtSoSjmtPOShXrjg';

/** Offline only. Never generate a key during delivery: all replicas and later releases must agree. */
export async function extendStageOwners(input, output) {
  const metadata = await lstat(input);
  if (!metadata.isFile() || (metadata.mode & 0o077) !== 0) throw new Error('Expected a private owner file');
  const owners = ownerRecord(await readFile(input, 'utf8'));
  if (!owners['shell-super-app']?.BETTER_AUTH_SECRET) throw new Error('Expected the complete stage owner map');
  ensureStorefrontKeys(owners);
  await writeFile(output, JSON.stringify(owners), { flag: 'wx', mode: 0o600 });
}

export function verifyStageOwners(entries, desired) {
  const stored = entries.filter(({ key }) => key === 'ONTOS_OWNER_SECRETS_JSON');
  if (stored.length !== 1) throw new Error('Expected one installed owner map');
  const current = ownerRecord(stored[0].content);
  const next = ownerRecord(desired);
  checkStorefrontKeys(next);
  if (!current['shell-super-app']?.BETTER_AUTH_SECRET) throw new Error('Incomplete installed owner map');
  for (const [owner, key] of keys) {
    const direct = entries.filter((entry) => entry.key === key);
    if (direct.length > 1 || (direct.length === 1 && direct[0].content !== next[owner][key])) {
      throw new Error(`Conflicting direct service setting for ${key}`);
    }
  }
  const migrating = keys.some(([owner, key]) => current[owner]?.[key] === undefined);
  for (const [owner, settings] of Object.entries(current)) {
    for (const [key, value] of Object.entries(settings)) {
      const immutable = migrating || keys.some(([id, name]) => id === owner && name === key);
      if (!next[owner]?.[key] || (immutable && next[owner][key] !== value)) {
        throw new Error('Preserve the complete owner map and installed storefront keys');
      }
    }
  }
}

async function main() {
  const [, , command, input, output] = process.argv;
  if (command === 'extend' && process.argv.length === 5) return extendStageOwners(input, output);
  if (command !== 'verify' || process.argv.length !== 3 || process.env.ZEROPS_PROJECT_ID !== projectId ||
      process.env.ZEROPS_APP_SERVICE_ID !== app) throw new Error('Unexpected STABLE target or command');
  await assertProjectServices({ projectId, services: { app } });
  const store = createSecretStore({ token: process.env.ZEROPS_TOKEN });
  verifyStageOwners(await store.list(app), process.env.OWNER_SECRETS);
}

if (import.meta.main) {
  main().catch(() => {
    process.stderr.write('STABLE owner check failed. Verify the complete private bundle and both storefront keys; see ops/zerops-stable/README.md.\n');
    process.exitCode = 1;
  });
}
