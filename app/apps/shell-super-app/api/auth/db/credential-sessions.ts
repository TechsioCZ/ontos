import { endOAuthGrantsForPasswordChange } from '@app/core-runtime';
import type { RequestEvidence } from '@app/core-runtime/http/request-evidence';
import { eq, or, sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { account, oauthAccessToken, oauthConsent, oauthRefreshToken, session, user } from './schema.ts';
import type { AuthDatabaseExecutor } from './types.ts';

/**
 * LOCK ORDER of every transaction that issues or ends staff sessions or writes a staff password, for rows and for
 * table locks alike: `auth.user`, `auth.account`, Core's OAuth grants with their bindings and agent connections,
 * `auth.session`, the OAuth tokens and consents, then `auth.staff_security_events`, which the audit triggers write last.
 * Skip what a transaction does not need; never go back. Migrations of these tables follow it too.
 *
 * The credential row serializes one person: issuing a session shares it, replacing the password owns it. Passwords are
 * hashed and verified before either transaction begins, so nobody can hold this lock without having passed that check.
 */
type AuthTransaction = Parameters<Parameters<AuthDatabaseExecutor['transaction']>[0]>[0];
type Statements = Pick<AuthTransaction, 'delete' | 'execute' | 'select'>;

/** The current password hash, unchangeable until this transaction ends; undefined without a password credential. */
export const shareCredential = Effect.fn('AuthDatabase.shareCredential')(function* shareCredential(
  transaction: Pick<Statements, 'execute'>,
  userId: string,
) {
  const [credential] = yield* transaction.execute<{ readonly current: string | null }>(
    sql`select credential.password as current from ${user} as owner
      inner join ${account} as credential on credential.user_id = owner.id and credential.provider_id = 'credential'
      where owner.id = ${userId}
      for key share of owner for share of credential`,
    'objects',
  );
  return credential?.current ?? undefined;
});

/**
 * Begins replacing or removing a password: waits for sessions being issued, and makes later ones see the new password.
 * It updates instead of selecting `for update` to take the table lock of the coming write before that of `session`.
 */
export const ownCredential = Effect.fn('AuthDatabase.ownCredential')(function* ownCredential(
  transaction: Pick<Statements, 'execute'>,
  userId: string,
) {
  yield* transaction.execute(
    sql`with owner as materialized (select id from ${user} where id = ${userId} for key share)
      update ${account} as credential set updated_at = clock_timestamp() from owner
      where credential.user_id = owner.id and credential.provider_id = 'credential'`,
    'objects',
  );
});

/** The sessions a person opened as another user through support impersonation: whoever held theirs could open these. */
export const endImpersonationsBy = (transaction: Pick<Statements, 'delete'>, userId: string) =>
  transaction.delete(session).where(eq(session.impersonatedBy, userId));

/** The person's own sessions and their impersonations. */
export const endSessionsOf = (transaction: Pick<Statements, 'delete'>, userId: string) =>
  transaction.delete(session).where(or(eq(session.userId, userId), eq(session.impersonatedBy, userId)));

/**
 * Disconnects every app the person connected, after `ownCredential`: an app must be connected again with a new sign-in.
 * The grant decides every use of a connection, so ending it here ends issued access tokens at once. The tokens are
 * deleted for the same reason the product deletes them on a revocation: nothing of an ended connection is kept usable.
 */
export const endConnectedAppsOf = Effect.fn('AuthDatabase.endConnectedAppsOf')(function* endConnectedAppsOf(
  transaction: Pick<AuthTransaction, 'delete' | 'execute' | 'insert' | 'select' | 'update'>,
  userId: string,
) {
  // The evidence `setAuthWriteAttribution` stated for this transaction; an operator tool states none.
  const [stated] = yield* transaction.execute<{ readonly requestEvidence: RequestEvidence | null }>(
    sql`select nullif(current_setting('ontos.request_evidence', true), '')::jsonb as "requestEvidence"`,
    'objects',
  );
  yield* endOAuthGrantsForPasswordChange(transaction, {
    requestEvidence: stated?.requestEvidence ?? null,
    userId,
  });
  // Ending a session clears it from its tokens, so every session that is about to end is locked before the tokens.
  yield* transaction
    .select({ id: session.id })
    .from(session)
    .where(or(eq(session.userId, userId), eq(session.impersonatedBy, userId)))
    .for('update');
  yield* transaction.delete(oauthRefreshToken).where(eq(oauthRefreshToken.userId, userId));
  yield* transaction.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
  yield* transaction.delete(oauthConsent).where(eq(oauthConsent.userId, userId));
});

/** What a new session was granted on. It must still hold when the session is committed. */
export type SessionGrant =
  | { readonly callerSessionId: string; readonly userId: string }
  | { readonly passwordHash: string | undefined; readonly userId: string };

/** False when the password was replaced, or the calling session ended, since the grant was checked. */
export const sessionGrantHolds = Effect.fn('AuthDatabase.sessionGrantHolds')(function* sessionGrantHolds(
  transaction: Pick<Statements, 'execute' | 'select'>,
  grant: SessionGrant,
) {
  const current = yield* shareCredential(transaction, grant.userId);
  if ('passwordHash' in grant) {
    return current !== undefined && current === grant.passwordHash;
  }
  const callers = yield* transaction
    .select({ id: session.id })
    .from(session)
    .where(eq(session.id, grant.callerSessionId));
  return callers.length === 1;
});
