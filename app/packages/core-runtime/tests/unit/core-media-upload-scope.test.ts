import { expect, it } from 'effect-rstest';

import { confirmAssetAction, coreActionCatalog, uploadAssetAction } from '../../src/index.ts';

it('exposes no storage location, provider or key in either Action payload or result', () => {
  for (const registration of [uploadAssetAction, confirmAssetAction]) {
    for (const schema of [registration.descriptor.payloadSchema, registration.descriptor.resultSchema]) {
      const fields = Object.keys(schema.fields);
      for (const forbidden of [
        'storageKey',
        'storageProvider',
        'storageObjectVersionRef',
        'url',
        'signedUrl',
        'locator',
      ]) {
        expect(fields).not.toContain(forbidden);
      }
    }
  }
});

it('adds only the upload legs, rename, the integrity record and public use (D27) as Core Media Actions: no delete', () => {
  const mediaActions = coreActionCatalog.filter(({ owningModuleKey }) => owningModuleKey === 'core.media');
  expect(mediaActions.map(({ actionKey }) => actionKey).toSorted()).toEqual([
    'core.media.confirm-asset',
    'core.media.grant-public-use',
    'core.media.record-asset-integrity-failure',
    'core.media.rename-display-filename',
    'core.media.revoke-public-use',
    'core.media.upload-asset',
  ]);
});
