import { defineRelations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { portalAuthAuditEvent } from '../audit/audit-tables.ts';

/** The Commerce portal owns this schema and migration history independently of Core and Staff. */
export const COMMERCE_PORTAL_AUTH_SCHEMA_NAME = 'commerce_auth';
export const COMMERCE_PORTAL_AUTH_TABLE_INVENTORY = [
  'user',
  'session',
  'account',
  'verification',
  'rateLimit',
  'twoFactor',
  'stepUpChallenge',
  'stepUpChallengeAttempt',
  'recoveryReconciliation',
  'recoveryResetLedger',
  'portalAuthAuditEvent',
  'communicationIssuance',
  'communicationRequestOutbox',
] as const;

/**
 * `drizzle.portal-auth.config.ts` names this module as its schema input, and Drizzle Kit reads a
 * schema through the module's own exports. The schema handle and every table below therefore stay
 * exported even where nothing else imports them: unexporting one hides it from migration
 * generation, and the next generated migration drops the live table.
 */
export const commercePortalAuthSchema = pgSchema(COMMERCE_PORTAL_AUTH_SCHEMA_NAME);

export const user = commercePortalAuthSchema.table(
  'user',
  {
    // Provider controls own status; browser assertions never establish these values.
    banExpires: timestamp('ban_expires', { withTimezone: true }),
    banned: boolean('banned').default(false),
    banReason: text('ban_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    email: text('email').notNull().unique(),
    /**
     * The e-mail route (`DIRECT` or `COMMUNICATIONS`) the enrollment operation that created this account started on (#1681),
     * written by the same hook and insert as `enrollmentOwnerInvocationId`. A replay of that operation never changes route.
     * NULL for every other account and for accounts created before the pin.
     */
    emailRoute: text('email_route'),
    emailVerified: boolean('email_verified').default(false).notNull(),
    /**
     * Which governed owner invocation created this account, written by the realm's own
     * user-creation hook in the very insert that commits the row. Better Auth can commit the
     * account and still lose its answer — a timed-out call, an unusable payload, or a process exit
     * before the Attempt journals the outcome — and an Attempt with no recorded subject has nothing
     * to key the exact provider lookup on, so its reconciliation stays permanently indeterminate
     * and a retried start is refused by the duplicate-email guard. Carrying the invocation on the
     * account row rather than in a table of its own is what makes it unlosable: a separate write
     * after the user transaction committed can fail on its own and leave exactly the account this
     * column exists to recover.
     */
    enrollmentOwnerInvocationId: text('enrollment_owner_invocation_id'),
    id: text('id').primaryKey(),
    image: text('image'),
    name: text('name').notNull(),
    twoFactorEnabled: boolean('two_factor_enabled').default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    /**
     * RETIRED by AD-3 (the OD-4 continuation is a read-only observation): no code of this release reads or writes these three
     * columns. They stay only so an instance of the previous release still runs against this schema during a rolling deploy
     * and after a rollback (Auth migrations run before the new API starts). A later release drops them, once no instance of
     * the previous release runs. Their defaults keep every insert of this release valid.
     */
    verificationPossibleSubmissions: integer('verification_possible_submissions'),
    verificationRefusedSubmissions: integer('verification_refused_submissions').default(0).notNull(),
    verificationSendClaimed: boolean('verification_send_claimed').default(false).notNull(),
  },
  (table) => [
    // One governed invocation may create at most one account. The index is partial because every
    // account created outside enrollment answers NULL here, and NULLs must stay uncontended.
    uniqueIndex('commerce_auth_user_enrollment_owner_invocation_uk')
      .on(table.enrollmentOwnerInvocationId)
      .where(sql`${table.enrollmentOwnerInvocationId} is not null`),
  ],
);

export const session = commercePortalAuthSchema.table(
  'session',
  {
    /**
     * The last primary or step-up authentication on this session. Better Auth owns the insert at
     * sign-in and knows nothing of this column, so a row it wrote answers NULL and every reader
     * falls back to `created_at` — which for such a row *is* the authentication time. The owner's
     * identifier rotation deliberately carries `created_at` forward so the absolute session
     * lifetime survives a rotation, so a completed step-up stamps this column instead: without it
     * a session older than the freshness window could never become fresh again.
     */
    authenticatedAt: timestamp('authenticated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    id: text('id').primaryKey(),
    ipAddress: text('ip_address'),
    // This private token is never returned in a session reference.
    token: text('token').notNull().unique(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (table) => [index('commerce_auth_session_user_id_idx').on(table.userId)],
);

export const account = commercePortalAuthSchema.table(
  'account',
  {
    accessToken: text('access_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    accountId: text('account_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    id: text('id').primaryKey(),
    idToken: text('id_token'),
    // Nullable until no Better Auth 1.7.2 writer remains; 1.7.3+ no longer writes it. Drop it and
    // its index in that later contraction release.
    issuer: text('issuer'),
    password: text('password'),
    providerId: text('provider_id').notNull(),
    refreshToken: text('refresh_token'),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (table) => [
    uniqueIndex('commerce_auth_account_issuer_account_id_uk').on(table.issuer, table.accountId),
    uniqueIndex('commerce_auth_account_provider_id_account_id_uk').on(table.providerId, table.accountId),
    index('commerce_auth_account_user_id_idx').on(table.userId),
  ],
);

export const verification = commercePortalAuthSchema.table(
  'verification',
  {
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    value: text('value').notNull(),
  },
  (table) => [index('commerce_auth_verification_identifier_idx').on(table.identifier)],
);

/** Better Auth stores rate-limit timestamps as epoch milliseconds. bigint avoids 2038 overflow. */
export const rateLimit = commercePortalAuthSchema.table('rate_limit', {
  count: bigint('count', { mode: 'number' }).notNull(),
  // Better Auth supplies an identifier for every adapter model, including rate-limit rows.
  id: text('id')
    .notNull()
    .unique()
    .default(sql`gen_random_uuid()::text`),
  key: text('key').primaryKey(),
  lastRequest: bigint('last_request', { mode: 'number' }).notNull(),
});

/** Better Auth's two-factor plugin owns these fields and their optional/default semantics. */
export const twoFactor = commercePortalAuthSchema.table(
  'two_factor',
  {
    backupCodes: text('backup_codes').notNull(),
    failedVerificationCount: integer('failed_verification_count').default(0),
    id: text('id').primaryKey(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    secret: text('secret').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    verified: boolean('verified').default(true),
  },
  (table) => [
    index('commerce_auth_two_factor_secret_idx').on(table.secret),
    index('commerce_auth_two_factor_user_id_idx').on(table.userId),
  ],
);

/** Step-up challenges store only a digest of the public challenge identifier. */
export const stepUpChallenge = commercePortalAuthSchema.table(
  'step_up_challenge',
  {
    attemptsRemaining: smallint('attempts_remaining').notNull(),
    challengeIdHash: text('challenge_id_hash').primaryKey(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    providerSubjectId: text('provider_subject_id').notNull(),
    sessionId: text('session_id').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('commerce_auth_step_up_challenge_expires_at_idx').on(table.expiresAt)],
);

/** A reservation makes each attempt one-use and lets outages refund exactly one budget slot. */
export const stepUpChallengeAttempt = commercePortalAuthSchema.table(
  'step_up_challenge_attempt',
  {
    challengeIdHash: text('challenge_id_hash')
      .notNull()
      .references(() => stepUpChallenge.challengeIdHash, { onDelete: 'cascade' }),
    providerSubjectId: text('provider_subject_id').notNull(),
    reservationId: text('reservation_id').primaryKey(),
    reservedAt: timestamp('reserved_at', { withTimezone: true }).defaultNow().notNull(),
    sessionId: text('session_id').notNull(),
  },
  (table) => [index('commerce_auth_step_up_attempt_challenge_id_hash_idx').on(table.challengeIdHash)],
);

/**
 * A support-visible, append-mostly audit of detected recovery evidence conflicts. Recording a row
 * here is the only effect detection ever has: it never updates `user`, `session` or `account`, and
 * it never grants access. `providerSubjectId` is unconstrained text (no FK to `user.id`), matching
 * `stepUpChallenge.providerSubjectId` — the whole point of this table is that the subject may no
 * longer name any account row at all (`TOKEN_SUBJECT_STALE`).
 */
export const recoveryReconciliation = commercePortalAuthSchema.table(
  'recovery_reconciliation',
  {
    conflictClass: text('conflict_class').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    // The account that currently owns the identifier, when one does; null names no current owner.
    currentProviderSubjectId: text('current_provider_subject_id'),
    email: text('email').notNull(),
    id: text('id').primaryKey(),
    operation: text('operation').notNull(),
    providerSubjectId: text('provider_subject_id').notNull(),
  },
  (table) => [
    index('commerce_auth_recovery_reconciliation_email_idx').on(table.email),
    uniqueIndex('commerce_auth_recovery_reconciliation_dedupe_uk').on(
      table.operation,
      table.providerSubjectId,
      table.email,
      table.conflictClass,
    ),
  ],
);

/**
 * Commerce-owned issuance-time evidence for password-reset requests, kept out of Better Auth's
 * shared `verification` table so this vertical can own its own keys.
 *
 * `tokenDigest` is the primary key: one row per live token. Until one of them completes a reset,
 * every unexpired reset token Better Auth issued stays valid, so keying by identifier would let a
 * second request overwrite the first token's binding and leave that still-acceptable token with no
 * ledger row to reconcile against.
 * `identifierDigest` is indexed rather than unique for the same reason. Re-registering the *same*
 * token upserts its own row, which keeps a retried issuance idempotent. A terminal row — `expired`
 * by the sweep or by a reset completed with another link, `consumed` by a successful reset —
 * clears `providerSubjectId` and `email`, retaining only that it existed.
 *
 * `dispatched` is the one non-terminal state that is not `pending`: the row was claimed in its own
 * transaction immediately before the provider was asked to spend the token, and the provider's
 * answer never arrived (or arrived after the completion evidence was refused). It keeps its
 * binding, because that binding is the only thing a support operator has to work out whether the
 * password actually changed; `dispatchedAt` says when the claim was taken.
 */
export const recoveryResetLedger = commercePortalAuthSchema.table(
  'recovery_reset_ledger',
  {
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    email: text('email'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    identifierDigest: text('identifier_digest').notNull(),
    providerSubjectId: text('provider_subject_id'),
    state: text('state').notNull().default('pending'),
    tokenDigest: text('token_digest').primaryKey(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('commerce_auth_recovery_reset_ledger_identifier_digest_idx').on(table.identifierDigest),
    index('commerce_auth_recovery_reset_ledger_state_expires_at_idx').on(table.state, table.expiresAt),
  ],
);

/**
 * One Auth issuance that is routed through Communications (#1406, D2): the safe facts Auth tells Communications, Auth's own
 * settlement of it, and its PROTECTED VALUE. `protectedValue` is the original address, the secret (link or one-time code) and
 * the ledger token, sealed (AES-256-GCM) under a key derived from the realm secret and bound to this issuance, so no other
 * row, process or owner can open it and any Auth process can complete its owner-rendered slot while it is Current. It is
 * cleared the moment the issuance stops being usable: settled, superseded, decided not to be sent, or expired.
 */
export const communicationIssuance = commercePortalAuthSchema.table(
  'communication_issuance',
  {
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    enrollmentOwnerInvocationId: text('enrollment_owner_invocation_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    flow: text('flow').notNull(),
    issuanceRef: text('issuance_ref').primaryKey(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    protectedValue: text('protected_value'),
    providerSubjectId: text('provider_subject_id').notNull(),
    /**
     * Per decided intent, the template content digest its first protected release served: every later release of that intent
     * must serve the same content. Keyed by intent because one request may be decided into more than one PENDING_HANDOFF
     * intent (Communications' catalog decides that, not Auth), each with a template of its own.
     */
    releasedContentDigests: jsonb('released_content_digests').$type<Readonly<Record<string, string>>>(),
    settledState: text('settled_state'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('commerce_auth_communication_issuance_subject_idx').on(table.flow, table.providerSubjectId),
    index('commerce_auth_communication_issuance_expires_at_idx').on(table.expiresAt),
  ],
);

/**
 * The Auth-local outbox of Communication Requests (#1406, D1). A row is written in the SAME transaction as the issuance it
 * belongs to, so an issuance that rolls back leaves no request, and a committed one always has its request. `request` is the
 * encoded, secret-free Communication Request exactly as the published contract decodes it. The relay claims a due row under
 * a lease, submits it at least once and records the decision Communications returned (identities and closed codes only);
 * a lost lease, a crash or a lost answer leaves the row due again, and Communications' own idempotency answers the replay.
 */
export const communicationRequestOutbox = commercePortalAuthSchema.table(
  'communication_request_outbox',
  {
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    issuanceRef: text('issuance_ref')
      .primaryKey()
      .references(() => communicationIssuance.issuanceRef),
    lastFailure: text('last_failure'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    leaseOwner: text('lease_owner'),
    outcome: text('outcome'),
    request: text('request').notNull(),
    state: text('state').notNull().default('PENDING'),
    /**
     * The exact body the module's source worker FIRST submitted to Communications for this request (T3-17, #1752): `request`
     * plus the Privacy references of its first bind, in the published contract's JSON form. Every redelivery resubmits it, so
     * Communications replays its stored decision instead of answering an already-submitted conflict. Secret-free like
     * `request` (no address, token, link or code). Absent until the first submission, and on every row relayed before it.
     */
    submittedRequest: text('submitted_request'),
    tenantId: text('tenant_id').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('commerce_auth_communication_request_outbox_due_idx').on(table.state, table.availableAt)],
);

export const commercePortalAuthDatabaseSchema = {
  account,
  rateLimit,
  recoveryReconciliation,
  recoveryResetLedger,
  session,
  stepUpChallenge,
  stepUpChallengeAttempt,
  twoFactor,
  user,
  verification,
} as const;

export const commercePortalAuthRelations = defineRelations(commercePortalAuthDatabaseSchema, (r) => ({
  account: {
    user: r.one.user({
      from: r.account.userId,
      optional: false,
      to: r.user.id,
    }),
  },
  session: {
    user: r.one.user({
      from: r.session.userId,
      optional: false,
      to: r.user.id,
    }),
  },
  stepUpChallenge: {
    attempts: r.many.stepUpChallengeAttempt(),
  },
  stepUpChallengeAttempt: {
    challenge: r.one.stepUpChallenge({
      from: r.stepUpChallengeAttempt.challengeIdHash,
      optional: false,
      to: r.stepUpChallenge.challengeIdHash,
    }),
  },
  twoFactor: {
    user: r.one.user({
      from: r.twoFactor.userId,
      optional: false,
      to: r.user.id,
    }),
  },
  user: {
    accounts: r.many.account(),
    sessions: r.many.session(),
  },
}));

/** Drizzle tables used by the Better Auth adapter; no Core or customer tables belong here. */
export const COMMERCE_PORTAL_AUTH_TABLES = [
  user,
  session,
  account,
  verification,
  rateLimit,
  twoFactor,
  stepUpChallenge,
  stepUpChallengeAttempt,
  recoveryReconciliation,
  recoveryResetLedger,
  portalAuthAuditEvent,
  communicationIssuance,
  communicationRequestOutbox,
] as const;
