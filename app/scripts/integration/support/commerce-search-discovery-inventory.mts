import { isDeepStrictEqual } from 'node:util';

import {
  CatalogSearchBasisSchema,
  CatalogSearchProductIdSchema,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { guestSearchFenceVerdict } from '@app/catalog-selection-contracts/guest-search-fence';
import type { Redacted } from 'effect';
import { DateTime, Effect, Option, Schema } from 'effect';

import type { DiscoveryCodeSlice } from './commerce-search-discovery-code-evidence.mts';
import {
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryRankingCorpus,
} from './commerce-search-discovery-expected.mts';
import { discoveryCatalogObservation, servingRevision } from './commerce-search-discovery-host-assertions.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';
import { verifyDiscoveryInventorySeal } from './commerce-search-discovery-inventory-seal.mts';
import { verifyDiscoveryInventoryWire } from './commerce-search-discovery-loss-wire.mts';

interface Publication {
  readonly expectedCatalogBasis: CatalogSearchBasis;
  readonly projectionRevision: string;
}
interface Input extends DiscoveryCodeSlice, Publication {
  readonly bearer: Redacted.Redacted;
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly createInventoryProduct: Effect.Effect<{ productId: string; variantId: string }, Error>;
  readonly d24BaseUrl: string;
  readonly knownVariantId: string;
  readonly limitProductIds: readonly string[];
  readonly observeFence: (sourceEpoch: string, productId: string) => Effect.Effect<Schema.Json, Error>;
  readonly rankingProductIds: readonly string[];
  readonly revokeKnownLookup: Effect.Effect<void, Error>;
}
interface Receipt extends Pick<Input, 'catalog' | 'knownVariantId' | 'rankingProductIds'> {
  readonly initialProjectionRevision: string;
  readonly inventoryProductId: string;
  readonly inventoryStartRevision: string;
  readonly inventoryVariantId: string;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryInventoryProof'));
export type DiscoveryInventoryProof = typeof Proof.Type;
const receipts = new WeakMap<object, Receipt>();
export const isDiscoveryInventoryProof = (proof: typeof Schema.Unknown.Type, input: Receipt): boolean => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.catalog === input.catalog &&
    saved.inventoryStartRevision === input.inventoryStartRevision &&
    saved.initialProjectionRevision === input.initialProjectionRevision &&
    saved.inventoryProductId === input.inventoryProductId &&
    saved.inventoryVariantId === input.inventoryVariantId &&
    saved.knownVariantId === input.knownVariantId &&
    isDeepStrictEqual(saved.rankingProductIds, input.rankingProductIds)
  );
};

const { languageTag } = discoveryExpectedFacts['guest-czech-mug'][1].intent;
const validId = Schema.is(CatalogSearchProductIdSchema);
const distinct = (ids: readonly string[]) => ids.every(validId) && new Set(ids).size === ids.length;
const failure = (reason: string) => new Error(`D24 inventory: ${reason}`);
type Probe = Parameters<typeof verifyDiscoveryInventorySeal>[0];
interface Observation {
  readonly basis: CatalogSearchBasis;
  readonly classificationBasis: string;
}
const observe = Effect.fnUntraced(function* observe(input: Input, probe: Probe) {
  const { catalogBasis: sealed, knownProductId, phase } = probe;
  yield* verifyDiscoveryInventorySeal(probe);
  const raw = yield* input
    .observeFence(sealed.sourceEpoch, knownProductId)
    .pipe(Effect.mapError(() => failure('Catalog read failed')));
  const { basis, row } = yield* discoveryCatalogObservation(input.tenantId, raw, languageTag);
  const verdict = Option.getOrUndefined(guestSearchFenceVerdict(row, sealed, yield* DateTime.now));
  const paused = phase === 'paused';
  if (
    verdict?.searchBasis !== (paused ? 'STALE' : 'CURRENT') ||
    verdict.catchUp !== undefined ||
    (paused
      ? BigInt(basis.sourceEpoch) <= BigInt(sealed.sourceEpoch) ||
        BigInt(basis.inventoryEpoch) <= BigInt(sealed.inventoryEpoch) ||
        !sameCatalogSearchBasis(
          { ...sealed, inventoryEpoch: basis.inventoryEpoch, sourceEpoch: basis.sourceEpoch },
          basis,
        )
      : !sameCatalogSearchBasis(sealed, basis))
  ) {
    return yield* Effect.fail(failure('wrong Catalog fence'));
  }
  return { basis, classificationBasis: verdict.classificationBasis };
});
const sameOwner = (a: Observation, b: Observation) =>
  a.classificationBasis === b.classificationBasis && sameCatalogSearchBasis(a.basis, b.basis);
const verifyWindow = Effect.fnUntraced(function* verifyWindow(
  input: Input,
  probe: Probe,
  correlations: Set<string>,
  paused?: Observation,
) {
  const before = yield* observe(input, probe);
  if (paused !== undefined && !sameOwner(paused, before)) {
    return yield* Effect.fail(failure('owner changed during reconciliation'));
  }
  const { bearer, catalog, d24BaseUrl } = input;
  yield* verifyDiscoveryInventoryWire({ ...probe, bearer, catalog, d24BaseUrl }, correlations);
  const after = yield* observe(input, probe);
  if (!sameOwner(before, after)) {
    return yield* Effect.fail(failure('Catalog changed during probe'));
  }
  return after;
});

export const startDiscoveryInventory = Effect.fn('Discovery.startInventory')(function* start(input: Input) {
  const {
    catalog,
    expectedCatalogBasis,
    knownVariantId,
    limitProductIds,
    projectionRevision: inventoryStartRevision,
  } = input;
  const rankingProductIds = [...input.rankingProductIds];
  const [knownProductId] = rankingProductIds;
  const ids = [
    ...rankingProductIds,
    ...limitProductIds,
    knownVariantId,
    catalog.permitted,
    catalog.hidden,
    catalog.permittedVariant,
    catalog.hiddenVariant,
  ];
  if (
    knownProductId === undefined ||
    rankingProductIds.length !== discoveryRankingCorpus.products.length ||
    limitProductIds.length !== discoveryLimitCorpus.products.length ||
    !distinct(ids) ||
    !servingRevision(inventoryStartRevision) ||
    !Schema.is(CatalogSearchBasisSchema)(expectedCatalogBasis) ||
    input.languageTag !== languageTag ||
    expectedCatalogBasis.locale !== languageTag ||
    expectedCatalogBasis.tenantId !== input.tenantId
  ) {
    return yield* Effect.fail(failure('invalid initial publication or identities'));
  }
  const correlations = new Set<string>();
  const initial = { ...input, catalogBasis: expectedCatalogBasis, knownProductId };
  yield* verifyWindow(input, { ...initial, phase: 'before' }, correlations);
  yield* input.revokeKnownLookup;
  const { productId: inventoryProductId, variantId: inventoryVariantId } = yield* input.createInventoryProduct;
  if (!distinct([...ids, inventoryProductId, inventoryVariantId])) {
    return yield* Effect.fail(failure('invalid inventory identities'));
  }
  const inventory = { ...initial, inventoryProductId, inventoryVariantId };
  const paused = yield* verifyWindow(input, { ...inventory, phase: 'paused' }, correlations);
  return Effect.fn('Discovery.finishInventory')(function* finish(publication: Publication) {
    const { expectedCatalogBasis: catalogBasis, projectionRevision: initialProjectionRevision } = publication;
    const [lane, seal] = inventoryStartRevision.split(':');
    const [nextLane, nextSeal] = initialProjectionRevision.split(':');
    if (
      !servingRevision(initialProjectionRevision) ||
      lane !== nextLane ||
      seal === undefined ||
      nextSeal === undefined ||
      BigInt(nextSeal) <= BigInt(seal) ||
      !sameCatalogSearchBasis(paused.basis, catalogBasis)
    ) {
      return yield* Effect.fail(failure('missing reconciled publication'));
    }
    yield* verifyWindow(
      input,
      { ...inventory, catalogBasis, phase: 'recovered', projectionRevision: initialProjectionRevision },
      correlations,
      paused,
    );
    const inventoryProof = Proof.make(Object.freeze({}));
    receipts.set(inventoryProof, {
      catalog,
      initialProjectionRevision,
      inventoryProductId,
      inventoryStartRevision,
      inventoryVariantId,
      knownVariantId,
      rankingProductIds,
    });
    return { inventoryProductId, inventoryProof, inventoryVariantId };
  });
});
