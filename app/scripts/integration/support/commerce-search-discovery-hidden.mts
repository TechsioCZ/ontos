import { isDeepStrictEqual } from 'node:util';

import { sameCatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { guestSearchFenceVerdict } from '@app/catalog-selection-contracts/guest-search-fence';
import { DateTime, Effect, Option, Schema } from 'effect';

import { verifyDiscoveryCodeAttribution } from './commerce-search-discovery-code-evidence.mts';
import { observeDiscoveryHiddenDefaults } from './commerce-search-discovery-configuration.mts';
import type {
  DiscoveryConfigurationAccess,
  DiscoveryConfigurationProof,
} from './commerce-search-discovery-configuration.mts';
import { discoveryRankingRestoredConfiguration } from './commerce-search-discovery-ranking.mts';
import type { DiscoveryRankingProof } from './commerce-search-discovery-ranking.mts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import { isDiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import {
  isDiscoveryHiddenMutationProof,
  runDiscoveryHiddenMutation,
  verifyDiscoveryHiddenMutation,
} from './commerce-search-discovery-hidden-mutation.mts';
import type { DiscoveryHiddenMutationProof } from './commerce-search-discovery-hidden-mutation.mts';
import { verifyDiscoveryHiddenPair } from './commerce-search-discovery-hidden-pair.mts';
import { discoveryCatalogObservation } from './commerce-search-discovery-host-assertions.mts';
import type { startDiscoveryInventory } from './commerce-search-discovery-inventory.mts';
import type { DiscoveryTenantPair } from './commerce-search-discovery-tenants.mts';

type Pair = Omit<Parameters<typeof verifyDiscoveryHiddenPair>[0], 'mutateHidden'>;
type Mutation = Parameters<typeof runDiscoveryHiddenMutation>[0];
type Basis = Pick<Pair, 'axis' | 'catalog' | 'limitProductIds' | 'projectionRevision'> &
  Pick<Mutation, 'groupsProof'> & {
    readonly composition: { readonly revision: string };
    readonly tenants: DiscoveryTenantPair;
  };
type Input = Basis &
  DiscoveryConfigurationAccess & {
    readonly ranking: Parameters<typeof discoveryRankingRestoredConfiguration>[1];
    readonly rankingProof: DiscoveryRankingProof;
  } & Pair &
  Mutation &
  Pick<Parameters<typeof startDiscoveryInventory>[0], 'expectedCatalogBasis' | 'observeFence'>;
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryHiddenProof'));
export type DiscoveryHiddenProof = typeof Proof.Type;
const receipts = new WeakMap<
  object,
  Basis & {
    readonly hiddenRevision: string;
    readonly mutation: DiscoveryHiddenMutationProof;
    readonly prior: DiscoveryConfigurationProof;
    readonly restoredRevision: string;
    readonly snapshot: Basis['catalog'];
  }
>();
export const isDiscoveryHiddenProof = (proof: typeof Schema.Unknown.Type, input: Basis) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.catalog === input.catalog &&
    saved.groupsProof === input.groupsProof &&
    saved.projectionRevision === input.projectionRevision &&
    saved.composition.revision === input.composition.revision &&
    isDeepStrictEqual(saved.snapshot, input.catalog) &&
    isDeepStrictEqual(saved.axis, input.axis) &&
    isDeepStrictEqual(saved.limitProductIds, input.limitProductIds) &&
    isDeepStrictEqual(saved.tenants, input.tenants) &&
    isDiscoveryGroupsProof(input.groupsProof, input.catalog, input.projectionRevision) &&
    isDiscoveryHiddenMutationProof(saved.mutation, input.groupsProof)
  );
};

export const discoveryHiddenRevision = (proof: DiscoveryHiddenProof, input: Basis) =>
  isDiscoveryHiddenProof(proof, input) ? (receipts.get(proof)?.hiddenRevision ?? null) : null;
export const discoveryAfterHiddenRevision = (proof: DiscoveryHiddenProof, prior: DiscoveryConfigurationProof) => {
  const saved = receipts.get(proof);
  return saved?.prior === prior ? saved.restoredRevision : null;
};

const failure = () => new Error('D26 hidden pair: unverified draft-only Catalog advance');
const { languageTag } = discoveryExpectedFacts['guest-czech-mug'][1].intent;
const observe = Effect.fnUntraced(function* observe(input: Input, classification?: string) {
  const { catalog, expectedCatalogBasis: sealed, tenantId } = input;
  const raw = yield* input.observeFence(sealed.sourceEpoch, catalog.permitted);
  const { basis, row } = yield* discoveryCatalogObservation(tenantId, raw, languageTag);
  const verdict = Option.getOrUndefined(guestSearchFenceVerdict(row, sealed, yield* DateTime.now));
  const impacts = Option.getOrUndefined(row.impacts);
  if (
    verdict?.searchBasis !== 'CURRENT' ||
    verdict.catchUp !== undefined ||
    (classification === undefined
      ? !sameCatalogSearchBasis(sealed, basis) || impacts?.draftInsertCount !== undefined
      : verdict.classificationBasis !== classification ||
        impacts?.draftInsertCount !== 1 ||
        BigInt(basis.sourceEpoch) !== BigInt(sealed.sourceEpoch) + 3n ||
        BigInt(basis.inventoryEpoch) !== BigInt(sealed.inventoryEpoch) + 1n ||
        !sameCatalogSearchBasis(
          { ...sealed, inventoryEpoch: basis.inventoryEpoch, sourceEpoch: basis.sourceEpoch },
          basis,
        ))
  ) {
    return yield* Effect.fail(failure());
  }
  return { basis, classification: verdict.classificationBasis, impacts };
});

const observeHidden = Effect.fnUntraced(function* observeHidden(input: Input) {
  const { catalog, composition, groupsProof, projectionRevision, tenants } = input;
  const { first } = tenants;
  if (
    input.tenantId !== first.tenantId ||
    input.legalEntityId !== first.legalEntityId ||
    input.marketId !== first.marketId ||
    input.storefrontAppId !== first.storefrontAppId ||
    input.compositionRevision !== composition.revision ||
    input.languageTag !== languageTag ||
    !isDiscoveryGroupsProof(groupsProof, catalog, projectionRevision)
  ) {
    return yield* Effect.fail(failure());
  }
  const verifySeal = verifyDiscoveryCodeAttribution({
    ...input,
    catalogBasis: input.expectedCatalogBasis,
    kind: 'currentSku',
    productId: catalog.permitted,
    variantId: catalog.permittedVariant,
  });
  yield* verifySeal;
  const before = yield* observe(input);
  const window: { mutation: DiscoveryHiddenMutationProof; owner: Effect.Success<ReturnType<typeof observe>> }[] = [];
  const mutateHidden = Effect.gen(function* mutateHidden() {
    const mutation = yield* runDiscoveryHiddenMutation(input);
    if (!isDiscoveryHiddenMutationProof(mutation, groupsProof) || mutation.projectionRevision !== projectionRevision) {
      return yield* Effect.fail(failure());
    }

    window.push({ mutation, owner: yield* observe(input, before.classification) });
    return mutation;
  }).pipe(Effect.mapError(failure));
  yield* verifyDiscoveryHiddenPair({ ...input, mutateHidden });
  const after = yield* observe(input, before.classification);
  yield* verifySeal;
  const [during] = window;
  if (during === undefined || window.length !== 1 || !isDeepStrictEqual(during.owner, after)) {
    return yield* Effect.fail(failure());
  }
  yield* verifyDiscoveryHiddenMutation(input, during.mutation);
  return during.mutation;
});

export const runDiscoveryHidden = Effect.fn('Discovery.hidden')(function* hidden(input: Input) {
  const { axis, catalog, composition, groupsProof, limitProductIds, projectionRevision, tenants } = input;
  const prior = discoveryRankingRestoredConfiguration(input.rankingProof, input.ranking);
  if (!prior) {
    return yield* Effect.fail(failure());
  }
  const {
    hiddenRevision,
    observation: mutation,
    restoredRevision,
  } = yield* observeDiscoveryHiddenDefaults(input, prior, observeHidden(input));
  const proof = Proof.make(Object.freeze({}));
  receipts.set(proof, {
    axis: { ...axis },
    catalog,
    composition: { revision: composition.revision },
    groupsProof,
    hiddenRevision,
    limitProductIds: [...limitProductIds],
    mutation,
    prior,
    projectionRevision,
    restoredRevision,
    snapshot: { ...catalog },
    tenants: structuredClone(tenants),
  });
  return proof;
});
