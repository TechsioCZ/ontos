import {
  ActionPermissionDenied,
  ActionRuntime,
  ModuleStateDeniedError,
  SystemPrincipalContextDeniedError,
  SystemPrincipalContextResolver,
} from '@app/core-runtime';
import type { SystemWorkloadRegistration } from '@app/core-runtime';
import { Context, Duration, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import {
  AdmitScheduledRefreshPayloadSchema,
  IssueRevisionPayloadSchema,
  RecordInvalidationPayloadSchema,
  WithdrawTargetPayloadSchema,
} from '../../shared/action-contracts.ts';
import { admitScheduledRefreshAction } from '../actions/admit-scheduled-refresh.action.ts';
import { issueRevisionAction } from '../actions/issue-revision.action.ts';
import { recordInvalidationAction } from '../actions/record-invalidation.action.ts';
import { withdrawTargetAction } from '../actions/withdraw-target.action.ts';
import { SystemActionUnavailable } from './system-action-errors.ts';
import {
  refreshSchedulerWorkload,
  revisionBuilderWorkload,
  signalIntakeWorkload,
  withdrawalWorkload,
} from './system-workloads.ts';

/*
 * The one way the module's worker process acts on its own module (#1738, #1741): the registered system Action runs in
 * this process under the Tenant's enrolled system Principal of the workload. Core resolves that Principal, applies the
 * Module State Gate and the workload access rule, records the invocation and holds its idempotency key, so a removed
 * enrollment or binding stops the worker before it changes anything. No HTTP call and no API key is involved.
 */

/** How long one system Action may take before it counts as unanswered; a repeat carries the same idempotency key. */
const ACTION_TIMEOUT = Duration.seconds(30);

/** The failures that say this workload may not act, as opposed to the Action not being answerable now. */
const isRefusal = Schema.is(
  Schema.Union([ActionPermissionDenied, ModuleStateDeniedError, SystemPrincipalContextDeniedError]),
);

export interface SystemRun {
  /** The Action's idempotency key: the name of the occasion, the same for every repeat of it. */
  readonly idempotencyKey: string;
  readonly tenantId: string;
}

export type IssueAnswer =
  | { readonly outcome: 'ISSUED' }
  | { readonly outcome: 'REFUSED'; readonly reasons: readonly string[] };

export class RefreshSystemActions extends Context.Service<
  RefreshSystemActions,
  {
    readonly admitScheduledRefresh: (
      run: SystemRun,
      payload: typeof AdmitScheduledRefreshPayloadSchema.Type,
    ) => Effect.Effect<void, SystemActionUnavailable>;
    /** Whether the Tenant's enrolled Principal of the workload stands now; asked before anything is read for it. */
    readonly enrolled: (
      workload: SystemWorkloadRegistration,
      tenantId: string,
    ) => Effect.Effect<void, SystemActionUnavailable>;
    readonly issueRevision: (
      run: SystemRun,
      payload: typeof IssueRevisionPayloadSchema.Type,
    ) => Effect.Effect<IssueAnswer, SystemActionUnavailable>;
    readonly recordInvalidation: (
      run: SystemRun,
      payload: typeof RecordInvalidationPayloadSchema.Type,
    ) => Effect.Effect<void, SystemActionUnavailable>;
    readonly withdrawTarget: (
      run: SystemRun,
      payload: typeof WithdrawTargetPayloadSchema.Type,
    ) => Effect.Effect<void, SystemActionUnavailable>;
  }
>()('@app/channel-publication/refresh/system-actions/RefreshSystemActions') {}

const unavailable = (workload: SystemWorkloadRegistration) => (failure: { readonly _tag: string }) =>
  new SystemActionUnavailable({ failure: failure._tag, refused: isRefusal(failure), workload: workload.jobKey });

export const RefreshSystemActionsLive = Layer.effect(
  RefreshSystemActions,
  Effect.gen(function* makeRefreshSystemActions() {
    const actions = yield* ActionRuntime;
    const principals = yield* SystemPrincipalContextResolver;
    const crypto = yield* SecureRandom.SecureRandom;

    const principalOf = Effect.fn('RefreshSystemActions.principal')(function* principalOf(
      registration: SystemWorkloadRegistration,
      tenantId: string,
    ) {
      const runReference = yield* crypto.uuidV4().pipe(Effect.orDie);
      return yield* principals
        .resolveEnrolled({ registration, runReference, tenantId })
        .pipe(Effect.mapError(unavailable(registration)));
    });

    /** The principal of the workload and the correlation of one invocation. */
    const invocationOf = Effect.fnUntraced(function* invocationOf(
      workload: SystemWorkloadRegistration,
      { idempotencyKey, tenantId }: SystemRun,
    ) {
      const { correlationId, principal } = yield* Effect.all(
        { correlationId: crypto.uuidV4().pipe(Effect.orDie), principal: principalOf(workload, tenantId) },
        { concurrency: 2 },
      );
      return { principal, transport: { correlationId, idempotencyKey } };
    });

    return {
      admitScheduledRefresh: Effect.fn('RefreshSystemActions.admit')(function* admit(run, payload) {
        const invocation = yield* invocationOf(refreshSchedulerWorkload, run);
        yield* Schema.encodeEffect(AdmitScheduledRefreshPayloadSchema)(payload).pipe(
          Effect.orDie,
          Effect.flatMap((encoded) =>
            actions.runAction({ ...invocation, payload: encoded, registration: admitScheduledRefreshAction }),
          ),
          Effect.asVoid,
          // Committed before under this key: the occasion was already admitted.
          Effect.catchTag('ActionAlreadyCommitted', () => Effect.void),
          Effect.timeout(ACTION_TIMEOUT),
          Effect.mapError(unavailable(refreshSchedulerWorkload)),
        );
      }),
      enrolled: (workload, tenantId) => principalOf(workload, tenantId).pipe(Effect.asVoid),
      issueRevision: Effect.fn('RefreshSystemActions.issue')(function* issue(run, payload) {
        const invocation = yield* invocationOf(revisionBuilderWorkload, run);
        const issued: IssueAnswer = { outcome: 'ISSUED' };
        return yield* Schema.encodeEffect(IssueRevisionPayloadSchema)(payload).pipe(
          Effect.orDie,
          Effect.flatMap((encoded) =>
            actions.runAction({ ...invocation, payload: encoded, registration: issueRevisionAction }),
          ),
          Effect.as<IssueAnswer>(issued),
          Effect.catchTags({
            ActionAlreadyCommitted: () => Effect.succeed<IssueAnswer>(issued),
            RevisionNotIssuable: ({ reasons }) => Effect.succeed<IssueAnswer>({ outcome: 'REFUSED', reasons }),
          }),
          Effect.timeout(ACTION_TIMEOUT),
          Effect.mapError(unavailable(revisionBuilderWorkload)),
        );
      }),
      recordInvalidation: Effect.fn('RefreshSystemActions.invalidate')(function* invalidate(run, payload) {
        const invocation = yield* invocationOf(signalIntakeWorkload, run);
        yield* Schema.encodeEffect(RecordInvalidationPayloadSchema)(payload).pipe(
          Effect.orDie,
          Effect.flatMap((encoded) =>
            actions.runAction({ ...invocation, payload: encoded, registration: recordInvalidationAction }),
          ),
          Effect.asVoid,
          Effect.catchTag('ActionAlreadyCommitted', () => Effect.void),
          Effect.timeout(ACTION_TIMEOUT),
          Effect.mapError(unavailable(signalIntakeWorkload)),
        );
      }),
      withdrawTarget: Effect.fn('RefreshSystemActions.withdraw')(function* withdraw(run, payload) {
        const invocation = yield* invocationOf(withdrawalWorkload, run);
        yield* Schema.encodeEffect(WithdrawTargetPayloadSchema)(payload).pipe(
          Effect.orDie,
          Effect.flatMap((encoded) =>
            actions.runAction({ ...invocation, payload: encoded, registration: withdrawTargetAction }),
          ),
          Effect.asVoid,
          Effect.catchTag('ActionAlreadyCommitted', () => Effect.void),
          Effect.timeout(ACTION_TIMEOUT),
          Effect.mapError(unavailable(withdrawalWorkload)),
        );
      }),
    };
  }),
);
