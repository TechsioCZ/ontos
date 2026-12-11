import { Context, Predicate, Result, Schema } from 'effect';
import type { OutboxWorkerHandlerContext } from '../../outbox/definition.ts';
import {
  CoreSearchApplyChangeSchema,
  CoreSearchGenerationCommandSchema,
  CoreSearchGenerationKeySchema,
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionIdentitySchema,
  CoreSearchProjectionMutationSchema,
  CoreSearchResourceRefSchema,
  isCoreSearchIndexRowDocument,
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

/** A coverage proof as the owner hands it over, before it is known to be canonical JSON data. */
type UnparsedCoverageProof = typeof Schema.Unknown.Type;

const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/u;

/**
 * `ancestors` holds the objects on the current path: a repeated ancestor is a cycle, a shared
 * reference outside the path is not. An array member is an index below its length, and as many
 * of them as the length, so the array is dense and carries no other own key than `length`.
 */
const isCanonicalJsonValue = (value: UnparsedCoverageProof, ancestors: Set<object>): boolean => {
  if (Predicate.isNull(value) || Predicate.isString(value) || Predicate.isBoolean(value)) {
    return true;
  }
  if (Predicate.isNumber(value)) {
    return Number.isFinite(value) && !Object.is(value, -0);
  }
  if (!Predicate.isObjectKeyword(value) || ancestors.has(value)) {
    return false;
  }
  const prototype: UnparsedCoverageProof = Reflect.getPrototypeOf(value);
  const length = Array.isArray(value) && prototype === Array.prototype ? value.length : undefined;
  if (length === undefined && prototype !== Object.prototype && prototype !== null) {
    return false;
  }
  const members = Reflect.ownKeys(value).filter((key) => length === undefined || key !== 'length');
  ancestors.add(value);
  const canonical =
    (length === undefined || members.length === length) &&
    members.every((key) => {
      if (!Predicate.isString(key) || (length !== undefined && !(ARRAY_INDEX.test(key) && Number(key) < length))) {
        return false;
      }
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      return (
        descriptor?.enumerable === true && 'value' in descriptor && isCanonicalJsonValue(descriptor.value, ancestors)
      );
    });
  ancestors.delete(value);
  return canonical;
};

/**
 * Canonical JSON data: null, booleans, strings, finite numbers other than negative zero, dense
 * plain arrays and plain objects of those, without cycles. Deep equality and the stable JSON
 * digest decide identically over exactly this domain.
 */
const isCoreSearchCanonicalJson = (value: UnparsedCoverageProof): boolean => isCanonicalJsonValue(value, new Set());

/**
 * The owner's coverage proof of a catch-up command. It travels through the outbox as JSON, so
 * nothing but canonical JSON data is a legal proof. The decoded type stays opaque to Core.
 */
export const CoreSearchCatchUpCoverageSchema = Schema.Unknown.check(
  Schema.makeFilter((value) => isCoreSearchCanonicalJson(value) || 'Coverage proof must be canonical JSON data'),
);

const catchUpDocument = CoreSearchProjectionDocumentSchema.check(
  Schema.makeFilter(
    (document) => isCoreSearchIndexRowDocument(document) || 'Document cannot fit a Core Search index row',
  ),
);

const coveredMutation = Schema.Union([
  Schema.Struct({
    ...CoreSearchProjectionMutationSchema.members[0].fields,
    document: catchUpDocument,
    projection: CoreSearchProjectionIdentitySchema,
  }),
  Schema.Struct({
    ...CoreSearchProjectionMutationSchema.members[1].fields,
    projection: CoreSearchProjectionIdentitySchema,
    ref: stagedDeleteRef,
  }),
]);
type CoreSearchCoveredMutation = typeof coveredMutation.Type;

const coveredMutationRef = (mutation: CoreSearchCoveredMutation) =>
  mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;

/** Coverage belongs to the registered owner. The revisions fence the pre-change state. */
export const CoreSearchCoveredChangeSchema = Schema.Struct({
  changeKey: CoreSearchApplyChangeSchema.fields.changeKey,
  coverage: CoreSearchCatchUpCoverageSchema,
  expectedActiveRevision: catchUpRevision,
  expectedInvalidationRevision: catchUpRevision,
  expectedProjectionVersion: CoreSearchApplyChangeSchema.fields.expectedProjectionVersion,
  mutations: Schema.NonEmptyArray(coveredMutation).check(Schema.isMaxLength(CORE_SEARCH_MAX_COVERED_CHANGE_KEYS)),
}).check(
  Schema.makeFilter(({ expectedProjectionVersion, mutations }) => {
    const [first] = mutations;
    const unit = coveredMutationRef(first);
    const identity = first.projection;
    const targets = new Set(mutations.map((mutation) => coveredMutationRef(mutation).resourceId));
    return (
      (targets.size === mutations.length &&
        mutations.every((mutation) => {
          const ref = coveredMutationRef(mutation);
          const { projection } = mutation;
          const version = mutation.kind === 'upsert' ? mutation.document.projectionVersion : mutation.projectionVersion;
          return (
            ref.tenantId === unit.tenantId &&
            ref.moduleId === unit.moduleId &&
            ref.resourceType === unit.resourceType &&
            projection.writerModuleKey === identity.writerModuleKey &&
            projection.projectionKey === identity.projectionKey &&
            projection.sliceKey === identity.sliceKey &&
            (expectedProjectionVersion === undefined || version === expectedProjectionVersion) &&
            (mutation.kind === 'delete' ||
              Result.isSuccess(validateCoreSearchProjectionDocument(mutation.document, ref)))
          );
        })) ||
      'Covered mutations must target distinct resources in one projection unit and match the observation version'
    );
  }),
);
export type CoreSearchCoveredChange = typeof CoreSearchCoveredChangeSchema.Type;

/** One change key per patch. Reusing the key requires the same patch payload. */
export const CoreSearchStagingPatchSchema = Schema.Struct({
  ...CoreSearchProjectionUnitSchema.fields,
  changeKey: CoreSearchApplyChangeSchema.fields.changeKey,
  deletes: Schema.Array(stagedDeleteRef).check(Schema.isMaxLength(CORE_SEARCH_MAX_COVERED_CHANGE_KEYS)),
  documents: Schema.Array(catchUpDocument).check(Schema.isMaxLength(CORE_SEARCH_MAX_COVERED_CHANGE_KEYS)),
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
  coverage: CoreSearchCatchUpCoverageSchema,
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
 * `onExcessProperty: 'error'` before acting. Owner-specific coverage stays opaque to Core decoding,
 * which only requires it to be canonical JSON data.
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
