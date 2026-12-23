import { isDeepStrictEqual } from 'node:util';
import { DateTime, Effect, Schema } from 'effect';
import type { Redacted } from 'effect';
import type { ProjectionStatus } from '../../../verticals/commerce-search/shared/configuration-contracts.ts';
import { discoveryStatusReader, discoveryStatusReady } from './commerce-search-discovery-diagnostics.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';
import type { DiscoveryTenantPair } from './commerce-search-discovery-tenants.mts';

interface Original {
  readonly composition: { readonly revision: string };
  readonly englishProjectionRevision: string;
  readonly projectionRevision: string;
  readonly tenants: DiscoveryTenantPair;
}
interface Recovered {
  readonly recoveredEnglishRevision: string;
  readonly recoveredRevision: string;
}
interface Input<E, R> extends Original {
  readonly baseUrl: string;
  readonly recoverFirst: Effect.Effect<Recovered, E, R>;
  readonly signFirst: Effect.Effect<Redacted.Redacted, Error>;
  readonly signSecond: Effect.Effect<Redacted.Redacted, Error>;
  readonly startUnverified: Effect.Effect<Effect.Effect<void, Error>, E, R>;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryRecoveryProof'));
export type DiscoveryRecoveryProof = typeof Proof.Type;
const receipts = new WeakMap<object, Original & Recovered>();
export const isDiscoveryRecoveryProof = (proof: typeof Schema.Unknown.Type, input: Original & Recovered) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.composition.revision === input.composition.revision &&
    saved.projectionRevision === input.projectionRevision &&
    saved.englishProjectionRevision === input.englishProjectionRevision &&
    saved.recoveredRevision === input.recoveredRevision &&
    saved.recoveredEnglishRevision === input.recoveredEnglishRevision &&
    isDeepStrictEqual(saved.tenants, input.tenants)
  );
};
const invalid = () => new Error('D26: inconsistent scope-local recovery outcome');
const lane = (revision: string) => revision.split(':')[0];
const retiredOriginal = (
  slice: ProjectionStatus['slices'][number],
  original: Pick<Original, 'projectionRevision' | 'englishProjectionRevision'>,
) => {
  const old = lane(slice.languageTag === 'cs-CZ' ? original.projectionRevision : original.englishProjectionRevision);
  return (
    slice.lanes.some((item) => item.laneId === old && item.state === 'RETIRED') &&
    slice.runs.some((run) => run.laneId === old && run.status === 'ACTIVATED')
  );
};

// A missing seller, an expired seal and a denied status read are not unverified recovery outcomes.
const unverified = (status: ProjectionStatus, original: Original) => {
  const { second } = original.tenants;
  const locales = new Set(['cs-CZ', 'en-US']);
  const ids = new Set([lane(original.projectionRevision), lane(original.englishProjectionRevision)]);
  const fresh = (id: string) => {
    if (ids.has(id)) {
      return false;
    }
    ids.add(id);
    return true;
  };
  return (
    status.reconciliationIntervalMs === 900_000 &&
    status.runnerHeartbeatAt !== undefined &&
    status.nextReconciliationAt !== undefined &&
    status.slices.length === 2 &&
    status.slices.every((slice) => {
      const [latest] = slice.runs;
      return (
        locales.delete(slice.languageTag) &&
        fresh(slice.sliceId) &&
        slice.storefrontAppId === second.storefrontAppId &&
        slice.marketId === second.marketId &&
        slice.state === 'PLANNED' &&
        slice.freshness === 'UNVERIFIED' &&
        slice.lastVerifiedAt === undefined &&
        slice.servingLaneId === undefined &&
        retiredOriginal(slice, second) &&
        latest?.status === 'ABANDONED' &&
        slice.lanes.length === 2 &&
        slice.lanes.every(
          (item) =>
            fresh(item.laneId) &&
            /^[a-f0-9]{64}$/u.test(item.profileFingerprint) &&
            item.state === (item.laneId === latest.laneId ? 'REQUESTED' : 'RETIRED'),
        ) &&
        slice.runs.length <= 10 &&
        slice.runs.every((run, index) => {
          const previous = slice.runs[index - 1];
          return (
            fresh(run.runId) &&
            slice.lanes.some((item) => item.laneId === run.laneId) &&
            run.status === (run.laneId === latest.laneId ? 'ABANDONED' : 'ACTIVATED') &&
            run.finishedAt !== undefined &&
            DateTime.toEpochMillis(run.finishedAt) >= DateTime.toEpochMillis(run.startedAt) &&
            (previous === undefined ||
              DateTime.toEpochMillis(previous.startedAt) >= DateTime.toEpochMillis(run.startedAt))
          );
        })
      );
    })
  );
};

export const runDiscoveryRecovery = Effect.fnUntraced(function* recovery<E, R>(input: Input<E, R>) {
  const { englishProjectionRevision, projectionRevision } = input;
  const tenants = structuredClone(input.tenants);
  const original = {
    composition: { revision: input.composition.revision },
    englishProjectionRevision,
    projectionRevision,
    tenants,
  };
  const { first, second } = tenants;
  const revisions = [
    projectionRevision,
    englishProjectionRevision,
    second.projectionRevision,
    second.englishProjectionRevision,
  ];
  if (
    !original.composition.revision.trim() ||
    first.tenantId === second.tenantId ||
    first.legalEntityId === second.legalEntityId ||
    first.marketId === second.marketId ||
    !revisions.every(servingRevision) ||
    new Set(revisions.map(lane)).size !== 4
  ) {
    return yield* Effect.fail(invalid());
  }
  const reader = yield* discoveryStatusReader(input).pipe(Effect.mapError(invalid));
  const readB = reader.read(input.signSecond).pipe(Effect.mapError(invalid));
  const check = yield* input.startUnverified;
  const before = yield* readB;
  if (!unverified(before, original)) {
    return yield* Effect.fail(invalid());
  }
  const { recoveredEnglishRevision, recoveredRevision } = yield* input.recoverFirst;
  yield* check;
  const recovered = yield* reader.read(input.signFirst).pipe(Effect.mapError(invalid));
  const pins = [...revisions, recoveredRevision, recoveredEnglishRevision];
  const foreign = new Set(
    before.slices.flatMap((slice) => [
      slice.sliceId,
      ...slice.lanes.map((item) => item.laneId),
      ...slice.runs.map((run) => run.runId),
    ]),
  );
  if (
    !pins.every(servingRevision) ||
    new Set(pins.map(lane)).size !== pins.length ||
    !discoveryStatusReady(recovered, {
      ...original,
      englishProjectionRevision: recoveredEnglishRevision,
      projectionRevision: recoveredRevision,
    }) ||
    !recovered.slices.every(
      (slice) =>
        retiredOriginal(slice, original) &&
        !foreign.has(slice.sliceId) &&
        slice.lanes.every((item) => !foreign.has(item.laneId)) &&
        slice.runs.every((run) => !foreign.has(run.runId)),
    )
  ) {
    return yield* Effect.fail(invalid());
  }
  if (!isDeepStrictEqual(before, yield* readB)) {
    return yield* Effect.fail(invalid());
  }
  const recoveryProof = Proof.make(Object.freeze({}));
  receipts.set(recoveryProof, { ...original, recoveredEnglishRevision, recoveredRevision });
  return { recoveredEnglishRevision, recoveredRevision, recoveryProof };
}, Effect.withTracerEnabled(false));
