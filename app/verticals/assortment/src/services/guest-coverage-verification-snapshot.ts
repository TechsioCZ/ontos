import type { GuestCoverageVerifyRequest } from '@app/assortment-contracts/guest-discovery-coverage';
import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import { guestCoverageMembers, guestCoverageSeals } from '../database/schema.ts';

/** At most this many Products are verified in one request. */
const maxVerifiedProducts = 30;

export class GuestCoverageSnapshotUnavailable extends Schema.TaggedError<GuestCoverageSnapshotUnavailable>()(
  'GuestCoverageSnapshotUnavailable',
  { cause: Schema.optionalKey(Schema.Defect()) },
) {}

const readGuestCoverageVerification = defineScopedRoutine({
  name: 'read_guest_coverage_verification',
  ownerModuleKey: 'commerce.assortment',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ payload: Schema.Unknown }),
  routineKey: 'guest-coverage.read-verification',
  schema: 'assortment',
});

const ownerText = Schema.String.check(Schema.isMinLength(1));
/** An owner identifier as the routine states it; the coverage domain schemas validate it again on use. */
const ownerId = ownerText.pipe(Schema.brand('GuestCoverageVerificationOwnerId'));
const ownerInstant = Schema.DateTimeUtcFromString;
const coverageStamps = {
  buildId: ownerId,
  classificationBasis: ownerText,
  policyEpoch: ownerText,
  sliceBasisKey: ownerText,
  validFrom: ownerInstant,
  validUntil: ownerInstant,
};
const VerificationPayloadSchema = Schema.Struct({
  generation: Schema.OptionFromNullOr(ownerText),
  sealed: Schema.OptionFromNullOr(
    Schema.Struct({
      build: Schema.Struct({
        buildId: ownerId,
        channel: ownerText,
        /** The one Counterparty of a B2B set; null for a Guest set. */
        counterpartyId: Schema.OptionFromNullOr(ownerId),
        languageTag: ownerText,
        legalEntityId: ownerId,
        marketId: ownerId,
        storefrontAppId: ownerId,
        storefrontApplicationId: ownerId,
        tenantId: ownerId,
      }),
      members: Schema.Array(
        Schema.Struct({
          ...coverageStamps,
          coverageRef: ownerText,
          pageOrdinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
          productRef: ownerId,
          tenantId: ownerId,
        }),
      ).check(Schema.isMaxLength(maxVerifiedProducts)),
      seal: Schema.Struct({ ...coverageStamps, catalogBasis: ownerText, digest: ownerText, setId: ownerId }),
    }),
  ),
});

/**
 * One seller-scoped, nonlocking owner statement: the committed decision-set generation, the persisted seal and its
 * build, and the requested members (at most 30). It takes no row lock, so a live verifier neither waits for nor holds
 * back a policy writer; a later read sees the next committed generation. A missing seal is no snapshot and a missing
 * fence is unavailable, never zero.
 */
export const readGuestCoverageVerificationSnapshot = Effect.fn('GuestCoverageVerification.snapshot')(function* snapshot(
  tx: ScopedTransactionExecutor,
  seal: GuestCoverageVerifyRequest['seal'],
  productIds: readonly string[],
) {
  const { tenantId } = tx.scope;
  if (tx.scope.legalEntityId === undefined || productIds.length > maxVerifiedProducts) {
    return yield* new GuestCoverageSnapshotUnavailable({});
  }
  const rows = yield* tx
    .invoke(readGuestCoverageVerification, [{ digest: seal.digest, productRefs: productIds, setId: seal.setId }])
    .pipe(Effect.mapError((cause) => new GuestCoverageSnapshotUnavailable({ cause })));
  const [row] = rows;
  if (row === undefined || rows.length !== 1) {
    return yield* new GuestCoverageSnapshotUnavailable({});
  }
  const payload = yield* Schema.decodeUnknownEffect(VerificationPayloadSchema)(row.payload).pipe(
    Effect.mapError((cause) => new GuestCoverageSnapshotUnavailable({ cause })),
  );
  if (Option.isNone(payload.generation)) {
    return yield* new GuestCoverageSnapshotUnavailable({});
  }
  const operationTime = yield* DateTime.now;
  return {
    joined: Option.getOrUndefined(payload.sealed),
    operationTime,
    policyEpoch: payload.generation.value,
    tenantId,
  };
});

/** Limit plus one distinguishes a complete small publication from a prefix. Re-read all proofs at the same epoch. */
export const readCompanyVerificationSnapshot = Effect.fn('CounterpartyCoverage.snapshot')(function* snapshot(
  tx: ScopedTransactionExecutor,
  seal: GuestCoverageVerifyRequest['seal'],
  productIds: readonly string[],
) {
  const first = yield* readGuestCoverageVerificationSnapshot(tx, seal, productIds);
  const { joined, policyEpoch } = first;
  if (joined === undefined || policyEpoch === seal.policyEpoch || tx.scope.legalEntityId === undefined) {
    return { ...first, complete: false };
  }
  const members = guestCoverageMembers;
  const ids = yield* tx
    .select({ id: members.productRef, memberCount: guestCoverageSeals.memberCount })
    .from(members)
    .innerJoin(
      guestCoverageSeals,
      and(
        eq(guestCoverageSeals.buildId, members.buildId),
        eq(guestCoverageSeals.tenantId, members.tenantId),
        eq(guestCoverageSeals.legalEntityId, members.legalEntityId),
        eq(guestCoverageSeals.setId, seal.setId),
        eq(guestCoverageSeals.digest, seal.digest),
      ),
    )
    .where(
      and(
        eq(members.tenantId, tx.scope.tenantId),
        eq(members.legalEntityId, tx.scope.legalEntityId),
        eq(members.buildId, joined.build.buildId),
      ),
    )
    .orderBy(members.productRef)
    .limit(maxVerifiedProducts + 1)
    .pipe(Effect.mapError((cause) => new GuestCoverageSnapshotUnavailable({ cause })));
  if (ids.length === 0 || ids.length > maxVerifiedProducts || ids[0]?.memberCount !== ids.length) {
    return { ...first, complete: false };
  }
  const all = yield* readGuestCoverageVerificationSnapshot(
    tx,
    seal,
    ids.map(({ id }) => id),
  );
  const rows = all.joined?.members ?? [];
  const complete =
    all.policyEpoch === policyEpoch &&
    all.joined?.build.buildId === joined.build.buildId &&
    rows.length === ids.length &&
    ids.every(({ id }) => rows.some(({ productRef }) => productRef === id));
  return complete ? { ...all, complete } : { ...first, complete: false };
});
