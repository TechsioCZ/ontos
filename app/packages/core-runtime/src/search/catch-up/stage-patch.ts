import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Option } from 'effect';
import { searchIndexEntries, searchProjectionInvalidations } from '../../db/schema.ts';
import type { CoreTransaction } from '../../db/types.ts';
import { coreSearchStructuredUnitColumns, projectionUnitOf, stagedFacetUpdate } from '../persistence.ts';
import type { CoreSearchCatchUpPersistence } from '../persistence.ts';
import { coreSearchGenerationDigest, validateCoreSearchStructuredDocument } from '../projection.ts';
import type { CoreSearchResourceRef } from '../projection.ts';
import { coreSearchStableDigest } from '../structured/contracts.ts';
import { removeStructuredEntry, validateStructuredPageBudget } from '../structured/persistence-write.ts';
import { CORE_SEARCH_MAX_COVERED_CHANGE_KEYS } from './contracts.ts';
import type { CoreSearchStagingPatch } from './contracts.ts';
import { catchUpPatchReceiptStatement, catchUpStagingProgressStatement } from './sql.ts';

const OBJECTS = 'objects';

export const patchStagedGenerationTransaction = (persistence: CoreSearchCatchUpPersistence) =>
  Effect.fn('CoreSearchCatchUp.patchStagedGenerationTransaction')(function* patchStagedGeneration(
    transaction: CoreTransaction,
    patch: CoreSearchStagingPatch,
  ) {
    const unit = projectionUnitOf(patch);
    const { moduleId, projection, resourceType, tenantId } = unit;
    const { changeKey, deletes, documents, generationKey } = patch;
    const target = { ...unit, generationKey };
    const scopedRef = ({ resourceId }: CoreSearchResourceRef) => ({ moduleId, resourceId, resourceType, tenantId });
    const { invalid, unavailable } = persistence;
    const unmatched = () => invalid('Core Search patch requires the matching inactive generation');
    yield* persistence.installTenantScope(transaction, tenantId);
    yield* persistence.lockProjectionUnit(transaction, tenantId, moduleId, resourceType, projection);
    const current = yield* persistence.currentRebuild(transaction, unit);
    if (
      Option.isNone(current) ||
      current.value.activeGenerationKey === generationKey ||
      current.value.stagingJson === null
    ) {
      return yield* unmatched();
    }
    const active = current.value;
    const stage = yield* persistence.decodeStage(active.stagingJson);
    if (stage.generationKey !== generationKey) {
      return yield* unmatched();
    }
    const fingerprint = coreSearchStableDigest({ deletes, documents });
    const receipts = stage.patchReceipts ?? [];
    const prior = receipts.find((receipt) => receipt.changeKey === changeKey);
    if (prior !== undefined) {
      return prior.fingerprint === fingerprint
        ? persistence.generationProgress(stage, BigInt(stage.expectedActiveRevision), 'staging')
        : yield* invalid('Core Search patch change key was reused with a different payload');
    }
    if (receipts.length >= CORE_SEARCH_MAX_COVERED_CHANGE_KEYS) {
      return yield* invalid('Core Search staging patch receipt limit reached');
    }
    const [ledger] = yield* transaction
      .select({ revision: searchProjectionInvalidations.revision })
      .from(searchProjectionInvalidations)
      .where(and(persistence.invalidationPredicate(unit), eq(searchProjectionInvalidations.changeKey, changeKey)))
      .pipe(Effect.mapError(unavailable));
    if (ledger === undefined || ledger.revision <= BigInt(stage.expectedInvalidationRevision)) {
      return yield* invalid('Core Search patch requires an intervening invalidation');
    }
    if (receipts.some((receipt) => BigInt(receipt.revision) >= ledger.revision)) {
      return yield* invalid('Core Search staging patch is older than a stored patch');
    }
    if (
      receipts.length === 0 &&
      stage.expectedDocumentCount !== undefined &&
      stage.documentCount !== stage.expectedDocumentCount
    ) {
      return yield* invalid('Core Search patch requires complete staged pages');
    }
    const binding = yield* Effect.fromResult(persistence.bindingOf(unit));
    const scope = yield* persistence.readPinnedStructuredScope(
      transaction,
      coreSearchStructuredUnitColumns(unit),
      generationKey,
      binding,
    );
    yield* persistence.requireSlicePin(binding, stage.lexicalScope);
    yield* Effect.forEach(
      documents,
      (document) => Effect.fromResult(validateCoreSearchStructuredDocument(document, binding)),
      { concurrency: 1, discard: true },
    );
    if (Option.isSome(scope)) {
      yield* Effect.fromResult(validateStructuredPageBudget(documents));
    }
    // The lexicon of a structured generation is resolved once, before anything is removed.
    const write = Option.getOrUndefined(yield* persistence.structuredWriteOf(scope, binding));
    const location = persistence.projectionLocation(projection, generationKey);
    const priorRows: (typeof searchIndexEntries.$inferSelect)[] = [];
    /** Removes the staged row of a target; true when it held a document before the patch. */
    const remove = Effect.fn('CoreSearchCatchUp.removeStagedDocument')(function* removeStagedDocument(
      ref: CoreSearchResourceRef,
    ) {
      const row = yield* persistence.currentRow(transaction, scopedRef(ref), location);
      if (Option.isNone(row)) {
        return false;
      }
      priorRows.push(row.value);
      const id = row.value.searchIndexEntryId;
      if (Option.isSome(scope)) {
        yield* removeStructuredEntry(transaction, scope.value, id);
      }
      yield* transaction
        .delete(searchIndexEntries)
        .where(eq(searchIndexEntries.searchIndexEntryId, id))
        .pipe(Effect.mapError(unavailable));
      return !row.value.deleted;
    });
    const removed = yield* Effect.forEach(deletes, remove, { concurrency: 1 });
    const replaced = yield* Effect.forEach(
      documents.map(({ ref }) => ref),
      remove,
      { concurrency: 1 },
    );
    const updatedAt = DateTime.toDateUtc(yield* DateTime.now);
    yield* Effect.forEach(
      documents,
      (document) =>
        persistence.persistStructuredUpsert(
          transaction,
          { ...document, ref: scopedRef(document.ref) },
          updatedAt,
          location,
          write,
        ),
      { concurrency: 1, discard: true },
    );
    // The manifest count: the physical rows of the generation may include resident rows of an earlier begin.
    const documentCount =
      stage.documentCount - removed.filter(Boolean).length + replaced.filter((held) => !held).length;
    if (documentCount < 0) {
      return yield* invalid('Core Search patch removes more documents than its staged manifest holds');
    }
    const progress = {
      ...stagedFacetUpdate(stage, priorRows, documents),
      digest: coreSearchGenerationDigest(stage.digest, fingerprint),
      documentCount,
    };
    const receipt = { changeKey, fingerprint, revision: ledger.revision.toString() };
    const received = yield* transaction
      .execute(catchUpPatchReceiptStatement(target, receipt), OBJECTS)
      .pipe(Effect.mapError(unavailable));
    if (received.length !== 1) {
      return yield* unavailable();
    }
    const written = yield* transaction
      .execute(catchUpStagingProgressStatement(target, progress), OBJECTS)
      .pipe(Effect.mapError(unavailable));
    if (written.length !== 1) {
      return yield* unavailable();
    }
    return persistence.generationProgress({ ...stage, ...progress }, BigInt(stage.expectedActiveRevision), 'staging');
  });
