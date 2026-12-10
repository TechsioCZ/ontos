import { Context, Schema } from 'effect';
import type { Effect } from 'effect';

import type { ApprovalPortUnavailable } from './approvals-contract.ts';

/*
 * Execution of an approved command as "Ke schválení" asks for it. The BFF names an Action and the
 * mandate handle, never a command: the owner runtime loads the command Core froze and claims the
 * mandate in the transaction of its own business write (O75, P6).
 */

/** The owner answered and refused; nothing it did is assumed beyond what Core's record shows. */
export const ApprovalExecutionRefusedSchema = Schema.TaggedStruct('ApprovalExecutionRefused', {
  code: Schema.String,
  status: Schema.Int,
});
export type ApprovalExecutionRefused = typeof ApprovalExecutionRefusedSchema.Type;

export type ApprovalExecutionFailure = ApprovalExecutionRefused | ApprovalPortUnavailable;

export interface AccessApprovalsExecutionService {
  readonly execute: (input: {
    readonly actionKey: string;
    /** The approving person's own request; the owner is called under their identity and nobody else's. */
    readonly headers: Headers;
    readonly mandateId: string;
  }) => Effect.Effect<void, ApprovalExecutionFailure>;
  /** The closed list of Actions this deployment executes by approval. Every other one stays disabled. */
  readonly supports: (actionKey: string) => boolean;
}

export class AccessApprovalsExecution extends Context.Service<
  AccessApprovalsExecution,
  AccessApprovalsExecutionService
>()('@app/shell-super-app/api/access-admin/approvals-execution/AccessApprovalsExecution') {}
