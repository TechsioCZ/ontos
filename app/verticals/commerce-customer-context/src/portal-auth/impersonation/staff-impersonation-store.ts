import { and, asc, desc, eq, gt, inArray, isNull, lte } from 'drizzle-orm';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';

import { encodeCommerceSessionReference } from '../../../api/portal-auth/provider/session-reference.ts';
import {
  STAFF_IMPERSONATION_HANDOFF_SECONDS,
  STAFF_IMPERSONATION_LIFETIME_MINUTES,
  StaffImpersonationViewSchema,
  staffImpersonationSessionId,
} from '../../../shared/domain/customer-impersonation.ts';
import { portalAuthAuditEvent } from '../audit/audit-tables.ts';
import { writeCommercePortalAuthAuditRow } from '../audit/audit-transaction.ts';
import { commercePortalAuthAuditInsert } from '../audit/audit-insert.ts';
import { CommercePortalAuthDatabase } from '../persistence/portal-auth-database-service.ts';
import type { CommercePortalAuthDatabaseExecutor } from '../persistence/portal-auth-database-types.ts';
import { session, user } from '../persistence/portal-auth-tables.ts';
import { StaffImpersonations } from './staff-impersonation-service.ts';
import type {
  StaffImpersonationAccount,
  StaffImpersonationStart,
  StaffImpersonationStore,
} from './staff-impersonation-service.ts';
import { staffImpersonation } from './staff-impersonation-tables.ts';
import { StaffImpersonationUnavailable } from './staff-impersonation-unavailable.ts';

const LISTED_SESSIONS = 200;
const SESSION_OPERATION = 'staff-impersonation';
const WRITE_EVENT = 'commerce.portal-auth.staff-impersonation-write.v1';

const failedAt =
  (operation: string) =>
  (cause: unknown): StaffImpersonationUnavailable =>
    Object.defineProperty(new StaffImpersonationUnavailable({ operation }), 'cause', {
      configurable: true,
      value: cause,
    });

const accountProjection = {
  banExpiresAt: user.banExpires,
  banned: user.banned,
  email: user.email,
  emailVerified: user.emailVerified,
  name: user.name,
  providerSubjectId: user.id,
} as const;

const accountOf = (
  row: {
    readonly banExpiresAt: Date | null;
    readonly banned: boolean | null;
    readonly email: string;
    readonly emailVerified: boolean;
    readonly name: string;
    readonly providerSubjectId: string;
  },
  now: Date,
): StaffImpersonationAccount => ({
  email: row.email,
  name: row.name,
  providerSubjectId: row.providerSubjectId,
  usable: row.emailVerified && !(row.banned === true && (row.banExpiresAt === null || row.banExpiresAt > now)),
});

const plus = (now: Date, duration: Parameters<typeof DateTime.add>[1]) =>
  DateTime.makeUnsafe(now).pipe(DateTime.add(duration), DateTime.toDate);

/**
 * The realm's store of staff impersonations. It writes only its own record, the portal session that record opens and the
 * audit rows of both, each in one transaction: it never touches the customer's password, e-mail verification, second
 * factor or own sessions. The session is stamped as never authenticated by the customer, so every step that asks for a
 * recent authentication (the second-factor settings) refuses it.
 */
export const makeStaffImpersonationStore = (
  database: CommercePortalAuthDatabaseExecutor,
  random: SecureRandom.SecureRandom['Service'],
): StaffImpersonationStore => {
  const readAccounts = Effect.fnUntraced(function* readAccounts(providerSubjectIds: readonly string[], now: Date) {
    if (providerSubjectIds.length === 0) {
      return [];
    }
    const rows = yield* database
      .select(accountProjection)
      .from(user)
      .where(inArray(user.id, [...providerSubjectIds]));
    return rows.map((row) => accountOf(row, now));
  });

  const start = Effect.fn('StaffImpersonationStore.start')(
    function* start(input: StaffImpersonationStart) {
      const now = yield* DateTime.nowAsDate;
      const [account] = yield* readAccounts([input.providerSubjectId], now);
      if (account === undefined || !account.usable) {
        return Option.none();
      }
      const [impersonationId, opaqueId] = yield* Effect.all(
        [random.uuidV4(), random.randomBytes(18).pipe(Effect.map(Base64Url.encode))],
        { concurrency: 1 },
      );
      const sessionId = staffImpersonationSessionId(opaqueId);
      const sessionRef = yield* encodeCommerceSessionReference(sessionId);
      const expiresAt = plus(now, { minutes: STAFF_IMPERSONATION_LIFETIME_MINUTES });
      yield* database.transaction(
        Effect.fn('StaffImpersonationStore.start.transaction')(function* startTransaction(transaction) {
          yield* transaction.insert(staffImpersonation).values({
            ...input,
            customerName: account.name,
            expiresAt,
            handoffExpiresAt: plus(now, { seconds: STAFF_IMPERSONATION_HANDOFF_SECONDS }),
            impersonationId,
            sessionId,
            startedAt: now,
          });
          yield* writeCommercePortalAuthAuditRow(transaction, {
            actionInvocationId: input.actionInvocationId,
            eventType: 'commerce.portal-auth.staff-impersonation-started.v1',
            occurredAt: now,
            operation: SESSION_OPERATION,
            outcome: 'success',
            providerSubjectId: input.providerSubjectId,
            sessionRef,
          });
        }),
      );
      return Option.some({ customerName: account.name, expiresAt, impersonationId });
    },
    Effect.mapError(failedAt('start')),
  );

  const open = Effect.fn('StaffImpersonationStore.open')(
    function* open(handoffDigest: string) {
      const now = yield* DateTime.nowAsDate;
      const token = Base64Url.encode(yield* random.randomBytes(32));
      return yield* database.transaction(
        Effect.fn('StaffImpersonationStore.open.transaction')(function* openTransaction(transaction) {
          // The one statement that redeems the code: a second redemption finds it opened already.
          const [opened] = yield* transaction
            .update(staffImpersonation)
            .set({ openedAt: now })
            .where(
              and(
                eq(staffImpersonation.handoffDigest, handoffDigest),
                isNull(staffImpersonation.openedAt),
                isNull(staffImpersonation.endedAt),
                gt(staffImpersonation.handoffExpiresAt, now),
              ),
            )
            .returning({
              expiresAt: staffImpersonation.expiresAt,
              providerSubjectId: staffImpersonation.providerSubjectId,
              sessionId: staffImpersonation.sessionId,
            });
          if (opened === undefined) {
            return Option.none();
          }
          yield* transaction.insert(session).values({
            authenticatedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
            createdAt: now,
            expiresAt: opened.expiresAt,
            id: opened.sessionId,
            ipAddress: null,
            token,
            updatedAt: now,
            userAgent: null,
            userId: opened.providerSubjectId,
          });
          yield* writeCommercePortalAuthAuditRow(transaction, {
            eventType: 'commerce.portal-auth.staff-impersonation-opened.v1',
            occurredAt: now,
            operation: SESSION_OPERATION,
            outcome: 'success',
            providerSubjectId: opened.providerSubjectId,
            sessionRef: yield* encodeCommerceSessionReference(opened.sessionId),
          });
          return Option.some({ expiresAt: opened.expiresAt, token });
        }),
      );
    },
    Effect.mapError(failedAt('open')),
  );

  const find = Effect.fn('StaffImpersonationStore.find')(
    function* find(sessionId: string) {
      const now = yield* DateTime.nowAsDate;
      const [row] = yield* database
        .select({
          expiresAt: staffImpersonation.expiresAt,
          impersonationId: staffImpersonation.impersonationId,
          staffName: staffImpersonation.staffName,
          staffPrincipalId: staffImpersonation.staffPrincipalId,
          testOrders: staffImpersonation.testOrders,
        })
        .from(staffImpersonation)
        .where(
          and(
            eq(staffImpersonation.sessionId, sessionId),
            isNull(staffImpersonation.endedAt),
            gt(staffImpersonation.expiresAt, now),
          ),
        )
        .limit(1);
      return row === undefined
        ? Option.none()
        : Option.some(
            yield* Schema.decodeEffect(Schema.toType(StaffImpersonationViewSchema))({
              ...row,
              impersonationId: StaffImpersonationViewSchema.fields.impersonationId.make(row.impersonationId),
              staffPrincipalId: StaffImpersonationViewSchema.fields.staffPrincipalId.make(row.staffPrincipalId),
            }),
          );
    },
    Effect.mapError(failedAt('find')),
  );

  /** Closes one impersonation once, together with its portal session and its audit row. */
  const close = Effect.fnUntraced(function* close(
    sessionId: string,
    ended: { readonly at: Date; readonly reason: 'ENDED' | 'EXPIRED' },
  ) {
    return yield* database.transaction(
      Effect.fn('StaffImpersonationStore.close.transaction')(function* closeTransaction(transaction) {
        const [closed] = yield* transaction
          .update(staffImpersonation)
          .set({ endedAt: ended.at, endReason: ended.reason })
          .where(and(eq(staffImpersonation.sessionId, sessionId), isNull(staffImpersonation.endedAt)))
          .returning({ providerSubjectId: staffImpersonation.providerSubjectId });
        yield* transaction.delete(session).where(eq(session.id, sessionId));
        if (closed === undefined) {
          return false;
        }
        yield* writeCommercePortalAuthAuditRow(transaction, {
          eventType:
            ended.reason === 'ENDED'
              ? 'commerce.portal-auth.staff-impersonation-ended.v1'
              : 'commerce.portal-auth.staff-impersonation-expired.v1',
          occurredAt: ended.at,
          operation: SESSION_OPERATION,
          outcome: ended.reason === 'ENDED' ? 'success' : 'session_expired',
          providerSubjectId: closed.providerSubjectId,
          sessionRef: yield* encodeCommerceSessionReference(sessionId),
        });
        return true;
      }),
    );
  });

  const settleExpired = Effect.gen(function* settleExpired() {
    const now = yield* DateTime.nowAsDate;
    const due = yield* database
      .select({ expiresAt: staffImpersonation.expiresAt, sessionId: staffImpersonation.sessionId })
      .from(staffImpersonation)
      .where(and(isNull(staffImpersonation.endedAt), lte(staffImpersonation.expiresAt, now)))
      .limit(LISTED_SESSIONS);
    yield* Effect.forEach(due, ({ expiresAt, sessionId }) => close(sessionId, { at: expiresAt, reason: 'EXPIRED' }), {
      concurrency: 1,
      discard: true,
    });
  }).pipe(Effect.mapError(failedAt('settle-expired')), Effect.withSpan('StaffImpersonationStore.settleExpired'));

  const list = Effect.fn('StaffImpersonationStore.list')(
    function* list(company: { readonly legalEntityId: string; readonly tenantId: string }) {
      const sessions = yield* database
        .select()
        .from(staffImpersonation)
        .where(
          and(
            eq(staffImpersonation.tenantId, company.tenantId),
            eq(staffImpersonation.legalEntityId, company.legalEntityId),
          ),
        )
        .orderBy(desc(staffImpersonation.startedAt), desc(staffImpersonation.impersonationId))
        .limit(LISTED_SESSIONS);
      const refs = yield* Effect.forEach(sessions, (row) => encodeCommerceSessionReference(row.sessionId), {
        concurrency: 1,
      });
      const writes =
        refs.length === 0
          ? []
          : yield* database
              .select({
                occurredAt: portalAuthAuditEvent.occurredAt,
                operation: portalAuthAuditEvent.operation,
                sessionRef: portalAuthAuditEvent.sessionRef,
              })
              .from(portalAuthAuditEvent)
              .where(
                and(inArray(portalAuthAuditEvent.sessionRef, refs), eq(portalAuthAuditEvent.eventType, WRITE_EVENT)),
              )
              .orderBy(asc(portalAuthAuditEvent.occurredAt));
      return sessions.map((row, index) => ({
        customerName: row.customerName,
        customerPrincipalId: row.customerPrincipalId,
        endedAt: row.endedAt,
        endReason: row.endReason,
        expiresAt: row.expiresAt,
        impersonationId: row.impersonationId,
        openedAt: row.openedAt,
        reason: row.reason,
        staffName: row.staffName,
        staffPrincipalId: row.staffPrincipalId,
        startedAt: row.startedAt,
        testOrders: row.testOrders,
        writes: writes.flatMap(({ occurredAt, operation, sessionRef }) =>
          sessionRef === refs[index] ? [{ occurredAt, operation: operation ?? '' }] : [],
        ),
      }));
    },
    Effect.mapError(failedAt('list')),
  );

  return {
    accounts: Effect.fn('StaffImpersonationStore.accounts')(
      function* accounts(providerSubjectIds) {
        return yield* readAccounts(providerSubjectIds, yield* DateTime.nowAsDate);
      },
      Effect.mapError(failedAt('accounts')),
    ),
    end: Effect.fn('StaffImpersonationStore.end')(
      function* end(sessionId) {
        return yield* close(sessionId, { at: yield* DateTime.nowAsDate, reason: 'ENDED' });
      },
      Effect.mapError(failedAt('end')),
    ),
    find,
    list,
    open,
    recordWrite: Effect.fn('StaffImpersonationStore.recordWrite')(
      function* recordWrite(write) {
        yield* database.insert(portalAuthAuditEvent).values(
          commercePortalAuthAuditInsert({
            ...write,
            eventType: WRITE_EVENT,
            occurredAt: yield* DateTime.nowAsDate,
            outcome: 'requested',
          }),
        );
      },
      Effect.mapError(failedAt('record-write')),
    ),
    settleExpired,
    start,
  };
};

export const StaffImpersonationsLive = Layer.effect(
  StaffImpersonations,
  Effect.gen(function* makeStaffImpersonations() {
    const { executor } = yield* CommercePortalAuthDatabase;
    return makeStaffImpersonationStore(executor, yield* SecureRandom.SecureRandom);
  }),
);

const unavailable = (operation: string) => Effect.fail(new StaffImpersonationUnavailable({ operation }));

/** A deployment without the portal realm has no customer accounts to act for. */
export const StaffImpersonationsUnavailableLive = Layer.succeed(StaffImpersonations, {
  accounts: () => unavailable('accounts'),
  end: () => unavailable('end'),
  find: () => unavailable('find'),
  list: () => unavailable('list'),
  open: () => unavailable('open'),
  recordWrite: () => unavailable('record-write'),
  settleExpired: unavailable('settle-expired'),
  start: () => unavailable('start'),
});
