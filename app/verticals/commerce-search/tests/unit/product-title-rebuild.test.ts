import type { ProductDetailResponse } from '@app/catalog-selection-contracts/product-detail';
import { ProductDetailResponseSchema } from '@app/catalog-selection-contracts/product-detail';
import { CatalogProductInventoryResponseSchema } from '@app/catalog-selection-contracts/catalog-product-inventory';
import { CoreSearchGenerationCommandSchema } from '@app/core-runtime';
import { makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { commerceSearchRegistration } from '../../vertical.registration.ts';
import { rebuildProductTitleProjectionAction } from '../../src/actions/rebuild-product-title-projection.action.ts';
import { productTitleProjection } from '../../src/projection/product-title-identity.ts';
import { stageProductTitleManifest, productTitleTupleDigest } from '../../src/projection/product-title-manifest.ts';
import {
  productTitleProjectionRegistration,
  productTitleProjectionSource,
  validateProductTitleManifest,
} from '../../src/projection/product-title-registration.ts';
import type { ProductTitleCatalogSource } from '../../src/services/product-title-catalog-source.ts';
import { confirmProductInventoryEpoch, observeProductTitles } from '../../src/services/product-title-observations.ts';
import { rebuildProductTitleProjectionWorkerWorker } from '../../src/workers/rebuild-product-title-projection-worker.worker.ts';

const tenantId = 'c0143aa8-44b3-4f4b-aedd-58258382f2ac';
const productId = '00000000-0000-4000-8000-000000000001';
const variantId = '00000000-0000-4000-8000-000000000002';
const generationKey = '00000000-0000-4000-8000-000000000003';
const languageTag = 'en-US';
const productRef = { ...productTitleProjectionSource, resourceId: productId, tenantId };
const principal = {
  authBindingId: '60000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:product-title-rebuild-test',
  authMethod: 'session' as const,
  principalId: '50000000-0000-4000-8000-000000000001',
  tenantId,
};
const request = {
  payload: { languageTag },
  principal,
  registration: rebuildProductTitleProjectionAction,
  transport: { correlationId: 'product-title-rebuild', idempotencyKey: 'rebuild-1' },
};

it.effect('only the authorized tenant operator commits a linked event; replay queues no duplicate', () =>
  Effect.gen(function* governedRebuild() {
    const denied = yield* makeActionTestHarness({ access: 'denied', ownerRegistration: commerceSearchRegistration });
    const forbidden = yield* denied.runtime.runAction(request).pipe(Effect.flip);
    expect(Predicate.isTagged(forbidden, 'ActionPermissionDenied')).toBe(true);
    expect(denied.snapshot().committed).toEqual([]);

    const allowed = yield* makeActionTestHarness({ access: 'allowed', ownerRegistration: commerceSearchRegistration });
    const receipt = yield* allowed.runtime.runAction(request);
    expect(receipt.status).toBe('QUEUED');
    const replay = yield* allowed.runtime.runAction(request).pipe(Effect.flip);
    expect(Predicate.isTagged(replay, 'ActionAlreadyCommitted')).toBe(true);
    const { committed } = allowed.snapshot();
    expect(committed).toHaveLength(1);
    const { producerModuleKey, topic } = rebuildProductTitleProjectionWorkerWorker.descriptor;
    expect(committed[0]?.evidence.domainEvents).toEqual([
      {
        eventType: topic,
        payloadJson: { languageTag },
        producerModuleKey,
        subjectModuleKey: 'core.identity',
        subjectResourceId: tenantId,
        subjectResourceType: 'tenant',
      },
    ]);
    expect(committed[0]?.evidence.outboxMessages).toEqual([
      { domainEventIndex: 0, message: { payloadJson: { languageTag }, producerModuleKey, topic } },
    ]);
  }),
);

it.effect('rejects locale aliases and noncanonical spellings without publishing a request', () =>
  Effect.gen(function* rejectLocaleAlias() {
    const harness = yield* makeActionTestHarness({ access: 'allowed', ownerRegistration: commerceSearchRegistration });
    const rejected = yield* harness.runtime
      .runAction({ ...request, payload: { languageTag: 'EN-us' } })
      .pipe(Effect.flip);
    expect(Predicate.isTagged(rejected, 'RebuildProductTitleProjectionLocaleInvalid')).toBe(true);
    expect(harness.snapshot().committed).toEqual([]);
  }),
);

const root = (epoch: string) =>
  Schema.decodeUnknownSync(CatalogProductInventoryResponseSchema)({
    basis: {
      contractVersion: '1',
      epoch,
      epochScope: 'product_identity_and_lifecycle',
      ownerModuleId: 'commerce.catalog',
      population: 'all_product_lifecycles',
      revisionSemantics: 'observed_in_page_snapshot',
      sort: 'product_id_uuid_ascending',
      tenantId,
    },
    coverage: 'identity_lifecycle_interval',
    interval: { kind: 'root', throughProductId: productId },
    items: [{ currentRevision: 7, lifecycle: 'ACTIVE', productRef }],
    kind: 'page',
    position: { kind: 'suffix_exhausted' },
  });
const catalogTitle = (localized: ProductDetailResponse['localized']) =>
  Schema.decodeUnknownSync(ProductDetailResponseSchema)({
    localized,
    product: {
      catalogReady: true,
      createdAt: '2026-01-01T00:00:00Z',
      lifecycle: 'ACTIVE',
      name: 'Never use the legacy name',
      productRef,
      revision: 8,
      updatedAt: '2026-01-01T00:00:00Z',
      variants: [
        {
          lifecycle: 'ACTIVE',
          productRef,
          variantId,
          variantRef: {
            moduleId: 'commerce.catalog',
            resourceId: variantId,
            resourceType: 'commerce.catalog.variant',
            tenantId,
          },
        },
      ],
    },
  });
const catalog = (localized: ProductDetailResponse['localized'], epoch = '2'): ProductTitleCatalogSource => ({
  inventory: () => Effect.succeed({ _tag: 'Ok', value: root(epoch) }),
  product: () => Effect.succeed({ _tag: 'Ok', value: catalogTitle(localized) }),
});

it.effect('stages only exact current title text; the proof binds scope, revision, count and the staged digest', () =>
  Effect.gen(function* exactTitleManifest() {
    const source = catalog({
      description: 'Never index me',
      kind: 'PRESENT',
      locale: languageTag,
      name: 'Current Title',
      revision: 3,
    });
    const observation = yield* observeProductTitles(source, tenantId, languageTag);
    expect(observation).toEqual({ epoch: '2', tuples: [[productId, '8', 'Current Title']] });
    const manifest = yield* stageProductTitleManifest({
      observations: observation.tuples,
      rebuildVersion: '15',
      tenantId,
    });
    expect(manifest.pages).toEqual([
      [
        {
          archived: false,
          facets: [],
          metadata: [],
          projectionVersion: '15',
          ref: productRef,
          searchableText: ['Current Title'],
          sourceRevision: '8',
          title: 'Current Title',
        },
      ],
    ]);
    const coverage = {
      epoch: observation.epoch,
      kind: 'catalog_identity_lifecycle_epoch_with_observed_titles',
      languageTag,
      tupleCount: 1,
      tupleDigest: yield* productTitleTupleDigest(observation.tuples),
      tuples: observation.tuples,
    };
    const command = yield* Schema.decodeUnknownEffect(CoreSearchGenerationCommandSchema)({
      ...productTitleProjectionSource,
      coverage,
      expectedActiveRevision: '0',
      expectedDigest: manifest.digest,
      expectedDocumentCount: 1,
      expectedInvalidationRevision: '0',
      generationKey,
      kind: 'activate',
      projection: productTitleProjection(languageTag),
      tenantId,
    });
    if (command.kind !== 'activate') {
      yield* Effect.die('Expected activation command');
      return;
    }
    const activation = { ...command, documentCount: 1, rebuildVersion: '15' };
    expect(yield* validateProductTitleManifest(activation)).toEqual({ epoch: '2', tenantId });
    expect(productTitleProjectionRegistration.requiresTitleEvidence).toBe(true);
    for (const mismatch of [
      { ...activation, documentCount: 0 },
      { ...activation, expectedDigest: 'a'.repeat(64) },
      { ...activation, coverage: { ...coverage, languageTag: 'en-GB' } },
      { ...activation, coverage: { ...coverage, tuples: [[productId, '7', 'Current Title']] } },
    ]) {
      const failure = yield* validateProductTitleManifest(mismatch).pipe(Effect.flip);
      expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
    }
  }),
);

it.effect('never replaces the exact language with a fallback and refuses a changed Catalog epoch', () =>
  Effect.gen(function* rejectIncompleteSources() {
    const wrong = yield* observeProductTitles(
      catalog({ kind: 'PRESENT', locale: 'en', name: 'Fallback', revision: 3 }),
      tenantId,
      languageTag,
    ).pipe(Effect.flip);
    expect(Predicate.isTagged(wrong, 'CoreSearchProjectionUnavailable')).toBe(true);
    const missing = yield* observeProductTitles(
      catalog({ kind: 'MISSING_TRANSLATION', requestedLocale: languageTag }),
      tenantId,
      languageTag,
    );
    expect(missing).toEqual({ epoch: '2', tuples: [] });
    const changed = yield* confirmProductInventoryEpoch(
      catalog({ kind: 'MISSING_TRANSLATION', requestedLocale: languageTag }, '3'),
      { epoch: missing.epoch, tenantId },
    ).pipe(Effect.flip);
    expect(Predicate.isTagged(changed, 'CoreSearchProjectionUnavailable')).toBe(true);
  }),
);
