import type { CommunicationRequestScope } from '@app/communications-contracts/communication-request';
import type { OperationalScope } from '@app/core-runtime';
import { Context, Effect, Layer, Schema } from 'effect';

import { SourceScopeVisibilityUnavailable } from './source-visibility-errors.ts';

/**
 * Source-owner visibility of a request scope (#1409, ACC-02). Core's Current Permission decides whether the caller may read
 * Communications history of a Tenant and Legal Entity. When the history belongs to a narrower source scope (a profile, a
 * Counterparty or a Storefront), only that source's owner can say whether THIS caller may see facts about it, so
 * Communications asks again at every read and never remembers an answer. The answer is positive evidence: nothing but an
 * explicit `VISIBLE` lets a message through, and an owner that cannot answer is `SourceScopeVisibilityUnavailable`, never an
 * empty result and never a global fallback.
 */

export const SourceVisibilitySchema = Schema.Literals(['NOT_VISIBLE', 'VISIBLE']);
export type SourceVisibility = typeof SourceVisibilitySchema.Type;

export interface SourceVisibilityQuery {
  /**
   * The verified operation scope of the Read. An owner is asked AS this caller (their own delegated assertion), so it
   * decides visibility for exactly this caller in exactly this Tenant and Legal Entity.
   */
  readonly caller: OperationalScope;
  /** The trusted acting principal of the Read. The owner decides visibility for exactly this caller. */
  readonly principalId: string;
  /** The exact scope; each source reference names its own owning module, which is the owner that answers for it. */
  readonly scope: CommunicationRequestScope;
}

export interface SourceScopeVisibilityService {
  readonly check: (query: SourceVisibilityQuery) => Effect.Effect<SourceVisibility, SourceScopeVisibilityUnavailable>;
}

export class SourceScopeVisibility extends Context.Service<SourceScopeVisibility, SourceScopeVisibilityService>()(
  '@app/communications/domain/access/source-visibility/SourceScopeVisibility',
) {}

/**
 * A scope demands the source owner's visibility exactly when it names a source-owned reference. A request of a Tenant or a
 * Legal Entity alone has no narrower source scope and is governed by the Current Permission alone.
 */
export const scopeDemandsSourceVisibility = (scope: CommunicationRequestScope) =>
  scope.profileRef !== undefined || scope.counterpartyRef !== undefined || scope.storefrontRef !== undefined;

/**
 * The explicit form of a deployment in which no source owner answers: a source-scoped history is refused as not composed
 * (a non-retryable refusal, not an outage), so nothing is ever shown by default or by a missing adapter. Production
 * composes the Customer Context answer for Counterparty scopes (`counterparty-history-visibility.ts`); every other
 * source-scoped history is still refused this way by it.
 *
 * Portal Auth's published issuance-source Read does not fill the gap: it answers the state and the original endpoint of one
 * issuance for one named Auth account, never whether a staff principal may see a scope, and no Portal Auth request names a
 * profile, Counterparty or Storefront reference. Mapping it to a visibility answer would invent a fact the owner never stated.
 */
export const unavailableSourceScopeVisibilityLayer = Layer.succeed(SourceScopeVisibility, {
  check: () => Effect.fail(new SourceScopeVisibilityUnavailable({ reason: 'NOT_COMPOSED' })),
});
