import { sameCatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { guestSearchFenceVerdict } from '@app/catalog-selection-contracts/guest-search-fence';
import { DateTime, Effect, Option, Schema } from 'effect';

import { verifyDiscoveryCodeAttribution } from './commerce-search-discovery-code-evidence.mts';
import type { DiscoveryCodeSlice } from './commerce-search-discovery-code-evidence.mts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import { discoveryCatalogObservation, servingRevision } from './commerce-search-discovery-host-assertions.mts';
import { verifyDiscoveryLossWire } from './commerce-search-discovery-loss-wire.mts';

interface Publication {
  readonly expectedCatalogBasis: CatalogSearchBasis;
  readonly projectionRevision: string;
}
type LossInput = Publication &
  DiscoveryCodeSlice &
  Parameters<typeof verifyDiscoveryLossWire>[0] & {
    readonly observeFence: (sourceEpoch: string, productId: string) => Effect.Effect<Schema.Json, Error>;
    readonly revokeSkuLookup: Effect.Effect<Effect.Effect<void, Error>, Error>;
  };
const { languageTag } = discoveryExpectedFacts['guest-czech-mug'][1].intent;
const LossProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryLossProof'));
export type DiscoveryLossProof = typeof LossProof.Type;
const verified = new WeakMap<
  object,
  {
    readonly catalog: LossInput['catalog'];
    readonly initialProjectionRevision: string;
    readonly projectionRevision: string;
  }
>();
export const isDiscoveryLossProof = (
  proof: typeof Schema.Unknown.Type,
  catalog: LossInput['catalog'],
  initialProjectionRevision: string,
  projectionRevision: string,
) => {
  const receipt = Schema.is(LossProof)(proof) ? verified.get(proof) : undefined;
  return (
    receipt !== undefined &&
    receipt.catalog === catalog &&
    receipt.initialProjectionRevision === initialProjectionRevision &&
    receipt.projectionRevision === projectionRevision
  );
};

interface Observation {
  readonly basis: CatalogSearchBasis;
  readonly classificationBasis: string;
}
const failure = (reason: string) => new Error(`D24 SKU lookup: ${reason}`);
// Ask for the actual Product suffix. A null Product list would suppress even a complete, keyed catch-up proof.
const observe = Effect.fnUntraced(function* observe(input: LossInput, publication: Publication, status: 200 | 503) {
  const { catalog, observeFence, tenantId } = input;
  const { expectedCatalogBasis: sealed, projectionRevision } = publication;
  yield* verifyDiscoveryCodeAttribution({
    ...input,
    catalogBasis: sealed,
    kind: 'currentSku',
    productId: catalog.permitted,
    projectionRevision,
    variantId: catalog.permittedVariant,
  });
  const raw = yield* observeFence(sealed.sourceEpoch, catalog.permitted).pipe(
    Effect.mapError(() => failure('Catalog read failed')),
  );
  const { basis, row } = yield* discoveryCatalogObservation(tenantId, raw, languageTag);
  const verdict = Option.getOrUndefined(guestSearchFenceVerdict(row, sealed, yield* DateTime.now));
  if (
    verdict?.searchBasis !== (status === 200 ? 'CURRENT' : 'STALE') ||
    verdict.catchUp !== undefined ||
    !sameCatalogSearchBasis({ ...sealed, sourceEpoch: basis.sourceEpoch }, basis)
  ) {
    return yield* Effect.fail(failure('wrong Catalog fence'));
  }
  return { basis, classificationBasis: verdict.classificationBasis };
});

// A lookup decision must advance only the Catalog source. The paused generation must still contain the SKU.
const verifyWindow = Effect.fnUntraced(function* verifyWindow(
  input: LossInput,
  publication: Publication,
  status: 200 | 503,
  correlations: Set<string>,
  prior?: Observation,
) {
  const before = yield* observe(input, publication, status);
  if (
    prior !== undefined &&
    (prior.classificationBasis !== before.classificationBasis ||
      (status === 503
        ? BigInt(before.basis.sourceEpoch) <= BigInt(prior.basis.sourceEpoch)
        : !sameCatalogSearchBasis(before.basis, prior.basis)))
  ) {
    return yield* Effect.fail(failure('unexpected Catalog transition'));
  }
  yield* verifyDiscoveryLossWire(
    { ...input, projectionRevision: publication.projectionRevision },
    status,
    correlations,
  );
  const after = yield* observe(input, publication, status);
  if (before.classificationBasis !== after.classificationBasis || !sameCatalogSearchBasis(before.basis, after.basis)) {
    return yield* Effect.fail(failure('Catalog changed during probe'));
  }
  return after;
});

export const startDiscoveryLoss = Effect.fn('Discovery.startLoss')(function* start(input: LossInput) {
  const { catalog, expectedCatalogBasis, projectionRevision: initialProjectionRevision } = input;
  if (
    !servingRevision(initialProjectionRevision) ||
    input.languageTag !== languageTag ||
    expectedCatalogBasis.locale !== languageTag ||
    expectedCatalogBasis.tenantId !== input.tenantId
  ) {
    return yield* Effect.fail(failure('invalid initial publication'));
  }
  const correlations = new Set<string>();
  const initial = yield* verifyWindow(input, input, 200, correlations);
  const restore = yield* input.revokeSkuLookup;
  const revoked = yield* verifyWindow(input, input, 503, correlations, initial);
  yield* restore;
  // Re-granting does not rewind the epoch. Only a fresh publication can restore service.
  const restored = yield* verifyWindow(input, input, 503, correlations, revoked);
  return Effect.fn('Discovery.finishLoss')(function* finish(publication: Publication) {
    const { projectionRevision } = publication;
    const [lane, seal] = initialProjectionRevision.split(':');
    const [nextLane, nextSeal] = projectionRevision.split(':');
    if (
      !servingRevision(projectionRevision) ||
      lane !== nextLane ||
      seal === undefined ||
      nextSeal === undefined ||
      BigInt(nextSeal) <= BigInt(seal) ||
      !sameCatalogSearchBasis(restored.basis, publication.expectedCatalogBasis)
    ) {
      return yield* Effect.fail(failure('missing reconciled publication'));
    }
    yield* verifyWindow(input, publication, 200, correlations, restored);
    const proof = LossProof.make(Object.freeze({}));
    verified.set(proof, { catalog, initialProjectionRevision, projectionRevision });
    return proof;
  });
});
