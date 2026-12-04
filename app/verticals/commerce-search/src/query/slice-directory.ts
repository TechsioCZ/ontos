import type { GuestStorefrontDiscoveryContext } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { DateTime, Effect, Option, Redacted } from 'effect';
import { configurationHeads, discoverySlices, sliceLanes } from '../database/schema.ts';
import { logProductSearchFailure } from '../services/guest-admission.ts';
import { QueryUnavailable } from './outcome.ts';

type LaneRow = typeof sliceLanes.$inferSelect;
interface DirectoryEntry {
  readonly configurationGeneration: number;
  readonly lane: LaneRow | null;
  readonly sliceState: string;
}

export type ServingLane = Omit<LaneRow, 'validFrom' | 'validUntil'> & {
  readonly validFrom: DateTime.Utc;
  readonly validUntil: DateTime.Utc;
};

export interface SliceDirectory {
  readonly lookup: (
    guest: GuestStorefrontDiscoveryContext,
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
  lookup: (guest) => {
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
            eq(sliceLanes.laneId, discoverySlices.servingLaneId),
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

export const readServingLane = Effect.fn('CommerceSearch.readServingLane')(function* readServingLane(
  guest: GuestStorefrontDiscoveryContext,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
) {
  const entry = yield* directory
    .lookup(guest)
    .pipe(Effect.catch((error) => queryUnavailable(scope, 'QueryProjectionUnavailable', error)));
  if (Option.isNone(entry)) {
    return yield* queryUnavailable(scope, 'SliceMissing');
  }
  const { configurationGeneration, lane, sliceState } = entry.value;
  if (sliceState === 'RETIRED' || lane?.state !== 'SERVING' || lane.validFrom === null || lane.validUntil === null) {
    return yield* queryUnavailable(scope, 'LaneNotServing');
  }
  const validFrom = DateTime.makeUnsafe(lane.validFrom);
  const validUntil = DateTime.makeUnsafe(lane.validUntil);
  if (DateTime.Order(now, validFrom) < 0 || DateTime.Order(now, validUntil) >= 0) {
    return yield* queryUnavailable(scope, 'LaneExpired');
  }
  return { configurationGeneration, lane: { ...lane, validFrom, validUntil } satisfies ServingLane };
});
