import { AsyncLocalStorage } from 'node:async_hooks';

import type { EffectDrizzleAuthTransactionHooks } from '@app/better-auth-effect-drizzle/server';
import { CurrentRequestEvidence } from '@app/core-runtime/http/request-evidence';
import type { RequestEvidence } from '@app/core-runtime/http/request-evidence';
import type { BetterAuthOptions } from 'better-auth';
import { sql } from 'drizzle-orm';
import { Context, Effect, Predicate, Schema } from 'effect';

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
const currentAttribution = new AsyncLocalStorage<{ value: AuthWriteAttribution }>();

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

const encodeEvidence = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * States the cause of the changes that follow in this transaction. The values are transaction-local: a pooled
 * connection serves the next person, and a session-level value would blame them.
 */
export const setAuthWriteAttribution = Effect.fn('AuthDatabase.setWriteAttribution')(function* setWriteAttribution(
  transaction: Pick<AuthDatabaseExecutor, 'execute'>,
  { applicationName, initiatorUserId, requestEvidence }: AuthWriteAttribution,
) {
  const evidence = requestEvidence === null ? '' : yield* encodeEvidence(requestEvidence).pipe(Effect.orDie);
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
]);

export const attributeAuthWrite: NonNullable<(typeof EffectDrizzleAuthTransactionHooks)['Service']['beforeWrite']> = (
  operation,
  model,
) => {
  const attribution = currentAttribution.getStore()?.value;
  return attribution !== undefined && AUDITED_WRITES.has(`${model}.${operation}`)
    ? (transaction) => setAuthWriteAttribution(transaction, attribution)
    : undefined;
};
