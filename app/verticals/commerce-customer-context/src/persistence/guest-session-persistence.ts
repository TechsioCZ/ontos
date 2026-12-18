/** The Guest session records of Customer Context, reached only through the owner's scoped SQL routines. */
import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvocationError } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';

import type { ProfileScopedRoutineInvoker } from './profile-persistence.ts';

const timestamp = Schema.Union([Schema.Date, Schema.String]);
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const sessionColumns = { expires_at: timestamp, issued_at: timestamp, revision };
const scopeParameters = [
  { source: 'tenantId', type: 'uuid' },
  { source: 'legalEntityId', type: 'uuid' },
] as const;
const owner = { ownerModuleKey: 'commerce.customer-context', schema: 'commerce_customer_context' } as const;

const issueRoutine = defineScopedRoutine({
  ...owner,
  name: 'issue_guest_session',
  parameters: [
    ...scopeParameters,
    { source: 'input', type: 'text' },
    { source: 'input', type: 'timestamptz' },
    { source: 'input', type: 'timestamptz' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ] as const,
  resultSchema: Schema.Struct({ ...sessionColumns, guest_session_id: Schema.String }),
  routineKey: 'guest-session.issue',
});

const readRoutine = defineScopedRoutine({
  ...owner,
  name: 'read_guest_session',
  parameters: [...scopeParameters, { source: 'input', type: 'text' }, { source: 'input', type: 'uuid' }] as const,
  resultSchema: Schema.Struct({ ...sessionColumns, revoked: Schema.Boolean }),
  routineKey: 'guest-session.read',
});

const revokeRoutine = defineScopedRoutine({
  ...owner,
  name: 'revoke_guest_session',
  parameters: [
    ...scopeParameters,
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'timestamptz' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ] as const,
  resultSchema: Schema.Struct({ outcome: Schema.Literals(['REVOKED', 'ALREADY_REVOKED']), revision }),
  routineKey: 'guest-session.revoke',
});

export interface GuestSessionRecord {
  readonly expiresAt: number;
  readonly issuedAt: number;
  readonly revision: number;
  readonly revoked: boolean;
}

const epochMillis = (value: Date | string): number => DateTime.toEpochMillis(DateTime.makeUnsafe(value));

const recordOf = (
  row: { readonly expires_at: Date | string; readonly issued_at: Date | string; readonly revision: number },
  revoked: boolean,
): GuestSessionRecord => ({
  expiresAt: epochMillis(row.expires_at),
  issuedAt: epochMillis(row.issued_at),
  revision: row.revision,
  revoked,
});

export interface GuestSessionPersistence {
  readonly issue: (input: {
    readonly actionInvocationId: string;
    readonly actorPrincipalId: string;
    readonly expiresAt: string;
    readonly issuedAt: string;
    readonly storefrontAppId: string;
  }) => Effect.Effect<
    Option.Option<GuestSessionRecord & { readonly guestSessionId: string }>,
    ScopedRoutineInvocationError
  >;
  /** `none`: this Tenant, company and Storefront hold no session with that identity. */
  readonly read: (input: {
    readonly guestSessionId: string;
    readonly storefrontAppId: string;
  }) => Effect.Effect<Option.Option<GuestSessionRecord>, ScopedRoutineInvocationError>;
  /** `none`: this Tenant and company hold no session with that identity. */
  readonly revoke: (input: {
    readonly actionInvocationId: string;
    readonly actorPrincipalId: string;
    readonly guestSessionId: string;
    readonly revokedAt: string;
  }) => Effect.Effect<
    Option.Option<{ readonly outcome: 'ALREADY_REVOKED' | 'REVOKED'; readonly revision: number }>,
    ScopedRoutineInvocationError
  >;
}

export const guestSessionPersistenceForTransaction = (
  transaction: ProfileScopedRoutineInvoker,
): GuestSessionPersistence => ({
  issue: ({ actionInvocationId, actorPrincipalId, expiresAt, issuedAt, storefrontAppId }) =>
    transaction.invoke(issueRoutine, [storefrontAppId, issuedAt, expiresAt, actionInvocationId, actorPrincipalId]).pipe(
      Effect.map(([row]) =>
        Option.map(Option.fromUndefinedOr(row), (record) => ({
          ...recordOf(record, false),
          guestSessionId: record.guest_session_id,
        })),
      ),
    ),
  read: ({ guestSessionId, storefrontAppId }) =>
    transaction
      .invoke(readRoutine, [storefrontAppId, guestSessionId])
      .pipe(
        Effect.map(([row]) => Option.map(Option.fromUndefinedOr(row), (record) => recordOf(record, record.revoked))),
      ),
  revoke: ({ actionInvocationId, actorPrincipalId, guestSessionId, revokedAt }) =>
    transaction
      .invoke(revokeRoutine, [guestSessionId, revokedAt, actionInvocationId, actorPrincipalId])
      .pipe(Effect.map(([row]) => Option.fromUndefinedOr(row))),
});

/** Owner services of the Guest session Actions: the session routines bound to the Action's scoped transaction. */
export const guestSessionActionServicesForTransaction = (transaction: ProfileScopedRoutineInvoker) =>
  Effect.succeed({ sessions: guestSessionPersistenceForTransaction(transaction) });
