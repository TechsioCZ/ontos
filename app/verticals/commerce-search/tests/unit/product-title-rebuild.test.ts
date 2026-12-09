import type { ProductDetailResponse } from '@app/catalog-selection-contracts/product-detail';
import { ProductDetailResponseSchema } from '@app/catalog-selection-contracts/product-detail';
import { CatalogProductInventoryResponseSchema } from '@app/catalog-selection-contracts/catalog-product-inventory';
import { CoreSearchGenerationCommandSchema, bindAccessGate } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import { inertAccessEnforcementPorts } from '@app/core-runtime/testing/access-gate';
import { makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { Effect, Logger, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { commerceSearchManifest } from '../../vertical.manifest.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';
import { rebuildProductTitleProjectionAction } from '../../src/actions/rebuild-product-title-projection.action.ts';
import { productTitleProjection } from '../../src/projection/product-title-identity.ts';
import { stageProductTitleManifest, productTitleTupleDigest } from '../../src/projection/product-title-manifest.ts';
import {
  productTitleProjectionRegistration,
  productTitleProjectionSource,
  validateProductTitleManifest,
} from '../../src/projection/product-title-registration.ts';
import {
  atProductTitleRebuildStage,
  readProductTitleRebuildStage,
} from '../../src/projection/product-title-rebuild-diagnostics.ts';
import type { ProductTitleCatalogSource } from '../../src/services/product-title-catalog-source.ts';
import { confirmProductInventoryEpoch, observeProductTitles } from '../../src/services/product-title-observations.ts';
import { productTitleProjectionWorkload } from '../../src/workers/product-title-catalog-workload-calls.ts';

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

const apiKeyRequest = {
  ...request,
  principal: { ...principal, authContextRef: 'better-auth-api-key:rebuild-test', authMethod: 'api_key' as const },
};

it.effect('generic allow is not the selected workload branch and cannot publish a rebuild request', () =>
  Effect.gen(function* rejectUnsealedAllow() {
    for (const input of [request, apiKeyRequest]) {
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        ownerRegistration: commerceSearchRegistration,
      });
      const rejected = yield* harness.runtime.runAction(input).pipe(Effect.flip);
      expect(Predicate.isTagged(rejected, 'RebuildProductTitleProjectionWorkloadRequired')).toBe(true);
      expect(harness.snapshot().committed).toEqual([]);
    }
  }),
);

it.effect('the real gate rejects a human, an unbound integration and an integration of another workload', () =>
  Effect.gen(function* rejectWrongWorkload() {
    for (const row of [
      { kind: 'human', workloads: [productTitleProjectionWorkload] },
      { kind: 'integration', workloads: [] },
      { kind: 'integration', workloads: ['commerce.storefront-client'] },
    ] as const) {
      const ports = {
        ...inertAccessEnforcementPorts(),
        principalKinds: { readKind: () => Effect.succeed(Option.some(row.kind)) },
        workloadBindings: { readActiveWorkloadKeys: () => Effect.succeed(new Set<string>(row.workloads)) },
      };
      const gate = makeAccessDecisionService({
        authorityFor: ports.intent.authorityFor,
        check: ports.check,
        decisionLog: ports.decisionLog,
        legalEntities: ports.candidates,
        principalKinds: ports.principalKinds,
        workloadBindings: ports.workloadBindings,
      });
      const harness = yield* makeActionTestHarness({
        accessDecision: bindAccessGate(gate, ports),
        ownerRegistration: commerceSearchRegistration,
      });
      const rejected = yield* harness.runtime.runAction(apiKeyRequest).pipe(Effect.flip);
      expect(Predicate.isTagged(rejected, 'ActionPermissionDenied')).toBe(true);
      expect(harness.snapshot().committed).toEqual([]);
    }
  }),
);

it('publishes the maintenance Action as the sole originator of exactly the two tenant Catalog reads of its workload', () => {
  const {
    accessWorkload,
    actionKey,
    legalEntityScope: actionLegalEntityScope,
  } = rebuildProductTitleProjectionAction.descriptor;
  expect(commerceSearchManifest.originatorActions).toContain(actionKey);
  expect(accessWorkload?.workloads).toEqual([productTitleProjectionWorkload]);
  expect(actionLegalEntityScope).toBe('forbidden');
  expect(
    commerceSearchManifest.registeredWorkloadCalls
      ?.filter(({ workloadKey }) => workloadKey === productTitleProjectionWorkload)
      .map(({ audience, declarationKey, legalEntityScope, workloadKey }) => ({
        audience,
        declarationKey,
        legalEntityScope,
        workloadKey,
      })),
  ).toEqual([
    {
      audience: 'catalog',
      declarationKey: 'commerce.catalog.catalog-product-inventory.read',
      legalEntityScope: 'forbidden',
      workloadKey: productTitleProjectionWorkload,
    },
    {
      audience: 'catalog',
      declarationKey: 'commerce.catalog.product-detail.read',
      legalEntityScope: 'forbidden',
      workloadKey: productTitleProjectionWorkload,
    },
  ]);
});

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

it.effect('reports only an allowlisted failure stage for the originating rebuild request', () =>
  Effect.gen(function* reportOnlyFiniteStages() {
    const requestId = generationKey;
    const failure = new Error('private owner reply');
    const messages: string[] = [];
    const instrumentation = atProductTitleRebuildStage({ originatorInvocationId: requestId }, 'inventory-delegation');
    const received = yield* Effect.gen(function* preserveOriginalFailure() {
      yield* Effect.void.pipe(instrumentation);
      yield* Effect.fail(failure).pipe(atProductTitleRebuildStage({}, 'inventory-delegation'), Effect.ignore);
      return yield* Effect.fail(failure).pipe(instrumentation, Effect.flip);
    }).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            messages.push(...(Array.isArray(message) ? message : [message]).filter(Schema.is(Schema.String)));
          }),
        ]),
      ),
    );
    expect(received).toBe(failure);
    expect(messages).toEqual([`product-title-rebuild-failure ${requestId} inventory-delegation`]);
    expect(readProductTitleRebuildStage(messages[0] ?? '', requestId)).toBe('inventory-delegation');
    expect(readProductTitleRebuildStage(messages[0] ?? '', productId)).toBeUndefined();
    expect(readProductTitleRebuildStage(`${messages[0] ?? ''} ${failure.message}`, requestId)).toBeUndefined();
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
