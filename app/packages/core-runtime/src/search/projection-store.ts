import { Context } from 'effect';
import type { Effect, Schema } from 'effect';
import type { OperationalScope } from '../operations/context.ts';
import type { OutboxWorkerHandlerContext } from '../outbox/definition.ts';
import type { ExactLexicalSlots } from './lexical/exact.ts';
import type { CoreSearchAuthorization } from './visibility.ts';

import type {
  CoreSearchProjectionDocument,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
  CoreSearchQuery,
  CoreSearchGenerationProgress,
  CoreSearchPageRequest,
  CoreSearchGenerationState,
  CoreSearchCursor,
  CoreSearchFacetCount,
} from './projection.ts';

type UnparsedCoreSearchInput = typeof Schema.Unknown.Type;
type CoreSearchProjectionUnavailableInstance = InstanceType<typeof CoreSearchProjectionUnavailable>;

/** Query selection can narrow, but never widen, the caller's sealed database authority. */
export const coreSearchQueryMatchesScope = (input: CoreSearchQuery, scope: OperationalScope): boolean =>
  input.tenantId === scope.tenantId &&
  (scope.legalEntityId === undefined ||
    input.selectedLegalEntityId === undefined ||
    input.selectedLegalEntityId === scope.legalEntityId);

export interface CoreSearchProjectionStoreService {
  /** Applies one idempotent versioned lifecycle observation. */
  readonly apply: (
    input: UnparsedCoreSearchInput,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<void, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableInstance>;
  readonly applyChange: (
    input: UnparsedCoreSearchInput,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<
    {
      readonly invalidationRevision: string;
    },
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableInstance
  >;
  /** Owner-verified coverage and exact active/invalidation CAS are both required to unblock queries. */
  readonly checkpoint: (
    input: UnparsedCoreSearchInput,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<CoreSearchGenerationState, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableInstance>;
  /** Every known source change is durable before projection work; failure must not reopen reads. */
  readonly invalidate: (
    input: UnparsedCoreSearchInput,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<
    {
      readonly invalidationRevision: string;
    },
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableInstance
  >;
  /**
   * Candidate access is Core-private: the query runtime strips searchable evidence before return.
   * The unchanged scope is installed before reading. A selected entity must match a sealed entity;
   * tenant-wide scopes may select any entity, and global queries remain valid in selected scopes.
   * The owner's `listAccess` filter belongs to the query itself: an implementation must apply it
   * before text matching, ordering, counting and limiting, never to an already-materialized page.
   */
  readonly queryCandidates: (
    input: CoreSearchQuery,
    scope: OperationalScope,
    authorization?: CoreSearchAuthorization,
    matchingAt?: number,
  ) => Effect.Effect<readonly CoreSearchProjectionDocument[], CoreSearchProjectionUnavailableInstance>;
  readonly queryPage: (
    input: Omit<CoreSearchPageRequest, 'lexicalSlots'>,
    scope: OperationalScope,
    authorization: CoreSearchAuthorization | undefined,
    matchingAt: number,
    slots: ExactLexicalSlots | undefined,
  ) => Effect.Effect<
    {
      readonly documents: readonly CoreSearchProjectionDocument[];
      readonly facetCounts?: readonly CoreSearchFacetCount[];
      readonly next?: Pick<CoreSearchCursor, 'activeRevision' | 'invalidationRevision' | 'resourceId' | 'title'>;
      readonly total: number;
    },
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableInstance
  >;
  readonly readGeneration: (
    input: UnparsedCoreSearchInput,
    scope: OperationalScope,
  ) => Effect.Effect<CoreSearchGenerationState, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableInstance>;
  /** Reads the CAS state under the same registered worker authority as generation writes. */
  readonly readGenerationForWorker: (
    input: UnparsedCoreSearchInput,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<CoreSearchGenerationState, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableInstance>;
  /** Reconcile an ordinary dense public rebuild under writer authority, never a storefront query grant. */
  readonly readRebuildPageForWorker: (
    input: UnparsedCoreSearchInput,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<
    readonly { readonly resourceId: string; readonly sourceRevision: string | null }[] | 'drift',
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableInstance
  >;
  /** Pages are staged invisibly; only registered owner-validated coverage may activate them. */
  readonly rebuildGeneration: (
    input: UnparsedCoreSearchInput,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<
    CoreSearchGenerationProgress,
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableInstance
  >;
  /**
   * Replaces one tenant/module/resource projection as one physical rebuild unit. Implementations
   * must leave the prior unit intact when validation or persistence fails.
   */
  readonly replace: (
    input: UnparsedCoreSearchInput,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<void, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableInstance>;
}

/** Production persistence implements this Core-owned port; business modules never own an index. */
export class CoreSearchProjectionStore extends Context.Service<
  CoreSearchProjectionStore,
  CoreSearchProjectionStoreService
>()('@app/core-runtime/search/projection-store/CoreSearchProjectionStore') {}
