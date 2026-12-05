import { isSqlError } from 'effect/sql/SqlError';
import { and, desc, eq, gt, inArray, like, lt, sql } from 'drizzle-orm';
import { Cause, Context, DateTime, Effect, Exit, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { CommerceAuthSha256 } from '../sha256.ts';

import { CommercePortalAuthProviderSubjectIdSchema } from '../../../api/portal-auth/provider/recovery/contracts.ts';
import type {
  CommercePortalAuthEmailVerificationTokenRegistration,
  CommercePortalAuthRecoveryReconciliationConflictClass,
} from '../../../api/portal-auth/provider/recovery/contracts.ts';
import { withCause } from '../../../api/portal-auth/problems-support.ts';
import {
  OTP_CODE_PATTERN,
  otpStorageIdentifierOf,
  storedOneTimeCodeOf,
} from '../../../api/portal-auth/provider/better-auth-two-factor.ts';
import { withSafeCause } from '../../../api/portal-auth/provider/safe-failure.ts';
import { normalizeCommercePortalAuthEmail } from '../email-normalization.ts';
import type { CommercePortalAuthRecoveryRateLimitRule } from '../../../api/portal-auth/rate-limit-service.ts';
import { CommercePortalAuthRecoveryUnavailable } from '../../../api/portal-auth/provider/recovery/unavailable.ts';
import { CommercePortalAuthRecoveryStoreService } from '../../../api/portal-auth/provider/recovery/store-service.ts';
import type {
  CommercePortalAuthIssuanceLedgerState,
  CommercePortalAuthOtpChallenge,
  CommercePortalAuthOtpChallengeKey,
  CommercePortalAuthRecoveryLedgerBinding,
  CommercePortalAuthRecoveryResetClaim,
  CommercePortalAuthRecoveryStore,
} from '../../../api/portal-auth/provider/recovery/store-service.ts';
import { COMMERCE_PORTAL_AUTH_POLICY } from '../../../api/portal-auth/provider/config.ts';
import type { CommercePortalAuthAuditEvent } from '../audit/audit-contracts.ts';
import type { CommercePortalAuthDatabaseTransaction } from '../audit/audit-transaction.ts';
import { writeCommercePortalAuthAuditRow } from '../audit/audit-transaction.ts';
import { CommercePortalAuthAuditUnavailable } from '../audit/audit-unavailable.ts';
import { CommercePortalAuthDatabase } from './portal-auth-database.ts';
import type { CommercePortalAuthDatabaseExecutor } from './portal-auth-database-types.ts';
import { rateLimit, recoveryReconciliation, recoveryResetLedger, user, verification } from './portal-auth-tables.ts';

const EMAIL_VERIFICATION_IDENTIFIER_PREFIX = 'commerce-email-verification:';
const EMAIL_VERIFICATION_RESERVATION_IDENTIFIER_PREFIX = 'commerce-email-verification-pending:';
const RESET_LEDGER_STATE_PENDING = 'pending';
const RESET_LEDGER_STATE_EXPIRED = 'expired';
const RESET_LEDGER_STATE_CONSUMED = 'consumed';
/** Claimed for one provider dispatch whose outcome this realm has not learned. */
const RESET_LEDGER_STATE_DISPATCHED = 'dispatched';
const RESET_LEDGER_SWEEP_OPERATION = 'recovery-reset-ledger-sweep';
/** A sweep touches at most this many stale rows per call: bounded work, never a table scan. */
const RESET_LEDGER_SWEEP_BATCH_SIZE = 100;
/** Same operation label as `recovery/reconciliation.ts`, so sweep and service rows dedupe together. */
const RESET_LEDGER_RECONCILIATION_OPERATION = 'reset-password';
const RESET_LEDGER_SWEEP_ROW_OPERATION = 'recovery-reset-ledger-sweep-row';
/**
 * How long a claimed row may keep the binding a lost dispatch left behind. A claim older than the
 * reset token's whole lifetime belongs to a submission nobody is coming back for.
 */
const RESET_LEDGER_DISPATCH_WINDOW_SECONDS = COMMERCE_PORTAL_AUTH_POLICY.password.resetTokenExpiresInSeconds;
const verificationLedgerEmail = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(3), Schema.isMaxLength(320));
const VerificationLedgerRecordSchema = Schema.Struct({
  email: verificationLedgerEmail,
  providerSubjectId: CommercePortalAuthProviderSubjectIdSchema,
});
type VerificationLedgerRecord = typeof VerificationLedgerRecordSchema.Type;

const base64UrlOf = (bytes: Uint8Array): string =>
  btoa(String.fromCodePoint(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');

const unavailable = (operation: string, cause: unknown): CommercePortalAuthRecoveryUnavailable =>
  withCause(
    new CommercePortalAuthRecoveryUnavailable({
      operation,
      reason: `Commerce portal authentication ${operation} could not complete`,
    }),
    cause,
  );

/**
 * The unavailable of a path that handles a live secret (a one-time code, its challenge, a token): the failure is replaced by its
 * safe kind, so no statement, parameter or echoed value can reach a log, an error `cause` or an Effect Cause.
 */
const unavailableSafe = (operation: string, cause: unknown): CommercePortalAuthRecoveryUnavailable =>
  withSafeCause(
    new CommercePortalAuthRecoveryUnavailable({
      operation,
      reason: `Commerce portal authentication ${operation} could not complete`,
    }),
    cause,
  );

/**
 * A refused audit insert and a refused ledger write are the same outage to a caller — PostgreSQL
 * rolls the one transaction back either way — but the operation name keeps them apart in a log.
 */
const mutationFailure = (operation: string, cause: unknown): CommercePortalAuthRecoveryUnavailable =>
  Schema.is(CommercePortalAuthAuditUnavailable)(cause)
    ? unavailable(`${operation}-audit`, cause)
    : unavailable(operation, cause);

class VerificationSettlementDiagnostics extends Context.Service<
  VerificationSettlementDiagnostics,
  Redacted.Redacted<{
    readonly bodyExit: Option.Option<Exit.Exit<unknown, unknown>>;
    readonly originalCause: Cause.Cause<unknown>;
    readonly settlementCause: Cause.Cause<unknown>;
  }>
>()(
  '@app/commerce-customer-context/portal-auth/persistence/portal-auth-recovery-store/VerificationSettlementDiagnostics',
) {}

const digestBytes = (digest: CommerceAuthSha256['Service'], value: string, operation: string) =>
  digest.hash(value).pipe(Effect.mapError((cause) => unavailableSafe(operation, cause)));

/** Unexpected failure dominates operational availability; retain every original phase privately. */
const verificationSettlementCause = (
  settlementCause: Cause.Cause<unknown>,
  bodyExit: Option.Option<Exit.Exit<unknown, unknown>>,
): Cause.Cause<CommercePortalAuthRecoveryUnavailable> => {
  const recordedBodyExit = Option.getOrUndefined(bodyExit);
  const bodyCause =
    recordedBodyExit !== undefined && Exit.isFailure(recordedBodyExit) ? recordedBodyExit.cause : Cause.empty;
  // When settlement also defects, Effect promotes the body's typed failure to a defect. The captured
  // body cause already carries that failure in its own channel, so drop only that exact promoted copy.
  const bodyFailures = new Set<unknown>();
  for (const reason of bodyCause.reasons) {
    if (Cause.isFailReason(reason)) {
      bodyFailures.add(reason.error);
    }
  }
  const settlementOnlyCause = Cause.fromReasons(
    settlementCause.reasons.filter((reason) => !(Cause.isDieReason(reason) && bodyFailures.has(reason.defect))),
  );
  const originalCause = Cause.combine(settlementOnlyCause, bodyCause);
  const unexpectedBody = bodyCause.reasons.some(
    (reason) => Cause.isDieReason(reason) || Cause.isInterruptReason(reason),
  );
  const unexpectedSettlement = settlementOnlyCause.reasons.some(
    (reason) => Cause.isInterruptReason(reason) || (Cause.isDieReason(reason) && !isSqlError(reason.defect)),
  );
  const diagnostic = { bodyExit, originalCause, settlementCause };
  if (unexpectedBody || unexpectedSettlement) {
    // A declared Fail would make handler/framework error mappers discard its unexpected siblings.
    // Keep the original defects/cancellation outward, with all typed diagnostics privately retained.
    const unexpectedReasons = originalCause.reasons.filter(
      (reason): reason is Cause.Die | Cause.Interrupt => !Cause.isFailReason(reason),
    );
    return Cause.annotate(
      Cause.fromReasons<never>(unexpectedReasons),
      Context.make(VerificationSettlementDiagnostics, Redacted.make(diagnostic)),
    );
  }
  return Cause.fromReasons(
    originalCause.reasons.map((reason) => {
      if (Cause.isDieReason(reason) && isSqlError(reason.defect)) {
        return Cause.makeFailReason(unavailable('verification-token-consume', diagnostic));
      }
      if (Cause.isFailReason(reason)) {
        return Cause.makeFailReason(
          Schema.is(CommercePortalAuthRecoveryUnavailable)(reason.error)
            ? reason.error
            : mutationFailure('verification-token-consume', reason.error),
        );
      }
      return reason;
    }),
  );
};

const sweepAgedDispatchedRowUnavailable = (cause: unknown): CommercePortalAuthRecoveryUnavailable =>
  unavailable(RESET_LEDGER_SWEEP_ROW_OPERATION, cause);

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const encodeVerificationLedgerRecord = (input: {
  readonly email: string;
  readonly providerSubjectId: string;
}): string => {
  const email = normalizeCommercePortalAuthEmail(input.email);
  return `${input.providerSubjectId.length}:${input.providerSubjectId}${email.length}:${email}`;
};

const readLengthPrefix = (
  value: string,
  start: number,
): Option.Option<{ readonly length: number; readonly valueStart: number }> => {
  const separator = value.indexOf(':', start);
  if (separator === -1) {
    return Option.none();
  }
  const length = Number(value.slice(start, separator));
  if (!Number.isSafeInteger(length) || length < 0) {
    return Option.none();
  }
  return Option.some({ length, valueStart: separator + 1 });
};

const decodeVerificationLedgerRecord = (value: string): Option.Option<VerificationLedgerRecord> => {
  const subjectPrefix = readLengthPrefix(value, 0);
  if (Option.isNone(subjectPrefix)) {
    return Option.none();
  }
  const subjectEnd = subjectPrefix.value.valueStart + subjectPrefix.value.length;
  if (subjectEnd > value.length) {
    return Option.none();
  }
  const emailPrefix = readLengthPrefix(value, subjectEnd);
  if (Option.isNone(emailPrefix)) {
    return Option.none();
  }
  const emailEnd = emailPrefix.value.valueStart + emailPrefix.value.length;
  if (emailEnd !== value.length) {
    return Option.none();
  }
  const decoded = Schema.decodeOption(VerificationLedgerRecordSchema)({
    email: value.slice(emailPrefix.value.valueStart, emailEnd),
    providerSubjectId: value.slice(subjectPrefix.value.valueStart, subjectEnd),
  });
  return Option.isSome(decoded) && decoded.value.email === normalizeCommercePortalAuthEmail(decoded.value.email)
    ? decoded
    : Option.none();
};

const emailVerificationIdentifier = (digest: string): string => `${EMAIL_VERIFICATION_IDENTIFIER_PREFIX}${digest}`;

const emailVerificationReservationIdentifier = (digest: string): string =>
  `${EMAIL_VERIFICATION_RESERVATION_IDENTIFIER_PREFIX}${digest}`;

const digestText = (digest: CommerceAuthSha256['Service'], value: string, operation: string) =>
  digestBytes(digest, value, operation).pipe(Effect.map(bytesToHex));

const digestToken = (digest: CommerceAuthSha256['Service'], token: Redacted.Redacted, operation: string) =>
  digestText(digest, Redacted.value(token), operation);

/**
 * Whether two secrets are the same, compared as their SHA-256 digests: the comparison never branches on where the secrets first
 * differ, so its timing says nothing about a secret a caller does not already hold.
 */
const sameSecret = (digest: CommerceAuthSha256['Service'], left: string, right: string) =>
  Effect.all([digestText(digest, left, 'otp-compare-hash'), digestText(digest, right, 'otp-compare-hash')], {
    concurrency: 1,
  }).pipe(Effect.map(([first, second]) => first === second));

const epochMillis = (value: Date): number => {
  const date = DateTime.make(value);
  return Option.isSome(date) ? DateTime.toEpochMillis(date.value) : Number.NaN;
};

/** Every writer of `recovery_reconciliation` goes through here so they all dedupe on the same index. */
const insertRecoveryReconciliationRow = (
  executor: CommercePortalAuthDatabaseExecutor | CommercePortalAuthDatabaseTransaction,
  input: {
    readonly conflictClass: CommercePortalAuthRecoveryReconciliationConflictClass;
    readonly createdAt: Date;
    readonly currentProviderSubjectId: Option.Option<string>;
    readonly email: string;
    readonly id: string;
    readonly operation: string;
    readonly providerSubjectId: string;
  },
) =>
  executor
    .insert(recoveryReconciliation)
    .values({
      conflictClass: input.conflictClass,
      createdAt: input.createdAt,
      currentProviderSubjectId: Option.getOrNull(input.currentProviderSubjectId),
      email: normalizeCommercePortalAuthEmail(input.email),
      id: input.id,
      operation: input.operation,
      providerSubjectId: input.providerSubjectId,
    })
    // Target the dedupe unique index, not the primary key: `id` is a fresh UUID on every call and
    // never conflicts, so targeting it would let a repeated detection raise an unhandled
    // unique-violation on `commerce_auth_recovery_reconciliation_dedupe_uk` instead of silently
    // no-op'ing.
    .onConflictDoNothing({
      target: [
        recoveryReconciliation.operation,
        recoveryReconciliation.providerSubjectId,
        recoveryReconciliation.email,
        recoveryReconciliation.conflictClass,
      ],
    });

const MILLISECONDS_PER_SECOND = 1000;
const RATE_LIMIT_SWEEP_OPERATION = 'recovery-rate-limit-sweep';
/** A row older than the longest configured rule is spent for every rule, so the sweep is safe. */
const RATE_LIMIT_RETENTION_MILLISECONDS =
  Math.max(...Object.values(COMMERCE_PORTAL_AUTH_POLICY.rateLimit).map(({ windowSeconds }) => windowSeconds)) *
  MILLISECONDS_PER_SECOND;

/**
 * The verification table is already provider-owned Better Auth state. The recovery ledger stores
 * only a token digest and the immutable provider user id plus normalized issued email; atomic
 * consume and email verification happen in one database transaction, so a deleted/recreated user
 * or changed email can never inherit the token.
 */
export const makeCommercePortalAuthRecoveryStore = Effect.fn('CommercePortalAuthRecoveryStore.make')(
  function* makeCommercePortalAuthRecoveryStoreEffect(
    database: CommercePortalAuthDatabaseExecutor,
  ): Effect.fn.Return<CommercePortalAuthRecoveryStore, never, SecureRandom.SecureRandom | CommerceAuthSha256> {
    const crypto = yield* SecureRandom.SecureRandom;
    const digestService = yield* CommerceAuthSha256;

    const registerEmailVerificationToken = Effect.fn('CommercePortalAuthRecoveryStore.registerEmailVerificationToken')(
      function* registerEmailVerificationTokenEffect(
        input: CommercePortalAuthEmailVerificationTokenRegistration & { readonly expiresAt: Date },
      ): Effect.fn.Return<boolean, CommercePortalAuthRecoveryUnavailable> {
        const now = yield* DateTime.nowAsDate;
        const [digest, verificationId] = yield* Effect.all(
          [digestToken(digestService, input.token, 'verification-token-hash'), Effect.suspend(() => crypto.uuidV4())],
          { concurrency: 1 },
        );
        const identifier = emailVerificationIdentifier(digest);
        const reservationDigest = yield* digestText(
          digestService,
          normalizeCommercePortalAuthEmail(input.email),
          'verification-reservation-hash',
        );
        const reservationIdentifier = emailVerificationReservationIdentifier(reservationDigest);
        return yield* database
          .transaction(
            Effect.fn('CommercePortalAuthRecoveryStore.registerEmailVerificationToken.transaction')(
              function* registerTransaction(transaction) {
                const reservations = yield* transaction
                  .select({ expiresAt: verification.expiresAt, providerSubjectId: verification.value })
                  .from(verification)
                  .where(eq(verification.identifier, reservationIdentifier))
                  .limit(1)
                  .for('update');
                const [reservation] = reservations;
                if (reservation !== undefined) {
                  const reservationExpiry = epochMillis(reservation.expiresAt);
                  const nowMillis = epochMillis(now);
                  if (
                    !Number.isFinite(reservationExpiry) ||
                    !Number.isFinite(nowMillis) ||
                    reservationExpiry <= nowMillis ||
                    reservation.providerSubjectId !== input.providerSubjectId
                  ) {
                    if (reservationExpiry <= nowMillis || !Number.isFinite(reservationExpiry)) {
                      yield* transaction.delete(verification).where(eq(verification.identifier, reservationIdentifier));
                    }
                    return false;
                  }
                  yield* transaction.delete(verification).where(eq(verification.identifier, reservationIdentifier));
                }
                // Better Auth invokes this callback inside its sign-up transaction. The exact committed
                // subject/email binding is therefore validated by consume's atomic user update.
                const existingTokens = yield* transaction
                  .select({ id: verification.id, value: verification.value })
                  .from(verification)
                  .where(like(verification.identifier, `${EMAIL_VERIFICATION_IDENTIFIER_PREFIX}%`));
                const existingTokenIds = existingTokens.flatMap((existingToken) => {
                  const existingRecord = decodeVerificationLedgerRecord(existingToken.value);
                  return Option.isSome(existingRecord) &&
                    existingRecord.value.providerSubjectId === input.providerSubjectId
                    ? [existingToken.id]
                    : [];
                });
                if (existingTokenIds.length > 0) {
                  yield* transaction.delete(verification).where(inArray(verification.id, existingTokenIds));
                }
                yield* transaction.insert(verification).values({
                  createdAt: now,
                  expiresAt: input.expiresAt,
                  id: verificationId,
                  identifier,
                  updatedAt: now,
                  value: encodeVerificationLedgerRecord(input),
                });
                return true;
              },
            ),
          )
          .pipe(Effect.mapError((cause) => unavailable('verification-token-register', cause)));
      },
    );

    const countVerificationSubmission = (providerSubjectId: string, change: 1 | -1) =>
      database
        .update(user)
        // NULL + 1 stays NULL: an account with no record never gains one
        .set({ verificationPossibleSubmissions: sql`${user.verificationPossibleSubmissions} + ${change}` })
        .where(eq(user.id, providerSubjectId))
        .pipe(
          Effect.asVoid,
          Effect.mapError((cause) => unavailable('verification-submission-record', cause)),
        );
    const recordVerificationSubmission: CommercePortalAuthRecoveryStore['recordVerificationSubmission'] = (input) =>
      countVerificationSubmission(input.providerSubjectId, 1);
    const withdrawVerificationSubmission: CommercePortalAuthRecoveryStore['withdrawVerificationSubmission'] = (input) =>
      countVerificationSubmission(input.providerSubjectId, -1);
    const recordVerificationRefusal: CommercePortalAuthRecoveryStore['recordVerificationRefusal'] = (input) =>
      database
        .update(user)
        .set({ verificationRefusedSubmissions: sql`${user.verificationRefusedSubmissions} + 1` })
        .where(eq(user.id, input.providerSubjectId))
        .pipe(
          Effect.asVoid,
          Effect.mapError((cause) => unavailable('verification-refusal-record', cause)),
        );

    const reserveEmailVerificationSubject = Effect.fn(
      'CommercePortalAuthRecoveryStore.reserveEmailVerificationSubject',
    )(function* reserveEmailVerificationSubjectEffect(input: {
      readonly email: string;
      readonly providerSubjectId: string;
    }): Effect.fn.Return<boolean, CommercePortalAuthRecoveryUnavailable> {
      const now = yield* DateTime.nowAsDate;
      const emailDigest = yield* digestText(
        digestService,
        normalizeCommercePortalAuthEmail(input.email),
        'verification-reservation-hash',
      );
      const identifier = emailVerificationReservationIdentifier(emailDigest);
      const reservationId = yield* crypto.uuidV4();
      const expiresAt = DateTime.toDate(
        DateTime.add(DateTime.makeUnsafe(now), {
          seconds: COMMERCE_PORTAL_AUTH_POLICY.emailVerification.expiresInSeconds,
        }),
      );
      return yield* database
        .transaction(
          Effect.fn('CommercePortalAuthRecoveryStore.reserveEmailVerificationSubject.transaction')(
            function* reserveTransaction(transaction) {
              yield* transaction.delete(verification).where(eq(verification.identifier, identifier));
              const subjects = yield* transaction
                .select({ id: user.id })
                .from(user)
                .where(
                  and(
                    eq(user.id, input.providerSubjectId),
                    eq(user.email, normalizeCommercePortalAuthEmail(input.email)),
                    eq(user.emailVerified, false),
                  ),
                )
                .limit(1)
                .for('update');
              if (subjects.length === 0) {
                return false;
              }
              yield* transaction.insert(verification).values({
                createdAt: now,
                expiresAt,
                id: reservationId,
                identifier,
                updatedAt: now,
                value: input.providerSubjectId,
              });
              return true;
            },
          ),
        )
        .pipe(Effect.mapError((cause) => unavailable('verification-reservation', cause)));
    });

    /**
     * Consuming the token and writing the verification's completion audit row are one transaction:
     * consuming it *is* what flips `user.emailVerified`, so a flip that commits without its
     * completion row would leave a verified address unevidenced, and a completion row over a token
     * that was never actually spent would be evidence for a verification that never happened. A
     * refused body write cannot commit the flip without the completion row. A failed COMMIT
     * acknowledgement does not prove rollback: the caller receives unavailable and must inspect
     * durable truth before any deliberate recovery. `Option.none` means no eligible token/subject
     * matched; audit/storage failures retain the declared failure channel.
     */
    const consumeEmailVerificationWithAudit = Effect.fn(
      'CommercePortalAuthRecoveryStore.consumeEmailVerificationWithAudit',
    )(function* consumeEmailVerificationWithAuditEffect(input: {
      readonly audit: CommercePortalAuthAuditEvent;
      readonly now: Date;
      readonly token: Redacted.Redacted;
    }): Effect.fn.Return<Option.Option<string>, CommercePortalAuthRecoveryUnavailable> {
      const digest = yield* digestToken(digestService, input.token, 'verification-token-hash');
      const identifier = emailVerificationIdentifier(digest);
      const transactionBody = Effect.fn(
        'CommercePortalAuthRecoveryStore.consumeEmailVerificationWithAudit.transaction',
      )(function* consumeTransaction(transaction: CommercePortalAuthDatabaseTransaction) {
        const rows = yield* transaction
          .select({ expiresAt: verification.expiresAt, id: verification.id, value: verification.value })
          .from(verification)
          .where(eq(verification.identifier, identifier))
          .for('update');
        // A provider token is deterministic in the realm secret and the address, so a
        // re-registered address can leave two ledger rows under one identifier bound to two
        // different subjects. Postgres defines no order across them, so admitting either one
        // would verify an arbitrary subject. Both rows are spent here and neither is
        // admitted: an ambiguous binding is refused, never guessed.
        if (rows.length > 1) {
          yield* transaction.delete(verification).where(eq(verification.identifier, identifier));
          return Option.none<string>();
        }
        const [row] = rows;
        if (
          row === undefined ||
          !Number.isFinite(epochMillis(row.expiresAt)) ||
          epochMillis(row.expiresAt) <= epochMillis(input.now)
        ) {
          if (row !== undefined) {
            yield* transaction.delete(verification).where(eq(verification.id, row.id));
          }
          return Option.none<string>();
        }

        const record = decodeVerificationLedgerRecord(row.value);
        if (Option.isNone(record)) {
          yield* transaction.delete(verification).where(eq(verification.id, row.id));
          return Option.none<string>();
        }

        const updated = yield* transaction
          .update(user)
          .set({ emailVerified: true, updatedAt: input.now })
          .where(
            and(
              eq(user.id, record.value.providerSubjectId),
              eq(user.email, record.value.email),
              eq(user.emailVerified, false),
            ),
          )
          .returning({ id: user.id });
        // A missed update (account deleted or rebound since `detect` read it) keeps the ledger
        // row, so the retry's `detect` still finds the stale binding and records the conflict.
        if (updated.length !== 1) {
          return Option.none<string>();
        }
        yield* transaction.delete(verification).where(eq(verification.id, row.id));
        yield* writeCommercePortalAuthAuditRow(transaction, {
          ...input.audit,
          correlationDigest: digest,
          providerSubjectId: record.value.providerSubjectId,
        });
        return Option.some(record.value.providerSubjectId);
      });
      const bodyExit = yield* Ref.make<
        Option.Option<
          Exit.Exit<
            Effect.Success<ReturnType<typeof transactionBody>>,
            Effect.Error<ReturnType<typeof transactionBody>>
          >
        >
      >(Option.none());
      const captureBodyExit = (
        exit: Exit.Exit<
          Effect.Success<ReturnType<typeof transactionBody>>,
          Effect.Error<ReturnType<typeof transactionBody>>
        >,
      ) => Ref.set(bodyExit, Option.some(exit));
      return yield* Effect.uninterruptibleMask(
        Effect.fn('CommercePortalAuthRecoveryStore.classifyVerificationSettlement')(
          function* classifyVerificationSettlement(
            restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
          ) {
            const settlementExit = yield* Effect.exit(
              restore(
                database.transaction((transaction) =>
                  transactionBody(transaction).pipe(Effect.onExit(captureBodyExit)),
                ),
              ),
            );
            if (Exit.isSuccess(settlementExit)) {
              return settlementExit.value;
            }
            return yield* Effect.failCause(verificationSettlementCause(settlementExit.cause, yield* Ref.get(bodyExit)));
          },
        ),
      );
    });

    /**
     * Housekeeping only: a row untouched for longer than the longest configured window can never
     * deny a request again. A sweep that fails must not deny the request that already paid for its
     * budget, so its cause is reported and the caller continues.
     */
    const sweepSpentRateLimitBudgets = (nowMillis: number) =>
      database
        .delete(rateLimit)
        .where(lt(rateLimit.lastRequest, nowMillis - RATE_LIMIT_RETENTION_MILLISECONDS))
        .pipe(
          Effect.annotateLogs({ operation: RATE_LIMIT_SWEEP_OPERATION }),
          Effect.ignore({ log: true, message: 'Commerce portal recovery rate-limit sweep failed' }),
        );

    /**
     * One guarded upsert decides the whole step, so concurrent requests — in this process or in
     * another replica — cannot all pass the same stale read. `DO UPDATE … WHERE` is the guard: a
     * spent window matches no row, writes nothing and returns nothing, which is the denial. The
     * decision reproduces the semantics Better Auth's database rate-limit storage applied to these
     * same rows: a window older than the rule restarts at one, an unspent window counts up, and a
     * spent window neither counts nor extends itself.
     */
    const consumeRateLimitBudget = Effect.fn('CommercePortalAuthRecoveryStore.consumeRateLimitBudget')(
      function* consumeRateLimitBudgetEffect(input: {
        readonly key: string;
        readonly rule: CommercePortalAuthRecoveryRateLimitRule;
      }): Effect.fn.Return<boolean, CommercePortalAuthRecoveryUnavailable> {
        const nowMillis = DateTime.toEpochMillis(yield* DateTime.now);
        const windowStartMillis = nowMillis - input.rule.windowSeconds * MILLISECONDS_PER_SECOND;
        const granted = yield* database
          .insert(rateLimit)
          .values({ count: 1, key: input.key, lastRequest: nowMillis })
          .onConflictDoUpdate({
            set: {
              count: sql`case when ${rateLimit.lastRequest} <= ${windowStartMillis} then 1 else ${rateLimit.count} + 1 end`,
              lastRequest: nowMillis,
            },
            setWhere: sql`${rateLimit.lastRequest} <= ${windowStartMillis} or ${rateLimit.count} < ${input.rule.max}`,
            target: rateLimit.key,
          })
          .returning({ count: rateLimit.count })
          .pipe(Effect.mapError((cause) => unavailable('recovery-rate-limit', cause)));
        const [spent] = granted;
        if (spent === undefined) {
          return false;
        }
        if (spent.count === 1) {
          // Only an opened or rolled-over window pays for the sweep, the cadence Better Auth used.
          yield* sweepSpentRateLimitBudgets(nowMillis);
        }
        return true;
      },
    );

    /**
     * An aged `dispatched` row is the only evidence of a possibly committed reset, so its
     * `RESET_OUTCOME_INDETERMINATE` conflict row is written before the binding is cleared.
     */
    const sweepAgedDispatchedResetLedgerRow = Effect.fn(
      'CommercePortalAuthRecoveryStore.sweepExpiredResetLedgerRows.row',
    )(function* sweepAgedDispatchedResetLedgerRowEffect(input: {
      readonly now: Date;
      readonly row: {
        readonly email: string | null;
        readonly providerSubjectId: string | null;
        readonly tokenDigest: string;
      };
      readonly transaction: CommercePortalAuthDatabaseTransaction;
    }): Effect.fn.Return<void, CommercePortalAuthRecoveryUnavailable> {
      const { now, row, transaction } = input;
      const expire = () =>
        transaction
          .update(recoveryResetLedger)
          .set({ email: null, providerSubjectId: null, state: RESET_LEDGER_STATE_EXPIRED, updatedAt: now })
          .where(eq(recoveryResetLedger.tokenDigest, row.tokenDigest))
          .pipe(Effect.mapError(sweepAgedDispatchedRowUnavailable));
      if (row.email === null || row.providerSubjectId === null) {
        yield* expire();
        return;
      }
      const email = normalizeCommercePortalAuthEmail(row.email);
      const currentSubjects = yield* transaction
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, email))
        .limit(1)
        .pipe(Effect.mapError(sweepAgedDispatchedRowUnavailable));
      yield* insertRecoveryReconciliationRow(transaction, {
        conflictClass: 'RESET_OUTCOME_INDETERMINATE',
        createdAt: now,
        currentProviderSubjectId: currentSubjects[0] === undefined ? Option.none() : Option.some(currentSubjects[0].id),
        email,
        id: yield* crypto.uuidV4(),
        operation: RESET_LEDGER_RECONCILIATION_OPERATION,
        providerSubjectId: row.providerSubjectId,
      }).pipe(Effect.mapError(sweepAgedDispatchedRowUnavailable));
      yield* expire();
    });

    const sweepAgedDispatchedResetLedgerRowEntry =
      (input: { readonly now: Date; readonly transaction: CommercePortalAuthDatabaseTransaction }) =>
      (row: {
        readonly email: string | null;
        readonly providerSubjectId: string | null;
        readonly tokenDigest: string;
      }) =>
        sweepAgedDispatchedResetLedgerRow({ now: input.now, row, transaction: input.transaction });

    const sweepAgedDispatchedResetLedgerRows = Effect.fn(
      'CommercePortalAuthRecoveryStore.sweepExpiredResetLedgerRows.rows',
    )(function* sweepAgedDispatchedResetLedgerRowsEffect(input: {
      readonly agedDispatched: readonly {
        readonly email: string | null;
        readonly providerSubjectId: string | null;
        readonly tokenDigest: string;
      }[];
      readonly now: Date;
      readonly transaction: CommercePortalAuthDatabaseTransaction;
    }): Effect.fn.Return<void, CommercePortalAuthRecoveryUnavailable> {
      yield* Effect.forEach(
        input.agedDispatched,
        sweepAgedDispatchedResetLedgerRowEntry({ now: input.now, transaction: input.transaction }),
        { concurrency: 1 },
      );
    });

    /**
     * Bounded housekeeping for two ways a row stops being useful but keeps its binding: an expired
     * `pending` row clears with a plain expiry, and an aged `dispatched` row clears through
     * `sweepAgedDispatchedResetLedgerRow`. Touches at most `RESET_LEDGER_SWEEP_BATCH_SIZE` rows per
     * state and never denies the triggering request on failure.
     */
    const sweepExpiredResetLedgerRows = (now: Date) =>
      Effect.gen(function* sweepExpiredResetLedgerRowsEffect() {
        const dispatchedBefore = DateTime.toDate(
          DateTime.add(DateTime.makeUnsafe(now), { seconds: -RESET_LEDGER_DISPATCH_WINDOW_SECONDS }),
        );
        const stalePending = database
          .select({ tokenDigest: recoveryResetLedger.tokenDigest })
          .from(recoveryResetLedger)
          .where(and(eq(recoveryResetLedger.state, RESET_LEDGER_STATE_PENDING), lt(recoveryResetLedger.expiresAt, now)))
          .limit(RESET_LEDGER_SWEEP_BATCH_SIZE);
        yield* database
          .update(recoveryResetLedger)
          .set({ email: null, providerSubjectId: null, state: RESET_LEDGER_STATE_EXPIRED, updatedAt: now })
          .where(inArray(recoveryResetLedger.tokenDigest, stalePending));

        yield* database.transaction(
          Effect.fn('CommercePortalAuthRecoveryStore.sweepExpiredResetLedgerRows.dispatchedTransaction')(
            function* sweepAgedDispatchedTransaction(transaction) {
              const agedDispatched = yield* transaction
                .select({
                  email: recoveryResetLedger.email,
                  providerSubjectId: recoveryResetLedger.providerSubjectId,
                  tokenDigest: recoveryResetLedger.tokenDigest,
                })
                .from(recoveryResetLedger)
                .where(
                  and(
                    eq(recoveryResetLedger.state, RESET_LEDGER_STATE_DISPATCHED),
                    lt(recoveryResetLedger.dispatchedAt, dispatchedBefore),
                  ),
                )
                .limit(RESET_LEDGER_SWEEP_BATCH_SIZE)
                .for('update')
                .pipe(Effect.mapError(sweepAgedDispatchedRowUnavailable));
              yield* sweepAgedDispatchedResetLedgerRows({ agedDispatched, now, transaction });
            },
          ),
        );
      }).pipe(
        Effect.annotateLogs({ operation: RESET_LEDGER_SWEEP_OPERATION }),
        Effect.ignore({ log: true, message: 'Commerce portal recovery reset-ledger sweep failed' }),
      );

    /**
     * Read-only issuance-time evidence: never a reason Better Auth's own reset flow succeeds or
     * fails. One row per live token, keyed by `tokenDigest`: Better Auth keeps every unexpired
     * token it issued acceptable, so a second request for the same address must not overwrite the
     * first token's binding — that token would otherwise reach `resetPassword` with no ledger row
     * and skip reconciliation entirely. Re-registering the *same* token upserts its own row, so a
     * retried issuance stays idempotent, and a terminal row is revived to `pending` in place.
     */
    const registerPasswordResetToken = Effect.fn('CommercePortalAuthRecoveryStore.registerPasswordResetToken')(
      function* registerPasswordResetTokenEffect(input: {
        readonly email: string;
        readonly expiresAt: Date;
        readonly providerSubjectId: string;
        readonly token: Redacted.Redacted;
      }): Effect.fn.Return<boolean, CommercePortalAuthRecoveryUnavailable> {
        const now = yield* DateTime.nowAsDate;
        const email = normalizeCommercePortalAuthEmail(input.email);
        // Independent digests over unrelated inputs (the email vs. the token): safe and worth
        // running concurrently, bounded to the two of them.
        const [identifierDigest, tokenDigest] = yield* Effect.all(
          [
            digestText(digestService, email, 'password-reset-identifier-hash'),
            digestToken(digestService, input.token, 'password-reset-token-hash'),
          ],
          { concurrency: 2 },
        );
        yield* sweepExpiredResetLedgerRows(now);
        return yield* database
          .insert(recoveryResetLedger)
          .values({
            createdAt: now,
            email,
            expiresAt: input.expiresAt,
            identifierDigest,
            providerSubjectId: input.providerSubjectId,
            state: RESET_LEDGER_STATE_PENDING,
            tokenDigest,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            set: {
              email,
              expiresAt: input.expiresAt,
              identifierDigest,
              providerSubjectId: input.providerSubjectId,
              state: RESET_LEDGER_STATE_PENDING,
              updatedAt: now,
            },
            target: recoveryResetLedger.tokenDigest,
          })
          .pipe(
            Effect.as(true),
            Effect.mapError((cause) => unavailable('password-reset-token-register', cause)),
          );
      },
    );

    const peekLedgerByIdentifierPrefix = Effect.fn('CommercePortalAuthRecoveryStore.peekLedgerByIdentifierPrefix')(
      function* peekLedgerByIdentifierPrefixEffect(
        prefix: string,
        token: Redacted.Redacted,
      ): Effect.fn.Return<
        Option.Option<CommercePortalAuthRecoveryLedgerBinding>,
        CommercePortalAuthRecoveryUnavailable
      > {
        const digest = yield* digestToken(digestService, token, 'recovery-ledger-peek-hash');
        const now = yield* DateTime.nowAsDate;
        const identifier = `${prefix}${digest}`;
        // An expired token can no longer verify anything, so it must not be evidence either:
        // admitting one would let a long-dead token open a support reconciliation row on demand.
        // The statement's own clock decides, exactly as the reset ledger's peek does.
        const rows = yield* database
          .select({ expiresAt: verification.expiresAt, value: verification.value })
          .from(verification)
          .where(and(eq(verification.identifier, identifier), gt(verification.expiresAt, now)))
          .pipe(Effect.mapError((cause) => unavailable('recovery-ledger-peek', cause)));
        const decoded = rows.flatMap((row) => {
          const record = decodeVerificationLedgerRecord(row.value);
          return Option.isSome(record) ? [{ ...record.value, expiresAt: row.expiresAt }] : [];
        });
        if (decoded.length === 0) {
          return Option.none();
        }
        const distinct = decoded.filter(
          (record, index) =>
            decoded.findIndex(
              (candidate) =>
                candidate.providerSubjectId === record.providerSubjectId && candidate.email === record.email,
            ) === index,
        );
        if (distinct.length === 1) {
          const [record] = distinct;
          return record === undefined ? Option.none() : Option.some({ ...record, tokenDigest: digest });
        }
        // The raw token text collided across more than one distinct subject/email pairing (Better
        // Auth's verification tokens are deterministic per secret/email/issuance-second, so two
        // registrations within the same second produce byte-identical tokens). Evidence is still
        // resolvable when exactly one candidate names a subject that no longer owns any account:
        // staleness is always the more specific, more urgent fact (see
        // `detectRecoveryReconciliationConflict`), so that candidate is the binding. Anything else
        // (no stale candidate, or more than one) is unresolved evidence: detection reports nothing
        // rather than guessing which candidate applies.
        const existingSubjects = yield* database
          .select({ id: user.id })
          .from(user)
          .where(
            inArray(
              user.id,
              distinct.map((record) => record.providerSubjectId),
            ),
          )
          .pipe(Effect.mapError((cause) => unavailable('recovery-ledger-peek-ambiguous', cause)));
        const existingSubjectIds = new Set(existingSubjects.map((row) => row.id));
        const staleCandidates = distinct.filter((record) => !existingSubjectIds.has(record.providerSubjectId));
        if (staleCandidates.length === 1) {
          const [staleCandidate] = staleCandidates;
          return staleCandidate === undefined ? Option.none() : Option.some({ ...staleCandidate, tokenDigest: digest });
        }
        return Option.none();
      },
    );

    /** Non-destructive: reads the email-verification ledger's issuance-time binding for a token. */
    const peekEmailVerificationLedger = (input: { readonly token: Redacted.Redacted }) =>
      peekLedgerByIdentifierPrefix(EMAIL_VERIFICATION_IDENTIFIER_PREFIX, input.token);

    /**
     * Non-destructive: reads the password-reset ledger's issuance-time binding for a token.
     * Excludes any row that is not `pending` or whose expiry has already passed — a terminal
     * (`expired` by the sweep, `consumed` by a completed reset) row's `providerSubjectId`/`email`
     * were already cleared where they were written, but this filter is what actually keeps the row
     * out of lookups even for the instant between expiry and the next sweep: an expired or already
     * spent row is never returned here regardless of whether it has been swept yet. A `dispatched`
     * row is excluded by the same guard and for the same reason a `consumed` one is: the provider
     * has already been asked to spend that token, so this submission caused no drift to reconcile.
     * `peekDispatchedPasswordResetLedger` is the read that deliberately does see those rows.
     */
    const peekPasswordResetLedger = Effect.fn('CommercePortalAuthRecoveryStore.peekPasswordResetLedger')(
      function* peekPasswordResetLedgerEffect(input: {
        readonly token: Redacted.Redacted;
      }): Effect.fn.Return<
        Option.Option<CommercePortalAuthRecoveryLedgerBinding>,
        CommercePortalAuthRecoveryUnavailable
      > {
        const now = yield* DateTime.nowAsDate;
        const tokenDigest = yield* digestToken(digestService, input.token, 'password-reset-ledger-peek-hash');
        const rows = yield* database
          .select({
            email: recoveryResetLedger.email,
            expiresAt: recoveryResetLedger.expiresAt,
            providerSubjectId: recoveryResetLedger.providerSubjectId,
          })
          .from(recoveryResetLedger)
          .where(
            and(
              eq(recoveryResetLedger.tokenDigest, tokenDigest),
              eq(recoveryResetLedger.state, RESET_LEDGER_STATE_PENDING),
              gt(recoveryResetLedger.expiresAt, now),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => unavailable('password-reset-ledger-peek', cause)));
        const [row] = rows;
        if (row === undefined || row.email === null || row.providerSubjectId === null) {
          return Option.none();
        }
        return Option.some({
          email: row.email,
          expiresAt: row.expiresAt,
          providerSubjectId: row.providerSubjectId,
          tokenDigest,
        });
      },
    );

    /**
     * The claim taken immediately before Better Auth is asked to spend the token, in a transaction
     * of its own so it is durable whatever happens to the provider call next. Better Auth deletes
     * its own token row inside `resetPassword`, so a call that times out after that commit leaves
     * this realm with no way to tell a reset that never started from one that finished. A row left
     * `pending` would make the customer's retry read as a confident `INVALID_TOKEN` rejection; a
     * `dispatched` row is what turns that same retry into a reconciliation a support operator sees.
     * The guard on `pending` makes the claim happen once, and the expiry guard keeps a long-dead
     * token from opening one.
     *
     * The answer is derived from the rows the guarded `UPDATE` actually returned, since two
     * submissions of the same link race here and the loser's zero-row update is a refusal, not a
     * claim.
     */
    const dispatchPasswordResetLedger = Effect.fn('CommercePortalAuthRecoveryStore.dispatchPasswordResetLedger')(
      function* dispatchPasswordResetLedgerEffect(input: {
        readonly token: Redacted.Redacted;
      }): Effect.fn.Return<CommercePortalAuthRecoveryResetClaim, CommercePortalAuthRecoveryUnavailable> {
        const now = yield* DateTime.nowAsDate;
        const tokenDigest = yield* digestToken(digestService, input.token, 'password-reset-ledger-dispatch-hash');
        const claimed = yield* database
          .update(recoveryResetLedger)
          .set({ dispatchedAt: now, state: RESET_LEDGER_STATE_DISPATCHED, updatedAt: now })
          .where(
            and(
              eq(recoveryResetLedger.tokenDigest, tokenDigest),
              eq(recoveryResetLedger.state, RESET_LEDGER_STATE_PENDING),
              gt(recoveryResetLedger.expiresAt, now),
            ),
          )
          .returning({ tokenDigest: recoveryResetLedger.tokenDigest })
          .pipe(Effect.mapError((cause) => unavailable('password-reset-ledger-dispatch', cause)));
        if (claimed.length > 0) {
          return 'claimed';
        }
        const rows = yield* database
          .select({ state: recoveryResetLedger.state })
          .from(recoveryResetLedger)
          .where(eq(recoveryResetLedger.tokenDigest, tokenDigest))
          .limit(1)
          .pipe(Effect.mapError((cause) => unavailable('password-reset-ledger-dispatch-state', cause)));
        return rows[0]?.state === RESET_LEDGER_STATE_DISPATCHED ? 'already-dispatched' : 'not-pending';
      },
    );

    /**
     * The claim, given back, once a rejection proves the token is still spendable. Guarded on
     * `dispatched` so it can never revive a `consumed` or `expired` row, or one someone else has
     * since claimed.
     */
    const releasePasswordResetLedger = Effect.fn('CommercePortalAuthRecoveryStore.releasePasswordResetLedger')(
      function* releasePasswordResetLedgerEffect(input: {
        readonly token: Redacted.Redacted;
      }): Effect.fn.Return<void, CommercePortalAuthRecoveryUnavailable> {
        const now = yield* DateTime.nowAsDate;
        const tokenDigest = yield* digestToken(digestService, input.token, 'password-reset-ledger-release-hash');
        yield* database
          .update(recoveryResetLedger)
          .set({ dispatchedAt: null, state: RESET_LEDGER_STATE_PENDING, updatedAt: now })
          .where(
            and(
              eq(recoveryResetLedger.tokenDigest, tokenDigest),
              eq(recoveryResetLedger.state, RESET_LEDGER_STATE_DISPATCHED),
            ),
          )
          .pipe(Effect.mapError((cause) => unavailable('password-reset-ledger-release', cause)));
      },
    );

    /**
     * The claimed row's binding, read for the one question a lost provider answer leaves open. No
     * expiry filter: the token itself is unusable once it expires, but whether the dispatch that
     * claimed it changed the password is still unknown, and that is what a support operator needs.
     * `consumed` and `expired` rows are excluded by the state guard — both are settled outcomes.
     */
    const peekDispatchedPasswordResetLedger = Effect.fn(
      'CommercePortalAuthRecoveryStore.peekDispatchedPasswordResetLedger',
    )(function* peekDispatchedPasswordResetLedgerEffect(input: {
      readonly token: Redacted.Redacted;
    }): Effect.fn.Return<
      Option.Option<CommercePortalAuthRecoveryLedgerBinding>,
      CommercePortalAuthRecoveryUnavailable
    > {
      const tokenDigest = yield* digestToken(digestService, input.token, 'password-reset-ledger-dispatch-peek-hash');
      const rows = yield* database
        .select({ email: recoveryResetLedger.email, providerSubjectId: recoveryResetLedger.providerSubjectId })
        .from(recoveryResetLedger)
        .where(
          and(
            eq(recoveryResetLedger.tokenDigest, tokenDigest),
            eq(recoveryResetLedger.state, RESET_LEDGER_STATE_DISPATCHED),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => unavailable('password-reset-ledger-dispatch-peek', cause)));
      const [row] = rows;
      if (row === undefined || row.email === null || row.providerSubjectId === null) {
        return Option.none();
      }
      return Option.some({ email: row.email, providerSubjectId: row.providerSubjectId, tokenDigest });
    });

    /**
     * Terminal state for a token Better Auth has already spent, written together with the reset's
     * completion evidence. Without the terminal state the row stays claimed until it expires, so a
     * customer who re-submits the confirmation link they just used would have that spent token
     * reconciled against the account's *current* state — and a legitimate address change or account
     * deletion in between would open a support conflict for a token that changed nothing. Without
     * the audit row in the same transaction the opposite is possible: a password changed behind an
     * audit trail with no row for it. The guard admits `pending` as well as `dispatched` so the
     * happy path is one transition either way.
     */
    const consumePasswordResetLedgerWithAudit = Effect.fn(
      'CommercePortalAuthRecoveryStore.consumePasswordResetLedgerWithAudit',
    )(function* consumePasswordResetLedgerWithAuditEffect(input: {
      readonly audit: CommercePortalAuthAuditEvent;
      readonly token: Redacted.Redacted;
    }): Effect.fn.Return<void, CommercePortalAuthRecoveryUnavailable> {
      const now = yield* DateTime.nowAsDate;
      const tokenDigest = yield* digestToken(digestService, input.token, 'password-reset-ledger-consume-hash');
      yield* database
        .transaction(
          Effect.fn('CommercePortalAuthRecoveryStore.consumePasswordResetLedgerWithAudit.transaction')(
            function* consumeTransaction(transaction: CommercePortalAuthDatabaseTransaction) {
              yield* transaction
                .update(recoveryResetLedger)
                .set({ email: null, providerSubjectId: null, state: RESET_LEDGER_STATE_CONSUMED, updatedAt: now })
                .where(
                  and(
                    eq(recoveryResetLedger.tokenDigest, tokenDigest),
                    inArray(recoveryResetLedger.state, [RESET_LEDGER_STATE_PENDING, RESET_LEDGER_STATE_DISPATCHED]),
                  ),
                );
              yield* writeCommercePortalAuthAuditRow(transaction, input.audit);
            },
          ),
        )
        .pipe(Effect.mapError((cause) => mutationFailure('password-reset-ledger-consume', cause)));
    });

    const findAccountSubjectForEmail = Effect.fn('CommercePortalAuthRecoveryStore.findAccountSubjectForEmail')(
      function* findAccountSubjectForEmailEffect(input: {
        readonly email: string;
      }): Effect.fn.Return<Option.Option<string>, CommercePortalAuthRecoveryUnavailable> {
        const rows = yield* database
          .select({ id: user.id })
          .from(user)
          .where(eq(user.email, normalizeCommercePortalAuthEmail(input.email)))
          .limit(1)
          .pipe(Effect.mapError((cause) => unavailable('recovery-account-lookup', cause)));
        const [row] = rows;
        return row === undefined ? Option.none() : Option.some(row.id);
      },
    );

    const accountExists = Effect.fn('CommercePortalAuthRecoveryStore.accountExists')(
      function* accountExistsEffect(input: {
        readonly providerSubjectId: string;
      }): Effect.fn.Return<boolean, CommercePortalAuthRecoveryUnavailable> {
        const rows = yield* database
          .select({ id: user.id })
          .from(user)
          .where(eq(user.id, input.providerSubjectId))
          .limit(1)
          .pipe(Effect.mapError((cause) => unavailable('recovery-account-exists', cause)));
        return rows.length === 1;
      },
    );

    /**
     * Writing this row is the only effect detection ever has: it never updates `user`, `session` or
     * `account`. A duplicate detection of the same conflict dedupes onto the same row (the unique
     * index over operation/subject/email/conflictClass) rather than growing without bound.
     */
    const recordRecoveryReconciliation = Effect.fn('CommercePortalAuthRecoveryStore.recordRecoveryReconciliation')(
      function* recordRecoveryReconciliationEffect(input: {
        readonly conflictClass: CommercePortalAuthRecoveryReconciliationConflictClass;
        readonly currentProviderSubjectId: Option.Option<string>;
        readonly email: string;
        readonly operation: string;
        readonly providerSubjectId: string;
      }): Effect.fn.Return<void, CommercePortalAuthRecoveryUnavailable> {
        const now = yield* DateTime.nowAsDate;
        const id = yield* crypto.uuidV4();
        yield* insertRecoveryReconciliationRow(database, {
          conflictClass: input.conflictClass,
          createdAt: now,
          currentProviderSubjectId: input.currentProviderSubjectId,
          email: input.email,
          id,
          operation: input.operation,
          providerSubjectId: input.providerSubjectId,
        }).pipe(Effect.mapError((cause) => unavailable('recovery-reconciliation-record', cause)));
      },
    );

    /** The identifier Better Auth stores a two-factor code under: its key, hashed (SHA-256, base64url) as the realm configures. */
    const storedOtpIdentifier = (key: string) =>
      digestBytes(digestService, otpStorageIdentifierOf(key), 'otp-identifier-hash').pipe(Effect.map(base64UrlOf));

    /** The pending two-factor sign-in row names the user, so the user a sign-in challenge belongs to is read from it, never assumed. */
    const challengeOwnedBy = Effect.fn('CommercePortalAuthRecoveryStore.challengeOwnedBy')(function* ownership(
      key: CommercePortalAuthOtpChallengeKey,
      userId: string,
      now: Date,
    ) {
      if (key.kind === 'SESSION') {
        // a session challenge key is `<user id>!<session id>`: the key itself carries the user it was issued for
        return true;
      }
      const pending = yield* digestBytes(digestService, Redacted.value(key.cookie), 'otp-cookie-hash').pipe(
        Effect.map(base64UrlOf),
      );
      const [row] = yield* database
        .select({ value: verification.value })
        .from(verification)
        .where(and(eq(verification.identifier, pending), gt(verification.expiresAt, now)))
        .orderBy(desc(verification.createdAt))
        .limit(1);
      return row !== undefined && row.value === userId;
    });

    /**
     * The stored challenge of a freshly issued one-time code. The challenge is found by the KEY Better Auth stores the code under
     * (its hashed identifier), bound to the user it was issued for, and the code is compared in this process in constant time:
     * the code is never a bound parameter, so no failure of a statement can echo it. A challenge that holds another code, or
     * belongs to another user, names none: fail closed, never a guess at another account's challenge.
     */
    const locateOtpChallenge = Effect.fn('CommercePortalAuthRecoveryStore.locateOtpChallenge')(
      function* locateOtpChallengeEffect(input: {
        readonly challengeKey: CommercePortalAuthOtpChallengeKey;
        readonly otp: Redacted.Redacted;
        readonly userId: string;
      }): Effect.fn.Return<Option.Option<CommercePortalAuthOtpChallenge>, CommercePortalAuthRecoveryUnavailable> {
        const code = Redacted.value(input.otp);
        if (!OTP_CODE_PATTERN.test(code)) {
          return Option.none();
        }
        const now = yield* DateTime.nowAsDate;
        const plainKey =
          input.challengeKey.kind === 'SESSION'
            ? `${input.userId}!${input.challengeKey.sessionId}`
            : Redacted.value(input.challengeKey.cookie);
        const [identifier, owned] = yield* Effect.all(
          [
            storedOtpIdentifier(plainKey).pipe(
              Effect.mapError((cause) => unavailableSafe('otp-challenge-locate-hash', cause)),
            ),
            challengeOwnedBy(input.challengeKey, input.userId, now).pipe(
              Effect.mapError((cause) => unavailableSafe('otp-challenge-locate-owner', cause)),
            ),
          ],
          { concurrency: 1 },
        );
        if (!owned) {
          return Option.none();
        }
        const [newest] = yield* database
          .select({ expiresAt: verification.expiresAt, value: verification.value })
          .from(verification)
          .where(and(eq(verification.identifier, identifier), gt(verification.expiresAt, now)))
          .orderBy(desc(verification.createdAt))
          .limit(1)
          .pipe(Effect.mapError((cause) => unavailableSafe('otp-challenge-locate', cause)));
        const matches =
          newest !== undefined &&
          (yield* sameSecret(digestService, storedOneTimeCodeOf(newest.value).code, code).pipe(
            Effect.mapError((cause) => unavailableSafe('otp-challenge-locate-compare', cause)),
          ));
        return newest !== undefined && matches
          ? Option.some({
              attempts: storedOneTimeCodeOf(newest.value).failedAttempts,
              challenge: Redacted.make(identifier),
              expiresAt: newest.expiresAt,
            })
          : Option.none();
      },
    );

    const readOtpIssuanceState = Effect.fn('CommercePortalAuthRecoveryStore.readOtpIssuanceState')(
      function* readOtpIssuanceStateEffect(input: {
        readonly challenge: Redacted.Redacted;
        readonly maxFailedAttempts: number;
        readonly otp: Redacted.Redacted;
      }): Effect.fn.Return<CommercePortalAuthIssuanceLedgerState, CommercePortalAuthRecoveryUnavailable> {
        const now = yield* DateTime.nowAsDate;
        const [newest] = yield* database
          .select({ expiresAt: verification.expiresAt, value: verification.value })
          .from(verification)
          .where(eq(verification.identifier, Redacted.value(input.challenge)))
          .orderBy(desc(verification.createdAt))
          .limit(1)
          .pipe(Effect.mapError((cause) => unavailableSafe('otp-challenge-read', cause)));
        // Better Auth deletes the challenge when a verification consumes it (and re-stores it only with a counted failure)
        if (newest === undefined) {
          return 'CONSUMED';
        }
        if (epochMillis(newest.expiresAt) <= epochMillis(now)) {
          return 'EXPIRED';
        }
        const sameCode = yield* sameSecret(
          digestService,
          storedOneTimeCodeOf(newest.value).code,
          Redacted.value(input.otp),
        ).pipe(Effect.mapError((cause) => unavailableSafe('otp-challenge-read-compare', cause)));
        if (!sameCode) {
          return 'SUPERSEDED';
        }
        return storedOneTimeCodeOf(newest.value).failedAttempts < input.maxFailedAttempts ? 'CURRENT' : 'CONSUMED';
      },
    );

    const readEmailVerificationIssuanceState = Effect.fn(
      'CommercePortalAuthRecoveryStore.readEmailVerificationIssuanceState',
    )(function* readEmailVerificationIssuanceStateEffect(input: {
      readonly providerSubjectId: string;
      readonly token: Redacted.Redacted;
    }): Effect.fn.Return<CommercePortalAuthIssuanceLedgerState, CommercePortalAuthRecoveryUnavailable> {
      const now = yield* DateTime.nowAsDate;
      const digest = yield* digestToken(digestService, input.token, 'verification-state-hash');
      const rows = yield* database
        .select({ expiresAt: verification.expiresAt, value: verification.value })
        .from(verification)
        .where(eq(verification.identifier, emailVerificationIdentifier(digest)))
        .pipe(Effect.mapError((cause) => unavailableSafe('verification-state-read', cause)));
      const decoded = rows.flatMap((row) => {
        const record = decodeVerificationLedgerRecord(row.value);
        return Option.isSome(record) ? [{ ...record.value, expiresAt: row.expiresAt }] : [];
      });
      const own = decoded.find(({ providerSubjectId }) => providerSubjectId === input.providerSubjectId);
      if (own !== undefined) {
        return epochMillis(own.expiresAt) > epochMillis(now) ? 'CURRENT' : 'EXPIRED';
      }
      if (decoded.length > 0) {
        // the same token is now registered for another binding: a newer issuance replaced it
        return 'SUPERSEDED';
      }
      // the ledger row is deleted when the verification completes, when a newer link replaces it and when it expires; only the
      // account says which: a verified address means this verification was spent, anything else is not located
      const [account] = yield* database
        .select({ emailVerified: user.emailVerified })
        .from(user)
        .where(eq(user.id, input.providerSubjectId))
        .limit(1)
        .pipe(Effect.mapError((cause) => unavailableSafe('verification-state-account', cause)));
      return account?.emailVerified === true ? 'CONSUMED' : 'NOT_LOCATED';
    });

    const readPasswordResetIssuanceState = Effect.fn('CommercePortalAuthRecoveryStore.readPasswordResetIssuanceState')(
      function* readPasswordResetIssuanceStateEffect(input: {
        readonly providerSubjectId: string;
        readonly token: Redacted.Redacted;
      }): Effect.fn.Return<CommercePortalAuthIssuanceLedgerState, CommercePortalAuthRecoveryUnavailable> {
        const now = yield* DateTime.nowAsDate;
        const tokenDigest = yield* digestToken(digestService, input.token, 'password-reset-state-hash');
        const [row] = yield* database
          .select({
            expiresAt: recoveryResetLedger.expiresAt,
            providerSubjectId: recoveryResetLedger.providerSubjectId,
            state: recoveryResetLedger.state,
          })
          .from(recoveryResetLedger)
          .where(eq(recoveryResetLedger.tokenDigest, tokenDigest))
          .limit(1)
          .pipe(Effect.mapError((cause) => unavailableSafe('password-reset-state-read', cause)));
        if (row === undefined) {
          return 'NOT_LOCATED';
        }
        // a terminal row cleared its binding when it was written, so its state is read before the binding
        if (row.state === RESET_LEDGER_STATE_CONSUMED || row.state === RESET_LEDGER_STATE_DISPATCHED) {
          return 'CONSUMED';
        }
        if (row.state === RESET_LEDGER_STATE_EXPIRED || epochMillis(row.expiresAt) <= epochMillis(now)) {
          return 'EXPIRED';
        }
        if (row.state !== RESET_LEDGER_STATE_PENDING) {
          return 'NOT_LOCATED';
        }
        return row.providerSubjectId === input.providerSubjectId ? 'CURRENT' : 'SUPERSEDED';
      },
    );

    return {
      accountExists,
      consumeEmailVerificationWithAudit,
      consumePasswordResetLedgerWithAudit,
      consumeRateLimitBudget,
      dispatchPasswordResetLedger,
      findAccountSubjectForEmail,
      locateOtpChallenge,
      peekDispatchedPasswordResetLedger,
      peekEmailVerificationLedger,
      peekPasswordResetLedger,
      readEmailVerificationIssuanceState,
      readOtpIssuanceState,
      readPasswordResetIssuanceState,
      recordRecoveryReconciliation,
      recordVerificationRefusal,
      recordVerificationSubmission,
      registerEmailVerificationToken,
      registerPasswordResetToken,
      releasePasswordResetLedger,
      reserveEmailVerificationSubject,
      withdrawVerificationSubmission,
    };
  },
);

/** The provider database stays a visible requirement; the composition root supplies it once. */
export const CommercePortalAuthRecoveryStoreLive = Layer.effect(
  CommercePortalAuthRecoveryStoreService,
  Effect.gen(function* makeRecoveryStoreLive() {
    const database = yield* CommercePortalAuthDatabase;
    return yield* makeCommercePortalAuthRecoveryStore(database.executor);
  }),
);
