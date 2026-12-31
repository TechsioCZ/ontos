import {
  extractVerticalRuntimeSafeDescriptors,
  getVerticalRuntimeActions,
  getVerticalRuntimeEntrypoints,
} from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';

import { catalogManifest } from '../../vertical.manifest.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { catalogRuntimeManifest } from '../../vertical.runtime-declaration.ts';
import { AddProductCategoryAssignmentActionApi } from '../../shared/apis/add-product-category-assignment-action.ts';
import { addProductCategoryAssignmentAction } from '../../src/actions/add-product-category-assignment.action.ts';
import { ConfirmGtinActionApi } from '../../shared/apis/confirm-gtin-action.ts';
import { confirmGtinAction } from '../../src/actions/confirm-gtin.action.ts';
import { bindInitialVariantSourceAction } from '../../src/actions/bind-initial-variant-source.action.ts';
import { correctProductAction } from '../../src/actions/correct-product.action.ts';
import { createProductAction } from '../../src/actions/create-product.action.ts';
import { createVariantAction } from '../../src/actions/create-variant.action.ts';
import { updateProductAction } from '../../src/actions/update-product.action.ts';
import { catalogBulkCommands } from '../support/catalog-bulk-commands.ts';

const actionPublications = [
  { action: confirmGtinAction, apiKey: 'confirm-gtin-action', recoveryKey: 'confirm-gtin-recovery' },
  {
    action: addProductCategoryAssignmentAction,
    apiKey: 'add-product-category-assignment-action',
    recoveryKey: 'add-product-category-assignment-recovery',
  },
  {
    action: bindInitialVariantSourceAction,
    apiKey: 'bind-initial-variant-source-action',
    recoveryKey: 'bind-initial-variant-source-recovery',
  },
  { action: correctProductAction, apiKey: 'correct-product-action', recoveryKey: 'correct-product-recovery' },
  { action: createProductAction, apiKey: 'create-product-action', recoveryKey: 'create-product-recovery' },
  { action: createVariantAction, apiKey: 'create-variant-action', recoveryKey: 'create-variant-recovery' },
  { action: updateProductAction, apiKey: 'update-product-action', recoveryKey: 'update-product-recovery' },
];

/** Core's saved reply stands in for a recovery Read only where the PostgreSQL replay proof runs for the Action. */
const provenReplays: ReadonlySet<string> = new Set(catalogBulkCommands.map(({ actionKey }) => actionKey));

describe('Catalog Action HTTP publication', () => {
  const runtimeActions = getVerticalRuntimeActions(catalogRegistration);

  it('pairs each registered Action with one published recovery Read or a proven replay', () => {
    const { actions, api } = catalogManifest.publicSurface;
    const manifestKeys = actions.map(({ descriptor }) => descriptor.actionKey);
    expect(manifestKeys.length).toBeGreaterThan(0);
    expect(new Set(runtimeActions.map(({ descriptor }) => descriptor.actionKey))).toEqual(new Set(manifestKeys));

    expect([...provenReplays].toSorted()).toEqual([
      'commerce.catalog.assign-skus-bulk',
      'commerce.catalog.complete-source-products-bulk',
      'commerce.catalog.create-products-bulk',
      'commerce.catalog.prepare-source-products-bulk',
      'commerce.catalog.set-product-localized-facts-bulk',
      'commerce.catalog.set-variant-localized-facts-bulk',
    ]);
    expect(manifestKeys).toEqual(expect.arrayContaining([...provenReplays]));
    const expectedReads = new Set<string>();
    for (const { descriptor } of actions) {
      const { actionKey, schemaVersion } = descriptor;
      expect(actionKey).toMatch(/^commerce\.catalog\./u);
      const version = Number(schemaVersion);
      expect(Number.isSafeInteger(version), actionKey).toBe(true);
      expect(version, actionKey).toBeGreaterThan(0);
      if (provenReplays.has(actionKey)) {
        continue;
      }
      const name = `${actionKey.slice('commerce.catalog.'.length)}-recovery`;
      expect(api[name], name).toBeDefined();
      expectedReads.add(name);
    }
    expect(new Set(Object.keys(api).filter((name) => name.endsWith('-recovery')))).toEqual(expectedReads);
  });

  it('keeps native Actions and their exact recovery Reads without publishing Action clients as lazy module Reads', () => {
    const published = extractVerticalRuntimeSafeDescriptors(catalogRegistration);
    const lazyApiKeys = Object.keys(getVerticalRuntimeEntrypoints(catalogRegistration).api ?? {});
    for (const { action, apiKey, recoveryKey } of actionPublications) {
      expect(runtimeActions).toContain(action);
      expect(
        published.actions.some(
          ({ actionKey, schemaVersion }) =>
            actionKey === action.descriptor.actionKey && schemaVersion === action.descriptor.schemaVersion,
        ),
      ).toBe(true);
      expect(lazyApiKeys).not.toContain(apiKey);
      expect(lazyApiKeys).toContain(recoveryKey);
      expect(
        published.operationContracts.some(
          ({ apiKey: publicApiKey, entrypoint }) =>
            publicApiKey === `commerce.catalog.${apiKey}` &&
            entrypoint.entrypointKey === action.descriptor.entrypoint.entrypointKey,
        ),
      ).toBe(true);
      expect(
        published.operationContracts.some(
          ({ apiKey: publicApiKey, entrypoint }) =>
            publicApiKey === `commerce.catalog.${recoveryKey}` &&
            entrypoint.entrypointKey === `commerce.catalog.api.${recoveryKey}`,
        ),
      ).toBe(true);
    }
    expect(catalogRuntimeManifest.publicSurface.api['confirm-gtin-action']).toBe(ConfirmGtinActionApi);
    expect(catalogRuntimeManifest.publicSurface.api['add-product-category-assignment-action']).toBe(
      AddProductCategoryAssignmentActionApi,
    );
  });
});
