import { expect, it } from 'effect-rstest';

import { confirmAssetAction, uploadAssetAction } from '../../src/index.ts';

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
