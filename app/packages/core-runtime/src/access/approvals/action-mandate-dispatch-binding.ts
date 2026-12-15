import { Context } from 'effect';

import type { ActionMandateDispatch } from './action-mandate-dispatch.ts';

/**
 * The optional dispatch a deployment composes to turn approval-based execution on for its own Actions.
 * `makeActionRuntimeLive` binds it when present; absent, proposals and mandate requests fail closed.
 */
export class ActionMandateDispatchBinding extends Context.Service<
  ActionMandateDispatchBinding,
  ActionMandateDispatch
>()('@app/core-runtime/access/approvals/action-mandate-dispatch-binding/ActionMandateDispatchBinding') {}
