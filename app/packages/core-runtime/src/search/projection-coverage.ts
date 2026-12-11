import { Result, Schema } from 'effect';
import type { CoreSearchProjectionUnit } from './projection.ts';
import { CoreSearchRevisionSchema } from './structured/contracts.ts';
import type { CoreSearchCoveredActivation } from './catch-up/contracts.ts';

export const CORE_SEARCH_MAX_COVERED_CHANGE_KEYS = 1000;

export class CoreSearchProjectionInvalid extends Schema.TaggedError<CoreSearchProjectionInvalid>()(
  'CoreSearchProjectionInvalid',
  {
    cause: Schema.optionalKey(Schema.Unknown),
    code: Schema.Literal('core_search_projection_invalid'),
    reason: Schema.String,
  },
) {}

type ChangeKey = CoreSearchCoveredActivation['coveredChangeKeys'][number];

export interface CoreSearchCoverageInvalidation {
  readonly changeKey: ChangeKey;
  readonly revision: string;
  readonly unit: CoreSearchProjectionUnit;
}

export interface CoreSearchStagingPatchReceipt extends CoreSearchCoverageInvalidation {
  readonly generationKey: CoreSearchCoveredActivation['generationKey'];
}

export interface CoreSearchPatchedCoverageInput {
  readonly activation: CoreSearchCoveredActivation;
  readonly currentInvalidationRevision: string;
  readonly invalidations: readonly CoreSearchCoverageInvalidation[];
  readonly patches: readonly CoreSearchStagingPatchReceipt[];
  readonly stagingExpectedInvalidationRevision: string;
}

const sameUnit = (left: CoreSearchProjectionUnit, right: CoreSearchProjectionUnit): boolean =>
  left.moduleId === right.moduleId &&
  left.projection.projectionKey === right.projection.projectionKey &&
  left.projection.sliceKey === right.projection.sliceKey &&
  left.projection.writerModuleKey === right.projection.writerModuleKey &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

const isRevision = Schema.is(CoreSearchRevisionSchema);

const matchesCheckpoint = ({
  activation,
  currentInvalidationRevision,
  stagingExpectedInvalidationRevision,
}: CoreSearchPatchedCoverageInput): boolean =>
  isRevision(activation.expectedInvalidationRevision) &&
  isRevision(activation.coveredInvalidationRevision) &&
  activation.expectedInvalidationRevision === stagingExpectedInvalidationRevision &&
  activation.coveredInvalidationRevision === currentInvalidationRevision;

const invalid = (reason: string) =>
  Result.fail(new CoreSearchProjectionInvalid({ code: 'core_search_projection_invalid', reason }));

/**
 * Validate exact interval evidence taken under the unit lock, not caller assertions of patching.
 * Supply all ledger rows and committed staging receipts for (expected, covered]. The caller
 * still checks worker authority, active revision, staging count/digest and owner coverage.
 */
export const validatePatchedCoverage = (
  input: CoreSearchPatchedCoverageInput,
): Result.Result<true, CoreSearchProjectionInvalid> => {
  const { activation, invalidations, patches } = input;
  const { coveredChangeKeys, coveredInvalidationRevision, expectedInvalidationRevision, generationKey } = activation;
  if (!matchesCheckpoint(input)) {
    return invalid('Core Search catch-up checkpoint is stale');
  }
  const expected = BigInt(expectedInvalidationRevision);
  const covered = BigInt(coveredInvalidationRevision);
  const { length } = coveredChangeKeys;
  if (
    length > CORE_SEARCH_MAX_COVERED_CHANGE_KEYS ||
    covered - expected !== BigInt(length) ||
    invalidations.length !== length ||
    patches.length !== length
  ) {
    return invalid('Core Search catch-up requires bounded, gap-free coverage');
  }
  const declared = new Set(coveredChangeKeys);
  if (declared.size !== length) {
    return invalid('Core Search catch-up contains duplicate covered change keys');
  }
  const ledger = new Map<ChangeKey, string>();
  const revisions = new Set<bigint>();
  for (const row of invalidations) {
    if (!isRevision(row.revision)) {
      return invalid('Core Search catch-up contains a malformed invalidation revision');
    }
    const revision = BigInt(row.revision);
    if (
      !sameUnit(row.unit, activation) ||
      !declared.has(row.changeKey) ||
      ledger.has(row.changeKey) ||
      revisions.has(revision) ||
      revision <= expected ||
      revision > covered
    ) {
      return invalid('Core Search catch-up contains conflicting invalidation evidence');
    }
    ledger.set(row.changeKey, row.revision);
    revisions.add(revision);
  }
  for (const patch of patches) {
    if (
      !sameUnit(patch.unit, activation) ||
      patch.generationKey !== generationKey ||
      ledger.get(patch.changeKey) !== patch.revision
    ) {
      return invalid('Core Search catch-up contains conflicting patch evidence');
    }
    ledger.delete(patch.changeKey);
  }
  return Result.succeed(true);
};
