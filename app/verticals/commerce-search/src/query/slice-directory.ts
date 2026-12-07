import type { GuestStorefrontDiscoveryContext } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { configurationHeads, discoverySlices, sliceLanes } from '../database/schema.ts';
import { logProductSearchFailure } from '../services/guest-admission.ts';
import { QueryUnavailable } from './outcome.ts';

type LaneRow = typeof sliceLanes.$inferSelect;
interface DirectoryEntry {
  readonly configurationGeneration: number;
  readonly lane: LaneRow | null;
  readonly sliceState: string;
}

export type ServingLane = Omit<
  LaneRow,
  'coreActiveRevision' | 'coreInvalidationRevision' | 'releaseDeadline' | 'validFrom' | 'validUntil'
> & {
  readonly coreActiveRevision: string;
  readonly coreInvalidationRevision: string;
  readonly releaseDeadline: DateTime.Utc | null;
  readonly validFrom: DateTime.Utc;
  readonly validUntil: DateTime.Utc;
};

const serving = 'SERVING';
const retired = 'RETIRED';
export type BoundLaneState = typeof serving | 'VERIFIED';
interface LaneSelection {
  readonly expectedState: BoundLaneState;
  readonly laneId: string;
}

export interface SliceDirectory {
  readonly lookup: (
    guest: GuestStorefrontDiscoveryContext,
    selection?: LaneSelection,
  ) => Effect.Effect<Option.Option<DirectoryEntry>, EffectDrizzleQueryError>;
}

export const queryUnavailable = (
  scope: OperationalScope,
  stage: Parameters<typeof logProductSearchFailure>[1],
  cause?: unknown,
) => {
  const error = new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
  return logProductSearchFailure(scope, stage).pipe(
    Effect.andThen(
      Effect.fail(cause === undefined ? error : Object.defineProperty(error, 'cause', { value: Redacted.make(cause) })),
    ),
  );
};

export const makeSliceDirectory = (tx: Pick<ScopedTransactionExecutor, 'scope' | 'select'>): SliceDirectory => ({
  lookup: (guest, selection) => {
    if (tx.scope.tenantId !== guest.tenantId || tx.scope.legalEntityId !== guest.sellingLegalEntityId) {
      return Effect.succeed(Option.none());
    }
    return (
      tx
        // Both pointers move in the same activation; read them in one statement snapshot.
        .select({
          configurationGeneration: sql<number>`coalesce(${configurationHeads.activeGeneration}, 0)`,
          lane: sliceLanes,
          sliceState: discoverySlices.state,
        })
        .from(discoverySlices)
        .leftJoin(
          sliceLanes,
          and(
            eq(sliceLanes.tenantId, discoverySlices.tenantId),
            eq(sliceLanes.sliceId, discoverySlices.sliceId),
            selection === undefined ? undefined : eq(sliceLanes.laneId, selection.laneId),
            selection?.expectedState === 'VERIFIED' ? undefined : eq(sliceLanes.laneId, discoverySlices.servingLaneId),
            ne(discoverySlices.state, retired),
          ),
        )
        .leftJoin(configurationHeads, eq(configurationHeads.tenantId, discoverySlices.tenantId))
        .where(
          and(
            eq(discoverySlices.tenantId, guest.tenantId),
            eq(discoverySlices.sellingLegalEntityId, guest.sellingLegalEntityId),
            eq(discoverySlices.storefrontAppId, guest.storefrontAppId),
            eq(discoverySlices.marketId, guest.marketId),
            eq(discoverySlices.channel, guest.channel),
            eq(discoverySlices.languageTag, guest.languageTag),
            eq(discoverySlices.subjectClass, guest.subject.kind),
          ),
        )
        .limit(1)
        .pipe(Effect.map(([entry]) => Option.fromNullishOr(entry)))
    );
  },
});

const decodeInterval = Schema.decodeUnknownOption(
  Schema.Struct({
    releaseDeadline: Schema.OptionFromNullOr(Schema.DateTimeUtcFromDate),
    validFrom: Schema.DateTimeUtcFromDate,
    validUntil: Schema.DateTimeUtcFromDate,
  }),
);

const readLane = Effect.fn('CommerceSearch.readLane')(function* readLane(
  guest: GuestStorefrontDiscoveryContext,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
  selection?: LaneSelection,
) {
  const entry = yield* directory
    .lookup(guest, selection)
    .pipe(Effect.catch((error) => queryUnavailable(scope, 'QueryProjectionUnavailable', error)));
  if (Option.isNone(entry)) {
    return yield* queryUnavailable(scope, 'SliceMissing');
  }
  const { configurationGeneration, lane, sliceState } = entry.value;
  const notServing = 'LaneNotServing';
  if (
    sliceState === retired ||
    lane === null ||
    lane.tenantId !== guest.tenantId ||
    lane.state !== (selection?.expectedState ?? serving) ||
    (selection !== undefined && lane.laneId !== selection.laneId)
  ) {
    return yield* queryUnavailable(scope, notServing);
  }
  const { coreActiveRevision, coreInvalidationRevision } = lane;
  if (
    !Schema.is(Schema.BigInt)(coreActiveRevision) ||
    coreActiveRevision < 0n ||
    !Schema.is(Schema.BigInt)(coreInvalidationRevision) ||
    coreInvalidationRevision < 0n
  ) {
    return yield* queryUnavailable(scope, notServing);
  }
  const interval = decodeInterval(lane);
  if (Option.isNone(interval)) {
    return yield* queryUnavailable(scope, notServing);
  }
  const { validFrom, validUntil } = interval.value;
  const releaseDeadline = Option.getOrNull(interval.value.releaseDeadline);
  if (
    DateTime.Order(now, validFrom) < 0 ||
    DateTime.Order(now, validUntil) >= 0 ||
    (releaseDeadline !== null && DateTime.Order(now, releaseDeadline) >= 0)
  ) {
    return yield* queryUnavailable(scope, 'LaneExpired');
  }
  return {
    configurationGeneration,
    lane: {
      ...lane,
      coreActiveRevision: coreActiveRevision.toString(),
      coreInvalidationRevision: coreInvalidationRevision.toString(),
      releaseDeadline,
      validFrom,
      validUntil,
    } satisfies ServingLane,
  };
});

export const readServingLane = (
  guest: GuestStorefrontDiscoveryContext,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
) => readLane(guest, directory, scope, now);

export const readBoundLane = (
  guest: GuestStorefrontDiscoveryContext,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
  laneId: string,
  expectedState: BoundLaneState,
) => readLane(guest, directory, scope, now, { expectedState, laneId });
