import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Option } from 'effect';
import { searchProjectionInvalidations, searchProjectionRebuilds } from '../../db/schema.ts';
import type { CoreTransaction } from '../../db/types.ts';
import type { OutboxWorkerHandlerContext } from '../../outbox/definition.ts';
import { activeFacetUpdate, freezePersistenceCoverageEvidence, projectionUnitOf } from '../persistence.ts';
import type { CoreSearchCatchUpPersistence } from '../persistence.ts';
import { findCoreSearchProjectionRegistration } from '../projection.ts';
import type { CoreSearchProjectionDocument } from '../projection.ts';
import type { searchIndexEntries } from '../../db/schema.ts';
import { coreSearchStableDigest } from '../structured/contracts.ts';
import type { CoreSearchCoveredChange } from './contracts.ts';

const validatePersistedVersion = Effect.fn('CoreSearchCatchUp.validatePersistedVersion')(
  function* validatePersistedVersion(
    { invalid }: CoreSearchCatchUpPersistence,
    mutation: CoreSearchCoveredChange['mutations'][number],
    technicalVersion: bigint,
    current: Effect.Success<ReturnType<CoreSearchCatchUpPersistence['currentRow']>>,
  ) {
    if (Option.isSome(current) && current.value.projectionVersion > technicalVersion) {
      return yield* invalid('Core Search registered change is older than its persisted technical version');
    }
    if (
      mutation.kind === 'upsert' &&
      Option.isSome(current) &&
      current.value.deleted &&
      current.value.projectionVersion === technicalVersion
    ) {
      return yield* invalid('Core Search upsert conflicts with a tombstone at the persisted technical version');
    }
    return yield* Effect.void;
  },
);

type CurrentRow = Effect.Success<ReturnType<CoreSearchCatchUpPersistence['currentRow']>>;
interface UnchangedUpsert {
  readonly document: Extract<CoreSearchCoveredChange['mutations'][number], { readonly kind: 'upsert' }>['document'];
  readonly row: Option.Option.Value<CurrentRow>;
}

/** An upsert at the version of its current, live row: it writes nothing, so it needs no lexicon. */
const unchangedUpsert = (
  mutation: CoreSearchCoveredChange['mutations'][number],
  technicalVersion: bigint,
  current: CurrentRow,
): Option.Option<UnchangedUpsert> =>
  mutation.kind === 'upsert' &&
  Option.isSome(current) &&
  !current.value.deleted &&
  current.value.projectionVersion === technicalVersion
    ? Option.some({ document: mutation.document, row: current.value })
    : Option.none();

/** Equal content is a no-op that does not advance; other content reuses the version. */
const verifyUnchangedUpsert = Effect.fn('CoreSearchCatchUp.verifyUnchangedUpsert')(function* verifyUnchangedUpsert(
  { invalid, rowMatchesDocument, structuredContentFingerprint }: CoreSearchCatchUpPersistence,
  { document, row }: UnchangedUpsert,
  structured: boolean,
) {
  const fingerprint = structured ? structuredContentFingerprint(document) : undefined;
  if (!(yield* Effect.fromResult(rowMatchesDocument(row, document, fingerprint)))) {
    return yield* invalid('Core Search mutation reuses a version for different content');
  }
  return false;
});

export const applyCoveredChangeTransaction = (persistence: CoreSearchCatchUpPersistence) =>
  Effect.fn('CoreSearchCatchUp.applyCoveredChangeTransaction')(function* applyCoveredChange(
    transaction: CoreTransaction,
    input: CoreSearchCoveredChange,
    context: OutboxWorkerHandlerContext,
  ) {
    const { changeKey, expectedActiveRevision, expectedInvalidationRevision, mutations } = input;
    const [mutation] = mutations;
    const primary = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
    const unit = projectionUnitOf({ ...primary, projection: mutation.projection });
    const { moduleId, projection, resourceType, tenantId } = unit;
    const fingerprint = coreSearchStableDigest(input);
    const { invalid, unavailable } = persistence;
    yield* persistence.installTenantScope(transaction, tenantId);
    yield* persistence.lockProjectionUnit(transaction, tenantId, moduleId, resourceType, projection);
    const [receipt] = yield* transaction
      .select({ fingerprint: searchProjectionInvalidations.coveredFingerprint })
      .from(searchProjectionInvalidations)
      .where(and(persistence.invalidationPredicate(unit), eq(searchProjectionInvalidations.changeKey, changeKey)))
      .pipe(Effect.mapError(unavailable));
    if (receipt !== undefined && receipt.fingerprint !== fingerprint) {
      return yield* invalid('Core Search covered change key was reused with a different payload');
    }
    const read = persistence.currentRebuild(transaction, unit);
    const existing = yield* read;
    const rebuild =
      Option.isSome(existing) || receipt !== undefined
        ? existing
        : yield* persistence.ensureProjectionUnit(transaction, unit).pipe(Effect.andThen(read));
    if (Option.isNone(rebuild)) {
      return yield* unavailable();
    }
    const active = rebuild.value;
    if (receipt !== undefined) {
      return yield* persistence.generationState(active);
    }
    if (
      active.activeRevision.toString() !== expectedActiveRevision ||
      active.invalidationRevision.toString() !== expectedInvalidationRevision ||
      active.coveredInvalidationRevision.toString() !== expectedInvalidationRevision
    ) {
      return yield* invalid('Core Search covered change differs from its active, invalidation, or observation fence');
    }
    const updatedAt = DateTime.toDateUtc(yield* DateTime.now);
    const location = persistence.projectionLocation(projection, active.activeGenerationKey);
    const removed: (typeof searchIndexEntries.$inferSelect)[] = [];
    const added: CoreSearchProjectionDocument[] = [];
    const progress = yield* Effect.reduce(
      mutations,
      () => ({ advanced: false, latestProjectionVersion: active.latestProjectionVersion }),
      Effect.fn('CoreSearchCatchUp.applyCoveredMember')(function* applyCoveredMember(
        prior: { readonly advanced: boolean; readonly latestProjectionVersion: bigint },
        member: CoreSearchCoveredChange['mutations'][number],
      ) {
        const { resourceId } = member.kind === 'upsert' ? member.document.ref : member.ref;
        const ref = { moduleId, resourceId, resourceType, tenantId };
        const scoped =
          member.kind === 'upsert'
            ? { ...member, document: { ...member.document, ref }, projection }
            : { ...member, projection, ref };
        const technicalVersion = BigInt(
          member.kind === 'upsert' ? member.document.projectionVersion : member.projectionVersion,
        );
        if (technicalVersion <= active.rebuildVersion) {
          return yield* invalid('Core Search registered change has a stale technical projection version');
        }
        const [pinned, current] = yield* Effect.all(
          [
            persistence.structuredChangeOf(transaction, scoped, rebuild, location.generationKey),
            persistence.currentRow(transaction, ref, location),
          ],
          { concurrency: 1 },
        );
        yield* validatePersistedVersion(persistence, member, technicalVersion, current);
        const unchanged = unchangedUpsert(member, technicalVersion, current);
        const advanced = Option.isSome(unchanged)
          ? yield* verifyUnchangedUpsert(persistence, unchanged.value, Option.isSome(pinned))
          : yield* persistence.persistMutation(transaction, scoped, updatedAt, location, pinned);
        if (advanced) {
          removed.push(...Option.toArray(current));
          if (scoped.kind === 'upsert') {
            added.push(scoped.document);
          }
        }
        return {
          advanced: prior.advanced || advanced,
          latestProjectionVersion:
            advanced && technicalVersion > prior.latestProjectionVersion
              ? technicalVersion
              : prior.latestProjectionVersion,
        };
      }),
    );
    const { advanced, latestProjectionVersion } = progress;
    const invalidationRevision = active.invalidationRevision + 1n;
    const activeRevision = active.activeRevision + (advanced ? 1n : 0n);
    yield* transaction
      .insert(searchProjectionInvalidations)
      .values({
        changeKey,
        coveredAdvanced: advanced,
        coveredFingerprint: fingerprint,
        projectionKey: projection.projectionKey,
        revision: invalidationRevision,
        sliceKey: projection.sliceKey,
        sourceModuleKey: moduleId,
        sourceResourceType: resourceType,
        tenantId,
        writerModuleKey: projection.writerModuleKey,
      })
      .pipe(Effect.mapError(unavailable));
    const registration = findCoreSearchProjectionRegistration(persistence.registrations, projection, unit);
    if (registration === undefined) {
      return yield* invalid('Core Search covered change writer is not registered');
    }
    const documentCount = yield* persistence.checkpointDocumentCount(transaction, unit, active);
    yield* registration.validateCoverage(
      freezePersistenceCoverageEvidence({
        ...unit,
        coverage: structuredClone(input.coverage),
        documentCount,
        expectedActiveRevision: activeRevision.toString(),
        expectedDigest: active.fingerprint,
        expectedInvalidationRevision: invalidationRevision.toString(),
        generationKey: active.activeGenerationKey,
        kind: 'checkpoint',
        rebuildVersion: active.rebuildVersion.toString(),
      }),
      context,
    );
    const next = {
      ...(yield* activeFacetUpdate(active, removed, added)),
      activeRevision,
      coverageVerified: true,
      coveredInvalidationRevision: invalidationRevision,
      invalidationRevision,
      latestProjectionVersion,
      updatedAt,
    };
    yield* transaction
      .update(searchProjectionRebuilds)
      .set(next)
      .where(persistence.unitPredicate(unit))
      .pipe(Effect.mapError(unavailable));
    return yield* persistence.generationState({ ...active, ...next });
  });
