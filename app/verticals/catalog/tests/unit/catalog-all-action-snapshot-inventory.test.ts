import { getVerticalRuntimeActions } from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';

import { catalogPublicOperationContracts } from '../../shared/api.ts';
import { catalogManifest } from '../../vertical.manifest.ts';
import { catalogRegistration } from '../../vertical.registration.ts';

describe('all published Catalog Action snapshot/recovery tuples', () => {
  it('covers exactly the published registry and manifest inventory', () => {
    const manifestKeys = catalogManifest.publicSurface.actions.map((action) => action.descriptor.actionKey);
    const runtimeKeys = getVerticalRuntimeActions(catalogRegistration).map((action) => action.descriptor.actionKey);
    expect(manifestKeys.length).toBeGreaterThan(0);
    expect(new Set(manifestKeys).size).toBe(manifestKeys.length);
    expect(new Set(runtimeKeys)).toEqual(new Set(manifestKeys));
  });

  for (const action of catalogManifest.publicSurface.actions) {
    const { actionKey, schemaVersion } = action.descriptor;
    const slug = actionKey.slice('commerce.catalog.'.length);

    it(`${actionKey} publishes tenant-scoped action and recovery permissions`, () => {
      expect(actionKey).toBe(`commerce.catalog.${slug}`);
      const publicContract = Object.entries(catalogPublicOperationContracts).find(([key]) => key === actionKey)?.[1];
      expect(publicContract).toMatchObject({
        accessKind: 'action',
        permission: actionKey,
        scope: 'tenant',
      });
      const recoveryContract = Object.entries(catalogPublicOperationContracts).find(
        ([key]) => key === `commerce.catalog.api.${slug}-recovery`,
      )?.[1];
      expect(recoveryContract).toMatchObject({
        permission: `commerce.catalog.read.${slug}-recovery`,
        scope: 'tenant',
      });
      const expectedSchemaVersion = Number(schemaVersion);
      expect(Number.isSafeInteger(expectedSchemaVersion)).toBe(true);
      expect(expectedSchemaVersion).toBeGreaterThan(0);
    });
  }
});
