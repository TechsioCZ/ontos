import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Option } from 'effect';
import { searchProjectionInvalidations, searchProjectionRebuilds } from '../../db/schema.ts';
import type { CoreTransaction } from '../../db/types.ts';
import type { OutboxWorkerHandlerContext } from '../../outbox/definition.ts';
import type { CoreSearchCatchUpPersistence } from '../persistence.ts';
import { findCoreSearchProjectionRegistration, validateCoreSearchProjectionDocument } from '../projection.ts';
import { coreSearchStableDigest, isCoreSearchPostgresText } from '../structured/contracts.ts';
import type { CoreSearchCoveredChange } from './contracts.ts';

const validatePersistedVersion = Effect.fn('CoreSearchCatchUp.validatePersistedVersion')(
  function* validatePersistedVersion(
    { invalid }: CoreSearchCatchUpPersistence,
    mutation: CoreSearchCoveredChange['mutation'],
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
  readonly document: Extract<CoreSearchCoveredChange['mutation'], { readonly kind: 'upsert' }>['document'];
  readonly row: Option.Option.Value<CurrentRow>;
}

/** An upsert at the version of its current, live row: it writes nothing, so it needs no lexicon. */
const unchangedUpsert = (
  mutation: CoreSearchCoveredChange['mutation'],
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
    const { changeKey, expectedActiveRevision, expectedInvalidationRevision, mutation } = input;
    const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
    const { projection } = mutation;
    const { moduleId, resourceType, tenantId } = ref;
    const unit = { moduleId, projection, resourceType, tenantId };
    const { invalid, unavailable } = persistence;
    yield* persistence.installTenantScope(transaction, tenantId);
    yield* persistence.lockProjectionUnit(transaction, tenantId, moduleId, resourceType, projection);
    const read = persistence.currentRebuild(transaction, unit);
    const existing = yield* read;
    // Avoid even attempting an insert on replay. A missing unit is initialized under the same lock.
    const rebuild = Option.isSome(existing)
      ? existing
      : yield* persistence.ensureProjectionUnit(transaction, unit).pipe(Effect.andThen(read));
    if (Option.isNone(rebuild)) {
      return yield* unavailable();
    }
    const active = rebuild.value;
    const fingerprint = coreSearchStableDigest(input);
    const [prior] = yield* transaction
      .select({ fingerprint: searchProjectionInvalidations.coveredFingerprint })
      .from(searchProjectionInvalidations)
      .where(and(persistence.invalidationPredicate(unit), eq(searchProjectionInvalidations.changeKey, changeKey)))
      .pipe(Effect.mapError(unavailable));
    if (prior !== undefined) {
      return prior.fingerprint === fingerprint
        ? yield* persistence.generationState(active)
        : yield* invalid('Core Search covered change key was reused with a different payload');
    }
    const version = mutation.kind === 'upsert' ? mutation.document.projectionVersion : mutation.projectionVersion;
    if (
      active.activeRevision.toString() !== expectedActiveRevision ||
      active.invalidationRevision.toString() !== expectedInvalidationRevision ||
      active.coveredInvalidationRevision.toString() !== expectedInvalidationRevision ||
      (input.expectedProjectionVersion !== undefined && input.expectedProjectionVersion !== version)
    ) {
      return yield* invalid('Core Search covered change differs from its active, invalidation, or observation fence');
    }
    const validateMutation = Effect.gen(function* validateCoveredMutation() {
      if (mutation.kind === 'upsert') {
        return yield* Effect.asVoid(Effect.fromResult(validateCoreSearchProjectionDocument(mutation.document, ref)));
      }
      if (!isCoreSearchPostgresText(ref.resourceId)) {
        return yield* invalid('Core Search delete resource ID holds text PostgreSQL cannot store');
      }
      return yield* Effect.void;
    });
    yield* validateMutation;
    const technicalVersion = BigInt(version);
    if (technicalVersion <= active.rebuildVersion) {
      return yield* invalid('Core Search registered change has a stale technical projection version');
    }
    const location = persistence.projectionLocation(projection, active.activeGenerationKey);
    const [pinned, current] = yield* Effect.all(
      [
        persistence.structuredChangeOf(transaction, mutation, rebuild, location.generationKey),
        persistence.currentRow(transaction, ref, location),
      ],
      { concurrency: 1 },
    );
    yield* validatePersistedVersion(persistence, mutation, technicalVersion, current);
    const updatedAt = DateTime.toDateUtc(yield* DateTime.now);
    const unchanged = unchangedUpsert(mutation, technicalVersion, current);
    const advanced = Option.isSome(unchanged)
      ? yield* verifyUnchangedUpsert(persistence, unchanged.value, Option.isSome(pinned))
      : yield* persistence.persistMutation(transaction, mutation, updatedAt, location, pinned);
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
      {
        ...unit,
        coverage: input.coverage,
        documentCount,
        expectedActiveRevision: activeRevision.toString(),
        expectedDigest: active.fingerprint,
        expectedInvalidationRevision: invalidationRevision.toString(),
        generationKey: active.activeGenerationKey,
        kind: 'checkpoint',
        rebuildVersion: active.rebuildVersion.toString(),
      },
      context,
    );
    const next = {
      activeRevision,
      coverageVerified: true,
      coveredInvalidationRevision: invalidationRevision,
      invalidationRevision,
      latestProjectionVersion:
        advanced && technicalVersion > active.latestProjectionVersion
          ? technicalVersion
          : active.latestProjectionVersion,
      updatedAt,
    };
    yield* transaction
      .update(searchProjectionRebuilds)
      .set(next)
      .where(persistence.unitPredicate(unit))
      .pipe(Effect.mapError(unavailable));
    return yield* persistence.generationState({ ...active, ...next });
  });
