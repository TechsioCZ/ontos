import { AsyncLocalStorage } from 'node:async_hooks';

import type {
  EffectDrizzleAuthTransaction,
  EffectDrizzleAuthTransactionHooks,
} from '@app/better-auth-effect-drizzle/server';
import { CurrentRequestEvidence } from '@app/core-runtime/http/request-evidence';
import type { RequestEvidence } from '@app/core-runtime/http/request-evidence';
import { APIError } from 'better-auth';
import type { BetterAuthOptions } from 'better-auth';
import { sql } from 'drizzle-orm';
import { Context, Effect, Predicate, Result, Schema } from 'effect';

import { sessionGrantHolds } from './credential-sessions.ts';
import type { SessionGrant } from './credential-sessions.ts';
import type { AuthDatabaseExecutor } from './types.ts';

/** What the audit triggers on `auth.session` and `auth.account` record about the cause of a change. */
interface AuthWriteAttribution {
  /** Names an operator tool that serves no request. */
  readonly applicationName?: string | undefined;
  /** The Auth user causing the change; absent or null means unknown. */
  readonly initiatorUserId?: string | null;
  readonly requestEvidence: RequestEvidence | null;
}

// One store per native Better Auth call. The cached provider outlives requests, so it must never hold this itself.
const currentAttribution = new AsyncLocalStorage<{
  grant?: SessionGrant;
  value: AuthWriteAttribution;
  verifiedPasswordHash?: string;
}>();

/** Call it synchronously while Better Auth verifies a password; run the result once the password proved right. */
export const passwordVerification = (passwordHash: string) => {
  const store = currentAttribution.getStore();
  return () => {
    if (store !== undefined) {
      store.verifiedPasswordHash = passwordHash;
    }
  };
};

type SessionCreateHook = NonNullable<
  NonNullable<NonNullable<NonNullable<BetterAuthOptions['databaseHooks']>['session']>['create']>['before']
>;

/**
 * States what the session Better Auth creates next was granted on: the password a sign-in verified, or the caller's own
 * session. OAuth issues no browser session; its code exchange reads the caller's session again.
 */
export const grantSession = (...[created, context]: Parameters<SessionCreateHook>): void => {
  const store = currentAttribution.getStore();
  const caller = context?.context.session?.session;
  if (store !== undefined && context?.path === '/sign-in/email') {
    store.grant = { passwordHash: store.verifiedPasswordHash, userId: created.userId };
  } else if (store !== undefined && caller !== undefined) {
    store.grant = { callerSessionId: caller.id, userId: caller.userId };
  }
};

const grantEnded = () =>
  new APIError('UNAUTHORIZED', { code: 'SESSION_GRANT_ENDED', message: 'Invalid email or password' });

/** Attributes what Better Auth writes inside this effect to the serving request, or to a named operator tool. */
export const withAuthWriteAttribution =
  (applicationName?: string) =>
  <Value, Failure, Requirements>(nativeCall: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.context<Requirements>().pipe(
      Effect.flatMap((context) =>
        Effect.callback<Value, Failure>(function runAttributed(resume, signal) {
          const requestEvidence = Context.get(context, CurrentRequestEvidence);
          currentAttribution.run(
            { value: { applicationName, requestEvidence } },
            Effect.runCallbackWith(context),
            nativeCall,
            { onExit: resume, scheduler: this, signal },
          );
        }),
      ),
    );

type SessionEndHook = NonNullable<
  NonNullable<NonNullable<NonNullable<BetterAuthOptions['databaseHooks']>['session']>['delete']>['before']
>;

/**
 * Names who ends a session, for the delete Better Auth issues next. That is the signed-in caller; while impersonating,
 * the supporter behind them. Sign-out resolves no caller, but only the session's own holder can present its cookie.
 * Anything else, such as the cleanup of an expired session, stays unknown.
 */
export const attributeSessionEnd = (...[ended, context]: Parameters<SessionEndHook>): void => {
  const store = currentAttribution.getStore();
  const caller = context?.context.session?.session ?? (context?.path === '/sign-out' ? ended : undefined);
  if (store !== undefined && caller !== undefined) {
    const supporter: unknown = caller['impersonatedBy'];
    store.value = { ...store.value, initiatorUserId: Predicate.isString(supporter) ? supporter : caller.userId };
  }
};

const encodeJson = Schema.encodeUnknownResult(Schema.fromJsonString(Schema.Json));
/** Absent and `undefined` say the same, but JSON has no `undefined`. */
const withoutUndefined = <Fields extends object>(fields: Fields): object =>
  Object.fromEntries(
    Object.entries(fields).flatMap(([key, item]) =>
      item === undefined ? [] : [[key, Predicate.isObject(item) ? withoutUndefined(item) : item] as const],
    ),
  );
/** Evidence describes a change and never decides it: what cannot be encoded is left out, and the person goes on. */
const encodeEvidence = Effect.fnUntraced(function* encodeEvidence(evidence: RequestEvidence) {
  const encoded = encodeJson(withoutUndefined(evidence));
  if (Result.isSuccess(encoded)) {
    return encoded.success;
  }
  yield* Effect.logError('Request evidence could not be encoded; the change is recorded without it');
  return '';
});

/**
 * States the cause of the changes that follow in this transaction. The values are transaction-local: a pooled
 * connection serves the next person, and a session-level value would blame them.
 */
export const setAuthWriteAttribution = Effect.fn('AuthDatabase.setWriteAttribution')(function* setWriteAttribution(
  transaction: Pick<AuthDatabaseExecutor, 'execute'>,
  { applicationName, initiatorUserId, requestEvidence }: AuthWriteAttribution,
) {
  const evidence = requestEvidence === null ? '' : yield* encodeEvidence(requestEvidence);
  yield* transaction.execute(
    sql`select set_config('ontos.initiator_user_id', ${initiatorUserId ?? ''}, true), set_config('ontos.request_evidence', ${evidence}, true)`,
    'objects',
  );
  if (applicationName !== undefined) {
    yield* transaction.execute(sql`select set_config('application_name', ${applicationName}, true)`, 'objects');
  }
});

/** Writes that can fire an audit trigger; deleting a user cascades to its sessions and accounts. */
const AUDITED_WRITES = new Set([
  'account.create',
  'account.delete',
  'account.deleteMany',
  'account.update',
  'account.updateMany',
  'session.create',
  'session.delete',
  'session.deleteMany',
  'user.delete',
  'user.deleteMany',
  // A password reset consumes its link first, so what its transaction writes directly is attributed as well.
  'verification.consumeOne',
]);

const prepareWrite = (value: AuthWriteAttribution, grant: SessionGrant | undefined) =>
  Effect.fn('AuthDatabase.prepareWrite')(function* prepareWriteIn(transaction: EffectDrizzleAuthTransaction) {
    yield* setAuthWriteAttribution(transaction, value);
    if (grant !== undefined && !(yield* sessionGrantHolds(transaction, grant))) {
      return yield* Effect.fail(grantEnded());
    }
    return yield* Effect.void;
  });

export const attributeAuthWrite: NonNullable<(typeof EffectDrizzleAuthTransactionHooks)['Service']['beforeWrite']> = (
  operation,
  model,
) => {
  const store = AUDITED_WRITES.has(`${model}.${operation}`) ? currentAttribution.getStore() : undefined;
  return store === undefined
    ? undefined
    : prepareWrite(store.value, model === 'session' && operation === 'create' ? store.grant : undefined);
};
