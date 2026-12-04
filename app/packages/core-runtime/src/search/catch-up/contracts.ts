import { Context, Result, Schema } from 'effect';
import type { OutboxWorkerHandlerContext } from '../../outbox/definition.ts';
import {
  CoreSearchApplyChangeSchema,
  CoreSearchCheckpointSchema,
  CoreSearchGenerationCommandSchema,
  CoreSearchGenerationKeySchema,
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionIdentitySchema,
  CoreSearchProjectionMutationSchema,
  CoreSearchResourceRefSchema,
  validateCoreSearchProjectionDocument,
} from '../projection.ts';
import { CORE_SEARCH_MAX_COVERED_CHANGE_KEYS } from '../projection-coverage.ts';
import type { CoreSearchProjectionStoreService } from '../projection-store.ts';
import {
  CoreSearchProjectionUnitSchema,
  CoreSearchRevisionSchema,
  isCoreSearchPostgresText,
} from '../structured/contracts.ts';

export { CORE_SEARCH_MAX_COVERED_CHANGE_KEYS } from '../projection-coverage.ts';

const MAX_POSTGRES_BIGINT = '9223372036854775807';
const catchUpRevision = CoreSearchRevisionSchema.check(
  Schema.isMaxLength(MAX_POSTGRES_BIGINT.length),
  Schema.makeFilter(
    (revision) =>
      revision.length < MAX_POSTGRES_BIGINT.length ||
      revision <= MAX_POSTGRES_BIGINT ||
      'Revision exceeds the PostgreSQL bigint range',
  ),
);
const stagedDeleteRef = Schema.Struct({
  ...CoreSearchResourceRefSchema.fields,
  resourceId: CoreSearchResourceRefSchema.fields.resourceId.check(Schema.makeFilter(isCoreSearchPostgresText)),
});

/** Coverage belongs to the registered owner. The revisions fence the pre-change state. */
export const CoreSearchCoveredChangeSchema = Schema.Struct({
  ...CoreSearchApplyChangeSchema.fields,
  coverage: CoreSearchCheckpointSchema.fields.coverage,
  expectedActiveRevision: catchUpRevision,
  expectedInvalidationRevision: catchUpRevision,
  mutation: Schema.Union([
    Schema.Struct({
      ...CoreSearchProjectionMutationSchema.members[0].fields,
      projection: CoreSearchProjectionIdentitySchema,
    }),
    Schema.Struct({
      ...CoreSearchProjectionMutationSchema.members[1].fields,
      projection: CoreSearchProjectionIdentitySchema,
    }),
  ]),
});
export type CoreSearchCoveredChange = typeof CoreSearchCoveredChangeSchema.Type;

/** One change key per patch. Reusing the key requires the same patch payload. */
export const CoreSearchStagingPatchSchema = Schema.Struct({
  ...CoreSearchProjectionUnitSchema.fields,
  changeKey: CoreSearchApplyChangeSchema.fields.changeKey,
  deletes: Schema.Array(stagedDeleteRef).check(Schema.isMaxLength(CORE_SEARCH_MAX_COVERED_CHANGE_KEYS)),
  documents: Schema.Array(CoreSearchProjectionDocumentSchema).check(
    Schema.isMaxLength(CORE_SEARCH_MAX_COVERED_CHANGE_KEYS),
  ),
  generationKey: CoreSearchGenerationKeySchema,
  kind: Schema.Literal('patch'),
}).check(
  Schema.makeFilter((patch) => {
    if (
      patch.deletes.some(
        (ref) =>
          ref.tenantId !== patch.tenantId || ref.moduleId !== patch.moduleId || ref.resourceType !== patch.resourceType,
      ) ||
      patch.documents.some((document) => Result.isFailure(validateCoreSearchProjectionDocument(document, patch)))
    ) {
      return 'Patch targets must be consistent with the projection unit';
    }
    const targets = [
      ...patch.deletes.map(({ resourceId }) => resourceId),
      ...patch.documents.map(({ ref }) => ref.resourceId),
    ];
    return (
      (targets.length > 0 && new Set(targets).size === targets.length) ||
      'Patch must target at least one resource and each target only once'
    );
  }),
);
export type CoreSearchStagingPatch = typeof CoreSearchStagingPatchSchema.Type;

export const CoreSearchCoveredActivationSchema = Schema.Struct({
  ...CoreSearchGenerationCommandSchema.members[2].fields,
  coveredChangeKeys: Schema.Array(CoreSearchApplyChangeSchema.fields.changeKey).check(
    Schema.isMaxLength(CORE_SEARCH_MAX_COVERED_CHANGE_KEYS),
  ),
  coveredInvalidationRevision: catchUpRevision,
  expectedActiveRevision: catchUpRevision,
  expectedInvalidationRevision: catchUpRevision,
});
export type CoreSearchCoveredActivation = typeof CoreSearchCoveredActivationSchema.Type;

/**
 * Same worker authority as ordinary projection writes, with a separate activation entry point.
 * Implementations must decode every command with its corresponding exported schema and
 * `onExcessProperty: 'error'` before acting. Owner-specific coverage stays opaque to Core decoding.
 */
export interface CoreSearchCatchUpStoreService {
  /** Require locked, exact patch coverage in addition to the ordinary activation checks. */
  readonly activateCovered: (
    input: CoreSearchCoveredActivation,
    context: OutboxWorkerHandlerContext,
  ) => ReturnType<CoreSearchProjectionStoreService['rebuildGeneration']>;
  /**
   * Invalidate, mutate and owner-checkpoint in one transaction. Within the same unit, replaying an
   * identical committed command is a no-op. Reusing its change key with a different mutation or
   * different coverage fails with CoreSearchProjectionInvalid, without changing committed state.
   */
  readonly applyCoveredChange: (
    input: CoreSearchCoveredChange,
    context: OutboxWorkerHandlerContext,
  ) => ReturnType<CoreSearchProjectionStoreService['checkpoint']>;
  /** Patch the inactive generation and persist its receipt atomically. */
  readonly patchStaging: (
    input: CoreSearchStagingPatch,
    context: OutboxWorkerHandlerContext,
  ) => ReturnType<CoreSearchProjectionStoreService['rebuildGeneration']>;
}

export class CoreSearchCatchUpStore extends Context.Service<CoreSearchCatchUpStore, CoreSearchCatchUpStoreService>()(
  '@app/core-runtime/search/catch-up/contracts/CoreSearchCatchUpStore',
) {}
