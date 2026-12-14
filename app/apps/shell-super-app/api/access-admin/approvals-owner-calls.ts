import { Context } from 'effect';
import type { Effect, Redacted } from 'effect';

import type { ApprovalPortUnavailable } from './approvals-contract.ts';

/** What the relay needs from the application root to call an owner for the approving person. */
export interface ApprovedOwnerCallsService {
  /** The approver's own gateway assertion for that one release. */
  readonly issue: (input: {
    readonly audience: string;
    readonly headers: Headers;
  }) => Effect.Effect<
    { readonly apiBaseUrl: string; readonly assertion: Redacted.Redacted; readonly compositionRevision: string },
    ApprovalPortUnavailable
  >;
  /** Runs one owner client call over the release transport that forwards only approved operations. */
  readonly send: <Value, Failure>(call: Effect.Effect<Value, Failure>) => Effect.Effect<Value, Failure>;
}

export class ApprovedOwnerCalls extends Context.Service<ApprovedOwnerCalls, ApprovedOwnerCallsService>()(
  '@app/shell-super-app/api/access-admin/approvals-owner-calls/ApprovedOwnerCalls',
) {}
