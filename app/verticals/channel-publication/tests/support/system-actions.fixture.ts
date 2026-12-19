import { createActionCollector, getActionHandler, getActionServiceFactory } from '@app/core-runtime/testing/actions';
import type { SystemWorkloadRegistration } from '@app/core-runtime';
import { Effect, Layer, Ref } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { admitScheduledRefreshAction } from '../../src/actions/admit-scheduled-refresh.action.ts';
import { issueRevisionAction } from '../../src/actions/issue-revision.action.ts';
import { recordInvalidationAction } from '../../src/actions/record-invalidation.action.ts';
import { withdrawTargetAction } from '../../src/actions/withdraw-target.action.ts';
import { SystemActionUnavailable } from '../../src/refresh/system-action-errors.ts';
import { RefreshSystemActions } from '../../src/refresh/system-actions.ts';
import type { SystemRun } from '../../src/refresh/system-actions.ts';
import type {
  AdmitScheduledRefreshPayloadSchema,
  IssueRevisionPayloadSchema,
  RecordInvalidationPayloadSchema,
  WithdrawTargetPayloadSchema,
} from '../../shared/action-contracts.ts';
import { scopeFor } from './lifecycle-world.fixture.ts';
import type { LifecycleWorld } from './lifecycle-world.fixture.ts';

/*
 * The module's system Actions as its worker process runs them, for a world without Core's schema: the registered handler
 * and service factory over a real Tenant transaction, with Core's collector. Core's enrollment, access rule,
 * idempotency store and audit are not run here; `tests/integration/refresh/system-actions.test.ts` runs them.
 */

export interface SystemCall {
  readonly action: 'admit' | 'invalidate' | 'issue' | 'withdraw';
  readonly idempotencyKey: string;
}

export interface SystemActionsOptions {
  /** Where each Action that was asked for is noted. */
  readonly calls?: Ref.Ref<readonly SystemCall[]>;
  /** The workload keys Core would refuse: nothing runs under them. */
  readonly refused?: readonly string[];
  /** The issuance Action does not answer: before it took effect, or after. */
  readonly unanswered?: 'ISSUE_ANSWER_LOST' | 'ISSUE_NOT_TAKEN';
}

const MODULE = 'commerce.channel-publication';
const BUILDER = 'commerce.channel-publication.revision-builder';
const SCHEDULER = 'commerce.channel-publication.refresh-scheduler';
const INTAKE = 'commerce.channel-publication.signal-intake';
const WITHDRAWAL = 'commerce.channel-publication.withdrawal-worker';

/** One run of a handler: its Tenant transaction and the invocation id Core would have given it. */
interface Invocation {
  readonly actionInvocationId: string;
  readonly tenantId: string;
}

type Transaction = Parameters<Parameters<LifecycleWorld['inTenant']>[1]>[0];

const admit = Effect.fn('SystemActionsDouble.admit')(function* admit(
  transaction: Transaction,
  { actionInvocationId, tenantId }: Invocation,
  payload: typeof AdmitScheduledRefreshPayloadSchema.Type,
) {
  const scope = yield* scopeFor(tenantId);
  const services = yield* getActionServiceFactory(admitScheduledRefreshAction)(transaction, scope, 'test');
  const collector = createActionCollector(
    admitScheduledRefreshAction.descriptor.domainEvents,
    MODULE,
    admitScheduledRefreshAction.descriptor.accessEvidencePolicy,
  );
  yield* getActionHandler(admitScheduledRefreshAction)(payload, {
    ...collector,
    actionInvocationId,
    compositionRevision: 'test',
    scope,
    services,
  });
});

const issue = Effect.fn('SystemActionsDouble.issue')(function* issue(
  transaction: Transaction,
  { actionInvocationId, tenantId }: Invocation,
  payload: typeof IssueRevisionPayloadSchema.Type,
) {
  const scope = yield* scopeFor(tenantId);
  const services = yield* getActionServiceFactory(issueRevisionAction)(transaction, scope, 'test');
  const collector = createActionCollector(
    issueRevisionAction.descriptor.domainEvents,
    MODULE,
    issueRevisionAction.descriptor.accessEvidencePolicy,
  );
  yield* getActionHandler(issueRevisionAction)(payload, {
    ...collector,
    actionInvocationId,
    compositionRevision: 'test',
    scope,
    services,
  });
});

const invalidate = Effect.fn('SystemActionsDouble.invalidate')(function* invalidate(
  transaction: Transaction,
  { actionInvocationId, tenantId }: Invocation,
  payload: typeof RecordInvalidationPayloadSchema.Type,
) {
  const scope = yield* scopeFor(tenantId);
  const services = yield* getActionServiceFactory(recordInvalidationAction)(transaction, scope, 'test');
  const collector = createActionCollector(
    recordInvalidationAction.descriptor.domainEvents,
    MODULE,
    recordInvalidationAction.descriptor.accessEvidencePolicy,
  );
  yield* getActionHandler(recordInvalidationAction)(payload, {
    ...collector,
    actionInvocationId,
    compositionRevision: 'test',
    scope,
    services,
  });
});

const withdraw = Effect.fn('SystemActionsDouble.withdraw')(function* withdraw(
  transaction: Transaction,
  { actionInvocationId, tenantId }: Invocation,
  payload: typeof WithdrawTargetPayloadSchema.Type,
) {
  const scope = yield* scopeFor(tenantId);
  const services = yield* getActionServiceFactory(withdrawTargetAction)(transaction, scope, 'test');
  const collector = createActionCollector(
    withdrawTargetAction.descriptor.domainEvents,
    MODULE,
    withdrawTargetAction.descriptor.accessEvidencePolicy,
  );
  yield* getActionHandler(withdrawTargetAction)(payload, {
    ...collector,
    actionInvocationId,
    compositionRevision: 'test',
    scope,
    services,
  });
});

const refusedIssue = ({ reasons }: { readonly reasons: readonly string[] }) =>
  Effect.succeed({ outcome: 'REFUSED' as const, reasons });

/** Runs one handler in a transaction of the run's Tenant. */
const handledIn =
  (world: LifecycleWorld, crypto: (typeof SecureRandom.SecureRandom)['Service']) =>
  <Failure, Requirements>(
    { tenantId }: SystemRun,
    handler: (transaction: Transaction, invocation: Invocation) => Effect.Effect<void, Failure, Requirements>,
  ) =>
    crypto.uuidV4().pipe(
      Effect.orDie,
      Effect.flatMap((actionInvocationId) =>
        world.inTenant(tenantId, (transaction) => handler(transaction, { actionInvocationId, tenantId })),
      ),
    );

export const systemActionsOf = (world: LifecycleWorld, options: SystemActionsOptions = {}) => {
  const refused = new Set(options.refused);
  const admitted = (jobKey: string) =>
    refused.has(jobKey)
      ? Effect.fail(
          new SystemActionUnavailable({
            failure: 'SystemPrincipalContextDeniedError',
            refused: true,
            workload: jobKey,
          }),
        )
      : Effect.void;
  const unanswered = Effect.fail(
    new SystemActionUnavailable({ failure: 'TimeoutError', refused: false, workload: BUILDER }),
  );
  const noted = (action: SystemCall['action'], { idempotencyKey }: SystemRun) =>
    options.calls === undefined
      ? Effect.void
      : Ref.update(options.calls, (calls) => [...calls, { action, idempotencyKey }]);

  const service = (crypto: (typeof SecureRandom.SecureRandom)['Service']) => {
    const handled = handledIn(world, crypto);
    return RefreshSystemActions.of({
      admitScheduledRefresh: (run, payload) =>
        admitted(SCHEDULER).pipe(
          Effect.andThen(noted('admit', run)),
          Effect.andThen(handled(run, (transaction, invocation) => admit(transaction, invocation, payload))),
          Effect.orDie,
        ),
      enrolled: (workload: SystemWorkloadRegistration) => admitted(workload.jobKey),
      issueRevision: (run, payload) =>
        admitted(BUILDER).pipe(
          Effect.andThen(noted('issue', run)),
          Effect.andThen(options.unanswered === 'ISSUE_NOT_TAKEN' ? unanswered : Effect.void),
          Effect.andThen(
            handled(run, (transaction, invocation) => issue(transaction, invocation, payload)).pipe(
              Effect.as({ outcome: 'ISSUED' as const }),
              Effect.catchTag('RevisionNotIssuable', refusedIssue),
              Effect.orDie,
            ),
          ),
          Effect.tap(() => (options.unanswered === 'ISSUE_ANSWER_LOST' ? unanswered : Effect.void)),
        ),
      recordInvalidation: (run, payload) =>
        admitted(INTAKE).pipe(
          Effect.andThen(noted('invalidate', run)),
          Effect.andThen(handled(run, (transaction, invocation) => invalidate(transaction, invocation, payload))),
          Effect.orDie,
        ),
      withdrawTarget: (run, payload) =>
        admitted(WITHDRAWAL).pipe(
          Effect.andThen(noted('withdraw', run)),
          Effect.andThen(
            handled(run, (transaction, invocation) => withdraw(transaction, invocation, payload)).pipe(Effect.orDie),
          ),
        ),
    });
  };
  return Layer.effect(RefreshSystemActions, SecureRandom.SecureRandom.pipe(Effect.map(service))).pipe(
    Layer.provide(SecureRandom.layerWebCrypto),
  );
};
