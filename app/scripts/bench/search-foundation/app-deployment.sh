#!/bin/sh
# Sent to DEV as `ssh app 'sh -l -s'`. Only offline fixtures supply an app root.
exec node --input-type=module - "${1-/var/www/app}" 2>/dev/null <<'NODE'
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2];
const requireValid = (valid) => {
  if (!valid) process.exit(1);
};
const regularFile = (relative) => {
  let file = root;
  for (const component of relative.split('/')) {
    file = join(file, component);
    requireValid(!lstatSync(file).isSymbolicLink());
  }
  requireValid(lstatSync(file).isFile());
  return file;
};
const read = (relative) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(regularFile(relative)));
const revision = /^[a-f0-9]{40}$/;
requireValid(root && lstatSync(root).isDirectory());
const deploymentSha = read('.zerops/state/deployment-sha').replace(/\n$/, '');
requireValid(revision.test(deploymentSha));
// The unpacker records hashes of the verified app and worker archives, in order.
const archives = read('.zerops-release-digest');
requireValid(/^(?:[a-f0-9]{64}\n){2}$/.test(archives));
const releaseDigest = createHash('sha256').update(archives).digest('hex');
const dist = 'verticals/commerce-storefront-api/dist';
regularFile(`${dist}/zerops-entry.mjs`);
const { deliveryUnit, surfaces: { api } } = JSON.parse(read(`${dist}/ultramodern-build.json`));
const { sourceRevision, buildMarker } = deliveryUnit;
requireValid(typeof sourceRevision === 'string' && revision.test(sourceRevision));
requireValid(typeof buildMarker === 'string' && /^[a-f0-9]{64}$/.test(buildMarker));
requireValid(api.surface === 'api');
for (const unit of [deliveryUnit, api]) {
  requireValid(unit.appId === 'commerce-storefront-api' && unit.unitId === 'app/commerce-storefront-api' &&
    unit.packageName === '@app/commerce-storefront-api' && unit.sourceRevision === sourceRevision &&
    unit.buildMarker === buildMarker && unit.build === buildMarker);
}
// A reused storefront may have been built from an earlier revision.
console.log(JSON.stringify({ buildMarker, deploymentSha, releaseDigest, sourceRevision }));
NODE
