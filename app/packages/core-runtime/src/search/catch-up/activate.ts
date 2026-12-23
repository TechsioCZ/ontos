import { and, eq, gt, lte, max } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import { searchIndexEntries, searchProjectionInvalidations, searchProjectionRebuilds } from '../../db/schema.ts';
import type { CoreTransaction } from '../../db/types.ts';
import type { OutboxWorkerHandlerContext } from '../../outbox/definition.ts';
import {
  coreSearchStructuredUnitColumns,
  decodeCoreSearchPersistedDocument,
  freezePersistenceCoverageEvidence,
  projectionUnitOf,
} from '../persistence.ts';
import type { CoreSearchCatchUpPersistence } from '../persistence.ts';
import {
  CoreSearchChangeKeySchema,
  CoreSearchProjectionDocumentSchema,
  CoreSearchResourceRefSchema,
  findCoreSearchProjectionRegistration,
} from '../projection.ts';
import { CoreSearchRevisionSchema, coreSearchStableDigest } from '../structured/contracts.ts';
import type { CoreSearchCoveredActivation } from './contracts.ts';
import { validatePatchedCoverage } from './coverage.ts';
import { catchUpCoverageCheckStatement } from './sql.ts';

const documentEquivalence = Schema.toEquivalence(CoreSearchProjectionDocumentSchema);
const LedgerSchema = Schema.Array(
  Schema.Struct({ changeKey: CoreSearchChangeKeySchema, revision: CoreSearchRevisionSchema }),
);

export const activateCoveredGenerationTransaction = (persistence: CoreSearchCatchUpPersistence) =>
  Effect.fn('CoreSearchCatchUp.activateCoveredGenerationTransaction')(function* activateCoveredGeneration(
    transaction: CoreTransaction,
    command: CoreSearchCoveredActivation,
    context: OutboxWorkerHandlerContext,
  ) {
    const unit = projectionUnitOf(command);
    const { moduleId, projection, resourceType, tenantId } = unit;
    const { coveredInvalidationRevision, generationKey } = command;
    const { invalid, unavailable } = persistence;
    const unmatched = () => invalid('Core Search covered activation requires the matching inactive generation');
    yield* persistence.installTenantScope(transaction, tenantId);
    yield* persistence.lockProjectionUnit(transaction, tenantId, moduleId, resourceType, projection);
    const current = yield* persistence.currentRebuild(transaction, unit);
    if (Option.isNone(current) || current.value.stagingJson === null) {
      return yield* unmatched();
    }
    const active = current.value;
    const stage = yield* persistence.decodeStage(active.stagingJson);
    const fingerprint = coreSearchStableDigest(command);
    const bindingEffect = Effect.fromResult(persistence.bindingOf(unit));
    const columns = coreSearchStructuredUnitColumns(unit);
    const replay = Effect.gen(function* replayCoveredActivation() {
      const committed = stage.coveredActivation;
      if (
        committed === undefined ||
        (committed.generationKey ?? stage.generationKey) !== generationKey ||
        committed.fingerprint !== fingerprint ||
        committed.activeRevision !== active.activeRevision.toString() ||
        active.invalidationRevision.toString() !== coveredInvalidationRevision ||
        active.coveredInvalidationRevision !== active.invalidationRevision
      ) {
        return yield* invalid('Core Search covered activation replay no longer matches the committed promotion');
      }
      const binding = yield* bindingEffect;
      yield* persistence.readPinnedStructuredScope(transaction, columns, generationKey, binding);
      yield* persistence.requireSlicePin(
        binding,
        stage.generationKey === generationKey ? stage.lexicalScope : stage.activeLexicalScope,
      );
      const { activeRevision, digest, documentCount, nextPage } = committed;
      // The stage holds every progress key or none; without them the promoted stage is still in place.
      return digest === undefined || documentCount === undefined || nextPage === undefined
        ? persistence.generationProgress(stage, BigInt(activeRevision), 'active')
        : { activeRevision, digest, documentCount, generationKey, nextPage, status: 'active' as const };
    });
    if (active.activeGenerationKey === generationKey) {
      return yield* replay;
    }
    if (stage.generationKey !== generationKey) {
      return yield* unmatched();
    }
    const interval = {
      ...unit,
      coveredInvalidationRevision: active.invalidationRevision.toString(),
      expectedInvalidationRevision: stage.expectedInvalidationRevision,
    };
    const ledger = yield* transaction
      .execute(catchUpCoverageCheckStatement(interval), 'objects')
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(LedgerSchema)), Effect.mapError(unavailable));
    yield* Effect.fromResult(
      validatePatchedCoverage({
        activation: command,
        currentInvalidationRevision: interval.coveredInvalidationRevision,
        invalidations: ledger.map((row) => ({ ...row, unit })),
        patches: (stage.patchReceipts ?? []).map((receipt) => ({ ...receipt, generationKey, unit })),
        stagingExpectedInvalidationRevision: stage.expectedInvalidationRevision,
      }),
    );
    const advances = yield* transaction
      .select({ revision: searchProjectionInvalidations.revision })
      .from(searchProjectionInvalidations)
      .where(
        and(
          persistence.invalidationPredicate(unit),
          gt(searchProjectionInvalidations.revision, BigInt(stage.expectedInvalidationRevision)),
          lte(searchProjectionInvalidations.revision, active.invalidationRevision),
          eq(searchProjectionInvalidations.coveredAdvanced, true),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    if (active.activeRevision !== BigInt(stage.expectedActiveRevision) + BigInt(advances.length)) {
      return yield* invalid('Core Search active projection changed outside the covered interval');
    }
    const binding = yield* bindingEffect;
    const scope = yield* persistence.readPinnedStructuredScope(transaction, columns, generationKey, binding);
    yield* persistence.requireSlicePin(binding, stage.lexicalScope);
    const floor = BigInt(stage.rebuildVersion);
    const documentUnit = and(
      eq(searchIndexEntries.tenantId, tenantId),
      eq(searchIndexEntries.sourceModuleKey, moduleId),
      eq(searchIndexEntries.sourceResourceType, resourceType),
      eq(searchIndexEntries.writerModuleKey, projection.writerModuleKey),
      eq(searchIndexEntries.projectionKey, projection.projectionKey),
      eq(searchIndexEntries.sliceKey, projection.sliceKey),
    );
    const activeRows = yield* transaction
      .select()
      .from(searchIndexEntries)
      .where(
        and(
          documentUnit,
          eq(searchIndexEntries.generationKey, active.activeGenerationKey),
          gt(searchIndexEntries.projectionVersion, floor),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    const updatedAt = DateTime.toDateUtc(yield* DateTime.now);
    const location = persistence.projectionLocation(projection, generationKey);
    yield* Effect.forEach(
      activeRows,
      Effect.fn('CoreSearchCatchUp.checkResourceFence')(function* checkResourceFence(row) {
        const ref = yield* Schema.decodeUnknownEffect(CoreSearchResourceRefSchema)({
          moduleId,
          resourceId: row.sourceResourceId,
          resourceType,
          tenantId,
        }).pipe(Effect.mapError(unavailable));
        const staged = yield* persistence.currentRow(transaction, ref, location);
        if (Option.isNone(staged) || staged.value.deleted) {
          yield* persistence.persistDelete(
            transaction,
            { kind: 'delete', projection, projectionVersion: row.projectionVersion.toString(), ref },
            updatedAt,
            location,
          );
        } else if (staged.value.projectionVersion < row.projectionVersion) {
          return yield* invalid('Core Search covered promotion would regress a persisted resource version');
        } else if (staged.value.projectionVersion === row.projectionVersion) {
          const sameContent = row.deleted
            ? false
            : yield* Effect.all(
                [
                  decodeCoreSearchPersistedDocument(row),
                  decodeCoreSearchPersistedDocument(staged.value),
                  persistence.persistedStructuredFingerprint(row),
                  persistence.persistedStructuredFingerprint(staged.value),
                ],
                { concurrency: 1 },
              ).pipe(
                Effect.map(
                  ([left, right, leftStructured, rightStructured]) =>
                    leftStructured === rightStructured && documentEquivalence(left, right),
                ),
              );
          if (!sameContent) {
            return yield* invalid('Core Search covered promotion would change content at a persisted resource version');
          }
        }
        return yield* Effect.void;
      }),
      { concurrency: 1, discard: true },
    );
    const verifyManifest = Effect.gen(function* verifyCoveredManifest() {
      if (
        command.expectedActiveRevision !== stage.expectedActiveRevision ||
        command.expectedInvalidationRevision !== stage.expectedInvalidationRevision ||
        command.expectedDigest !== stage.digest ||
        stage.documentCount !== command.expectedDocumentCount ||
        ((stage.patchReceipts?.length ?? 0) === 0 &&
          stage.expectedDocumentCount !== undefined &&
          stage.documentCount !== stage.expectedDocumentCount)
      ) {
        return yield* invalid('Core Search generation requires complete coverage, digest and expected active fence');
      }
      return yield* Effect.void;
    });
    yield* verifyManifest;
    const documentCount = yield* persistence.generationDocumentCount(transaction, unit, generationKey);
    if (documentCount !== stage.documentCount) {
      return yield* invalid('Core Search staged physical coverage differs from its manifest');
    }
    const registration = findCoreSearchProjectionRegistration(persistence.registrations, projection, unit);
    if (registration === undefined) {
      return yield* invalid('Core Search generation writer is not registered');
    }
    if (Option.isSome(scope)) {
      yield* persistence.verifyStructuredScope(transaction, scope.value, documentCount);
    }
    yield* registration.validateCoverage(
      freezePersistenceCoverageEvidence({
        ...command,
        ...unit,
        coverage: structuredClone(command.coverage),
        coveredChangeKeys: Object.freeze([...command.coveredChangeKeys]),
        documentCount,
        rebuildVersion: stage.rebuildVersion,
      }),
      context,
    );
    const [latest] = yield* transaction
      .select({ version: max(searchIndexEntries.projectionVersion) })
      .from(searchIndexEntries)
      .where(and(documentUnit, eq(searchIndexEntries.generationKey, generationKey)))
      .pipe(Effect.mapError(unavailable));
    const baseline = active.latestProjectionVersion > floor ? active.latestProjectionVersion : floor;
    const latestVersion = latest?.version ?? 0n;
    const activeRevision = active.activeRevision + 1n;
    const { activeFacetManifest: _retired, ...activated } = stage;
    yield* transaction
      .update(searchProjectionRebuilds)
      .set({
        activeGenerationKey: generationKey,
        activeRevision,
        coverageVerified: true,
        coveredInvalidationRevision: active.invalidationRevision,
        fingerprint: stage.digest,
        latestProjectionVersion: latestVersion > baseline ? latestVersion : baseline,
        rebuildVersion: floor,
        stagingJson: {
          ...activated,
          coveredActivation: {
            activeRevision: activeRevision.toString(),
            digest: stage.digest,
            documentCount: stage.documentCount,
            fingerprint,
            generationKey,
            nextPage: stage.nextPage,
          },
        },
        updatedAt,
      })
      .where(persistence.unitPredicate(unit))
      .pipe(Effect.mapError(unavailable));
    return persistence.generationProgress(stage, activeRevision, 'active');
  });
