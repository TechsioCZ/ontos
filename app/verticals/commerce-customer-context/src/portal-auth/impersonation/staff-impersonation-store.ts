import { STAFF_SESSION_TOKEN_PREFIX } from '@app/commerce-customer-context-contracts/portal-session';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';

import { encodeCommerceSessionReference } from '../../../api/portal-auth/provider/session-reference.ts';
import { STAFF_SESSION_OPERATIONS } from '../../../shared/domain/acting-as-customer.ts';
import {
  STAFF_IMPERSONATION_HANDOFF_SECONDS,
  STAFF_IMPERSONATION_LIFETIME_MINUTES,
  StaffImpersonationViewSchema,
  staffImpersonationSessionId,
} from '../../../shared/domain/customer-impersonation.ts';
import type { StaffRequestClient } from '../audit/audit-contracts.ts';
import { portalAuthAuditEvent } from '../audit/audit-tables.ts';
import { writeCommercePortalAuthAuditRow } from '../audit/audit-transaction.ts';
import { commercePortalAuthAuditInsert } from '../audit/audit-insert.ts';
import { CommercePortalAuthDatabase } from '../persistence/portal-auth-database-service.ts';
import type { CommercePortalAuthDatabaseExecutor } from '../persistence/portal-auth-database-types.ts';
import { session, user } from '../persistence/portal-auth-tables.ts';
import { StaffImpersonations } from './staff-impersonation-service.ts';
import type {
  StaffImpersonationAccount,
  StaffImpersonationBasis,
  StaffImpersonationStart,
  StaffImpersonationStore,
  StaffShop,
} from './staff-impersonation-service.ts';
import { staffImpersonation } from './staff-impersonation-tables.ts';
import type { StaffImpersonationEndReason } from './staff-impersonation-tables.ts';
import { StaffImpersonationUnavailable } from './staff-impersonation-unavailable.ts';

const LISTED_SESSIONS = 200;
const SESSION_OPERATION = 'staff-impersonation';
const WRITE_EVENT = 'commerce.portal-auth.staff-impersonation-write.v1';
const READ_EVENT = 'commerce.portal-auth.staff-impersonation-read.v1';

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

const basisProjection = {
  legalEntityId: staffImpersonation.legalEntityId,
  sessionId: staffImpersonation.sessionId,
  staffPrincipalId: staffImpersonation.staffPrincipalId,
  staffSessionRef: staffImpersonation.staffSessionRef,
  startedAt: staffImpersonation.startedAt,
  storefrontAppId: staffImpersonation.storefrontAppId,
  tenantId: staffImpersonation.tenantId,
} as const;

/** A record that names no shop or no staff sign-in proves nothing, so it is the same as none. */
const basisOf = (row: {
  readonly legalEntityId: string;
  readonly sessionId: string;
  readonly staffPrincipalId: string;
  readonly staffSessionRef: string | null;
  readonly startedAt: Date;
  readonly storefrontAppId: string | null;
  readonly tenantId: string;
}): Option.Option<StaffImpersonationBasis> =>
  row.staffSessionRef === null || row.storefrontAppId === null
    ? Option.none()
    : Option.some({
        legalEntityId: row.legalEntityId,
        sessionId: row.sessionId,
        staffPrincipalId: row.staffPrincipalId,
        staffSessionRef: row.staffSessionRef,
        startedAt: row.startedAt,
        storefrontAppId: row.storefrontAppId,
        tenantId: row.tenantId,
      });

const inShop = (shop: StaffShop) =>
  and(
    eq(staffImpersonation.tenantId, shop.tenantId),
    eq(staffImpersonation.legalEntityId, shop.legalEntityId),
    eq(staffImpersonation.storefrontAppId, shop.storefrontAppId),
  );

/** A code that may be redeemed now, in this shop: armed, unused, in its time and of a start that has not ended. */
const redeemableCode = (handoffDigest: string, shop: StaffShop, now: Date) =>
  and(
    eq(staffImpersonation.handoffDigest, handoffDigest),
    inShop(shop),
    isNotNull(staffImpersonation.armedAt),
    isNotNull(staffImpersonation.staffSessionRef),
    isNull(staffImpersonation.openedAt),
    isNull(staffImpersonation.endedAt),
    gt(staffImpersonation.handoffExpiresAt, now),
  );

const endedEvent = (reason: StaffImpersonationEndReason) =>
  reason === 'EXPIRED'
    ? 'commerce.portal-auth.staff-impersonation-expired.v1'
    : 'commerce.portal-auth.staff-impersonation-ended.v1';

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
          const { client, ...started } = input;
          yield* transaction.insert(staffImpersonation).values({
            ...started,
            ...client,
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
            staff: { client },
          });
        }),
      );
      return Option.some({ customerName: account.name, expiresAt, impersonationId });
    },
    Effect.mapError(failedAt('start')),
  );

  const open = Effect.fn('StaffImpersonationStore.open')(
    function* open(handoffDigest: string, shop: StaffShop, client: StaffRequestClient) {
      const now = yield* DateTime.nowAsDate;
      const token = `${STAFF_SESSION_TOKEN_PREFIX}${Base64Url.encode(yield* random.randomBytes(32))}`;
      return yield* database.transaction(
        Effect.fn('StaffImpersonationStore.open.transaction')(function* openTransaction(transaction) {
          // The one statement that redeems the code: a second redemption finds it opened already.
          const [opened] = yield* transaction
            .update(staffImpersonation)
            .set({ openedAt: now })
            .where(redeemableCode(handoffDigest, shop, now))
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
            ipAddress: client.ip,
            token,
            updatedAt: now,
            userAgent: client.userAgent,
            userId: opened.providerSubjectId,
          });
          yield* writeCommercePortalAuthAuditRow(transaction, {
            eventType: 'commerce.portal-auth.staff-impersonation-opened.v1',
            occurredAt: now,
            operation: SESSION_OPERATION,
            outcome: 'success',
            providerSubjectId: opened.providerSubjectId,
            sessionRef: yield* encodeCommerceSessionReference(opened.sessionId),
            staff: { client },
          });
          return Option.some({ expiresAt: opened.expiresAt, token });
        }),
      );
    },
    Effect.mapError(failedAt('open')),
  );

  const redeemable = Effect.fn('StaffImpersonationStore.redeemable')(
    function* redeemable(handoffDigest: string, shop: StaffShop) {
      const [row] = yield* database
        .select(basisProjection)
        .from(staffImpersonation)
        .where(redeemableCode(handoffDigest, shop, yield* DateTime.nowAsDate))
        .limit(1);
      return row === undefined ? Option.none() : basisOf(row);
    },
    Effect.mapError(failedAt('redeemable')),
  );

  const readHeld = Effect.fnUntraced(
    function* readHeld(sessionId: string, bounds: SQL | undefined) {
      const now = yield* DateTime.nowAsDate;
      const [row] = yield* database
        .select({
          ...basisProjection,
          expiresAt: staffImpersonation.expiresAt,
          impersonationId: staffImpersonation.impersonationId,
          staffName: staffImpersonation.staffName,
          testOrders: staffImpersonation.testOrders,
        })
        .from(staffImpersonation)
        .where(
          and(
            eq(staffImpersonation.sessionId, sessionId),
            bounds,
            isNotNull(staffImpersonation.armedAt),
            isNotNull(staffImpersonation.openedAt),
            isNull(staffImpersonation.endedAt),
            gt(staffImpersonation.expiresAt, now),
          ),
        )
        .limit(1);
      const basis = row === undefined ? Option.none() : basisOf(row);
      if (row === undefined || Option.isNone(basis)) {
        return Option.none();
      }
      const view = yield* Schema.decodeEffect(Schema.toType(StaffImpersonationViewSchema))({
        expiresAt: row.expiresAt,
        impersonationId: StaffImpersonationViewSchema.fields.impersonationId.make(row.impersonationId),
        staffName: row.staffName,
        staffPrincipalId: StaffImpersonationViewSchema.fields.staffPrincipalId.make(row.staffPrincipalId),
        testOrders: row.testOrders,
      });
      return Option.some({ basis: basis.value, view });
    },
    Effect.mapError(failedAt('find')),
  );

  /** Closes one impersonation once, together with its portal session and its audit row. */
  const close = Effect.fnUntraced(function* close(
    sessionId: string,
    ended: {
      readonly at: Date;
      readonly client?: StaffRequestClient | undefined;
      readonly reason: StaffImpersonationEndReason;
    },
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
          eventType: endedEvent(ended.reason),
          occurredAt: ended.at,
          operation: SESSION_OPERATION,
          outcome: ended.reason === 'EXPIRED' ? 'session_expired' : 'success',
          providerSubjectId: closed.providerSubjectId,
          sessionRef: yield* encodeCommerceSessionReference(sessionId),
          // Why it ended; an end the staff member asked for refuses nothing.
          staff: { client: ended.client, refusalCode: ended.reason === 'ENDED' ? undefined : ended.reason },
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
    arm: Effect.fn('StaffImpersonationStore.arm')(
      function* arm(impersonationId) {
        const unended = and(
          eq(staffImpersonation.impersonationId, impersonationId),
          isNull(staffImpersonation.endedAt),
        );
        yield* database
          .update(staffImpersonation)
          .set({ armedAt: yield* DateTime.nowAsDate })
          .where(and(unended, isNull(staffImpersonation.armedAt)));
        const armed = yield* database
          .select({ impersonationId: staffImpersonation.impersonationId })
          .from(staffImpersonation)
          .where(and(unended, isNotNull(staffImpersonation.armedAt)));
        return armed.length === 1;
      },
      Effect.mapError(failedAt('arm')),
    ),
    end: Effect.fn('StaffImpersonationStore.end')(
      function* end(sessionId, reason, client) {
        return yield* close(sessionId, { at: yield* DateTime.nowAsDate, client, reason });
      },
      Effect.mapError(failedAt('end')),
    ),
    endAll: Effect.fn('StaffImpersonationStore.endAll')(
      function* endAll(reason) {
        const at = yield* DateTime.nowAsDate;
        const unended = yield* database
          .select({ sessionId: staffImpersonation.sessionId })
          .from(staffImpersonation)
          .where(isNull(staffImpersonation.endedAt));
        const closed = yield* Effect.forEach(unended, ({ sessionId }) => close(sessionId, { at, reason }), {
          concurrency: 1,
        });
        return closed.filter(Boolean).length;
      },
      Effect.mapError(failedAt('end-all')),
    ),
    held: Effect.fn('StaffImpersonationStore.held')((sessionId, shop) => readHeld(sessionId, inShop(shop))),
    heldInTenant: Effect.fn('StaffImpersonationStore.heldInTenant')((sessionId, tenantId) =>
      readHeld(sessionId, eq(staffImpersonation.tenantId, tenantId)),
    ),
    list,
    open,
    recordOperation: Effect.fn('StaffImpersonationStore.recordOperation')(
      function* recordOperation({ client, coreRequestRef, operation, ...subject }) {
        yield* database.insert(portalAuthAuditEvent).values(
          commercePortalAuthAuditInsert({
            ...subject,
            eventType: STAFF_SESSION_OPERATIONS[operation] === 'write' ? WRITE_EVENT : READ_EVENT,
            occurredAt: yield* DateTime.nowAsDate,
            operation,
            outcome: 'requested',
            staff: { client, coreRequestRef },
          }),
        );
      },
      Effect.mapError(failedAt('record-operation')),
    ),
    redeemable,
    refuse: Effect.fn('StaffImpersonationStore.refuse')(
      function* refuse({ attempt, client, code, operation, sessionRef }) {
        yield* database.insert(portalAuthAuditEvent).values(
          commercePortalAuthAuditInsert({
            eventType: 'commerce.portal-auth.staff-impersonation-refused.v1',
            occurredAt: yield* DateTime.nowAsDate,
            operation: operation ?? SESSION_OPERATION,
            outcome: 'staff_refused',
            sessionRef,
            staff: { attempt, client, refusalCode: code },
          }),
        );
      },
      Effect.mapError(failedAt('refuse')),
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
  arm: () => unavailable('arm'),
  end: () => unavailable('end'),
  endAll: () => unavailable('end-all'),
  held: () => unavailable('held'),
  heldInTenant: () => unavailable('held'),
  list: () => unavailable('list'),
  open: () => unavailable('open'),
  recordOperation: () => unavailable('record-operation'),
  redeemable: () => unavailable('redeemable'),
  refuse: () => unavailable('refuse'),
  settleExpired: unavailable('settle-expired'),
  start: () => unavailable('start'),
});
