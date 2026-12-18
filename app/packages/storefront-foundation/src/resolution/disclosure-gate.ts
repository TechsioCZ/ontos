import type { StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { OwnerFactsError, OwnerVerdict } from './owner-answer.ts';
import type { OwnerReadRequest } from './owner-read-request.ts';

export interface DisclosureQuery extends OwnerReadRequest {
  readonly target: StorefrontRouteTarget;
}

export interface DisclosureGateService {
  readonly check: (query: DisclosureQuery) => Effect.Effect<OwnerVerdict, OwnerFactsError>;
}

/**
 * Asked before a redirect, alias or retirement reveals that a target exists.
 *
 * An adapter answers `NOT_DISCLOSED` for a target that is not the caller's to know, exactly as it does for one that does
 * not exist: for a Content target of another Channel or Storefront too. It never fails with a capability that only
 * some targets need (`SCOPED_CONTENT`, a Category's public read), because the visitor could then tell those routes from
 * an unknown path; a capability is reported by the facts ports, after the gate disclosed the target.
 */
export class DisclosureGate extends Context.Service<DisclosureGate, DisclosureGateService>()(
  '@app/storefront-foundation/resolution/disclosure-gate/DisclosureGate',
) {}
