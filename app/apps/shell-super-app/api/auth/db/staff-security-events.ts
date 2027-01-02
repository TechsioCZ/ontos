import { recoverSqlTransactionError } from '@app/core-runtime';
import { CurrentRequestEvidence } from '@app/core-runtime/http/request-evidence';
import { Context, Duration, Effect, Ref, Schedule } from 'effect';

import { AuthenticationUnavailableError } from '../errors.ts';
import type { AuthenticationRuntimeError, StaffSignInThrottled } from '../errors.ts';
import { staffSecurityEvents } from './schema.ts';
import type { AuthDatabaseExecutor } from './types.ts';

interface SessionIdentity {
  readonly sessionId: string;
  readonly userId: string;
}

// The cached provider must never retain a request's identity or its bearer token.
export const StaffSessionObserver = Context.Reference<((identity: SessionIdentity) => void) | null>(
  '@app/shell-super-app/auth/StaffSessionObserver',
  { defaultValue: () => null },
);

interface SeenSession {
  identity?: SessionIdentity;
}
const rememberIn = (seen: SeenSession) => () => (observed: SessionIdentity) => {
  seen.identity = observed;
};

type StaffFailure = AuthenticationRuntimeError | StaffSignInThrottled;
type StaffEvent = Omit<typeof staffSecurityEvents.$inferInsert, 'requestEvidence'>;

const recordStaffEvent = Effect.fn('StaffSecurityEvents.record')(function* recordStaffEvent(
  executor: Pick<AuthDatabaseExecutor, 'insert'>,
  event: StaffEvent,
) {
  const requestEvidence = yield* CurrentRequestEvidence;
  yield* executor
    .insert(staffSecurityEvents)
    .values({ ...event, requestEvidence })
    .pipe(recoverSqlTransactionError, Effect.timeout('2 seconds'));
});

/** Whether this process already waits to record a loss. A crash before that keeps only the log. */
const LossReported = Context.Reference<Ref.Ref<boolean>>('@app/shell-super-app/auth/StaffEvidenceLossReported', {
  defaultValue: () => Ref.makeUnsafe(false),
});
const RETRY_LOSS_REPORT = Schedule.exponential('5 seconds').pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(duration.pipe(Duration.min(Duration.minutes(1))))),
);

/** Leaves the trail a mark that it has a gap, once it takes rows again. The security alerts report that mark. */
const reportLostEvent = (executor: Pick<AuthDatabaseExecutor, 'insert'>) =>
  Effect.fnUntraced(function* reportLoss() {
    yield* Effect.logError('Staff security event was not recorded');
    const reported = yield* LossReported;
    if (yield* Ref.getAndSet(reported, true)) {
      return;
    }
    yield* Effect.suspend(() => executor.insert(staffSecurityEvents).values({ kind: 'audit_evidence_lost' })).pipe(
      Effect.timeout('2 seconds'),
      Effect.retry(RETRY_LOSS_REPORT),
      Effect.ensuring(Ref.set(reported, false)),
      Effect.ignore,
      Effect.forkDetach,
    );
  });
/** The outcome already stands (a refusal, or cookies being cleared), so a lost audit row is reported, not returned. */
export const recordSettledEvent = (executor: Pick<AuthDatabaseExecutor, 'insert'>, event: StaffEvent) =>
  recordStaffEvent(executor, event).pipe(
    Effect.catchTags({
      EffectDrizzleQueryError: reportLostEvent(executor),
      SqlError: reportLostEvent(executor),
      TimeoutError: reportLostEvent(executor),
    }),
  );

const withholdSignIn = () => Effect.fail(new AuthenticationUnavailableError({ reason: 'database_unavailable' }));
const recordSignIn = (executor: Pick<AuthDatabaseExecutor, 'insert'>, event: StaffEvent) =>
  recordStaffEvent(executor, event).pipe(
    Effect.tapError(reportLostEvent(executor)),
    Effect.catchTags({
      EffectDrizzleQueryError: withholdSignIn,
      SqlError: withholdSignIn,
      TimeoutError: withholdSignIn,
    }),
  );

/**
 * Records who signed in, from where, and why a sign-in was refused. It writes outside the provider's transaction, so a
 * refusal outlives the rollback. A successful sign-in without its audit row is withheld.
 */
export const auditStaffSignIn =
  (executor: Pick<AuthDatabaseExecutor, 'insert'>, subjectDigest: string) =>
  <Success, Requirements>(operation: Effect.Effect<Success, StaffFailure, Requirements>) =>
    Effect.suspend(() => {
      const seen: SeenSession = {};
      return operation.pipe(
        Effect.updateService(StaffSessionObserver, rememberIn(seen)),
        Effect.tapError((failure) =>
          recordSettledEvent(executor, {
            ...seen.identity,
            failureCode: failure._tag,
            kind: 'sign_in_failed',
            subjectDigest,
          }),
        ),
        Effect.tap(() => recordSignIn(executor, { ...seen.identity, kind: 'sign_in_succeeded', subjectDigest })),
      );
    });

/** Records the request to sign out. Whether its session really ended is the separate `session_deleted` event. */
export const auditStaffSignOut =
  (executor: Pick<AuthDatabaseExecutor, 'insert'>) =>
  <Success, Requirements>(operation: Effect.Effect<Success, AuthenticationRuntimeError, Requirements>) =>
    Effect.suspend(() => {
      const seen: SeenSession = {};
      return operation.pipe(
        Effect.updateService(StaffSessionObserver, rememberIn(seen)),
        Effect.tapError((failure) =>
          recordSettledEvent(executor, { ...seen.identity, failureCode: failure._tag, kind: 'sign_out_requested' }),
        ),
        Effect.tap(() => recordSettledEvent(executor, { ...seen.identity, kind: 'sign_out_requested' })),
      );
    });
