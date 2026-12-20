import { getVerticalRuntimeActions } from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';

import { catalogManifest } from '../../vertical.manifest.ts';
import { catalogRegistration } from '../../vertical.registration.ts';

describe('published Catalog Actions', () => {
  it('covers exactly the published registry and manifest inventory', () => {
    const manifestKeys = catalogManifest.publicSurface.actions.map((action) => action.descriptor.actionKey);
    const runtimeKeys = getVerticalRuntimeActions(catalogRegistration).map((action) => action.descriptor.actionKey);
    expect(manifestKeys.length).toBeGreaterThan(0);
    expect(new Set(manifestKeys).size).toBe(manifestKeys.length);
    expect(new Set(runtimeKeys)).toEqual(new Set(manifestKeys));
  });

  for (const action of catalogManifest.publicSurface.actions) {
    const { actionKey, schemaVersion } = action.descriptor;
    it(`${actionKey} publishes a positive integer schema version`, () => {
      const expectedSchemaVersion = Number(schemaVersion);
      expect(Number.isSafeInteger(expectedSchemaVersion)).toBe(true);
      expect(expectedSchemaVersion).toBeGreaterThan(0);
    });
  }
});
