/**
 * The stored redacted diagnostics of Cart operations (E29 #1980).
 *
 * A record is written in the transaction of the operation whose effect it evidences, so a diagnostic of an accepted change
 * or of its replay commits exactly when the change does. The row has only the columns of the redacted record, so no token,
 * session, voucher code, price, selection or free text can be stored. One effect is one acceptance whatever number of
 * requests reached it, and one request is one outcome; a retried write adds nothing.
 *
 * Reading is for a technical worker under the diagnostics right, never under a Cart authority: it is bound to the Tenant
 * of the operation, so a record of another Tenant is invisible, and a page is bounded.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import {
  CART_DIAGNOSTIC_PAGE_MAX,
  CartDiagnosticRecordSchema,
  diagnosticRecordIdentityOf,
} from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import type { CartDiagnosticRecord } from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import { and, desc, eq, gte, lt, lte, or } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import type { CartDiagnosticsRequest } from '../../shared/apis/cart-diagnostics.ts';
import { cartDiagnosticRecords } from '../database/schema.ts';
import { logCartDiagnostic } from './cart-diagnostic-log.ts';
import type { CartDiagnosticSink } from './cart-diagnostic-log.ts';

/** The stored diagnostics could not be read; nothing of them is shown. */
export class CartDiagnosticsUnavailable extends Schema.TaggedError<CartDiagnosticsUnavailable>()(
  'CartDiagnosticsUnavailable',
  { reason: Schema.String },
) {}

const unavailable = (cause: unknown) =>
  Object.defineProperty(new CartDiagnosticsUnavailable({ reason: 'The Cart diagnostics are unavailable' }), 'cause', {
    value: cause,
  });

/**
 * Only an outcome whose transaction commits can be stored with it: an accepted change, its replay and a partial read. A
 * refusal, a conflict or an unconfirmed effect fails its operation and Core rolls the transaction back, so a row written
 * there would vanish with it (and a statement after a failed one cannot run at all): those stay in the log until Core
 * lets an owner commit a rejection. An accepted read changed nothing and is only logged.
 */
const isStoredOutcome = (record: CartDiagnosticRecord) =>
  record.classification === 'PARTIAL_READ' ||
  record.classification === 'REPLAY' ||
  (record.classification === 'ACCEPTED' && record.operation !== 'READ');

const rowOf = (record: CartDiagnosticRecord) => ({
  actorKind: record.actorKind,
  cartId: record.cartRef?.resourceId ?? null,
  classification: record.classification,
  effectIdentity: record.effectIdentity ?? null,
  expectedRevision: record.expectedRevision ?? null,
  observedAt: DateTime.toDateUtc(record.observedAt),
  operation: record.operation,
  owner: record.owner ?? null,
  reason: record.reason,
  recordKey: diagnosticRecordIdentityOf(record),
  requestRef: record.requestRef,
  resultingRevision: record.resultingRevision ?? null,
  tenantId: record.tenantId,
});

/**
 * The sink of an operation: the log line it always had, and the stored record in the operation's own transaction. A
 * record that cannot be stored fails the operation (a defect, so Core's rollback applies) rather than leaving an effect
 * without its evidence.
 */
export const persistCartDiagnostics =
  (transaction: ScopedTransactionExecutor): CartDiagnosticSink =>
  (record) =>
    isStoredOutcome(record)
      ? logCartDiagnostic(record).pipe(
          Effect.andThen(transaction.insert(cartDiagnosticRecords).values(rowOf(record)).onConflictDoNothing()),
          Effect.orDie,
          Effect.asVoid,
        )
      : logCartDiagnostic(record);

const noRecords: readonly CartDiagnosticRecord[] = [];

type EncodedRecord = typeof CartDiagnosticRecordSchema.Encoded;
/** The facts of a row, each unchecked until the redacted record's schema decodes them. */
type MutableEncodedRecord = { -readonly [Key in keyof EncodedRecord]?: EncodedRecord[Key] | string };
type StoredRow = typeof cartDiagnosticRecords.$inferSelect;

/** The record a stored row states; absent facts stay absent. A row that no longer decodes as a redacted record is an outage. */
const recordOfRow = (row: StoredRow) => {
  const encoded: MutableEncodedRecord = {
    actorKind: row.actorKind,
    classification: row.classification,
    observedAt: row.observedAt.toISOString(),
    operation: row.operation,
    reason: row.reason,
    requestRef: row.requestRef,
    tenantId: row.tenantId,
  };
  if (row.cartId !== null) {
    encoded.cartRef = {
      moduleId: 'commerce.cart',
      resourceId: row.cartId,
      resourceType: 'commerce.cart.cart',
      tenantId: row.tenantId,
    };
  }
  if (row.effectIdentity !== null) {
    encoded.effectIdentity = row.effectIdentity;
  }
  if (row.expectedRevision !== null) {
    encoded.expectedRevision = row.expectedRevision;
  }
  if (row.owner !== null) {
    encoded.owner = row.owner;
  }
  if (row.resultingRevision !== null) {
    encoded.resultingRevision = row.resultingRevision;
  }
  return Schema.decodeUnknownEffect(CartDiagnosticRecordSchema)(encoded);
};

const cursorOf = (row: StoredRow) => `${row.observedAt.toISOString()}|${row.recordKey}`;

/** The rows strictly after a cursor in newest-first order; an unreadable cursor matches nothing of another page. */
const afterCursor = (cursor: string): SQL | undefined => {
  const split = cursor.indexOf('|');
  const parsed = DateTime.make(cursor.slice(0, split));
  if (split === -1 || Option.isNone(parsed)) {
    return undefined;
  }
  const at = DateTime.toDateUtc(parsed.value);
  return or(
    lt(cartDiagnosticRecords.observedAt, at),
    and(eq(cartDiagnosticRecords.observedAt, at), lt(cartDiagnosticRecords.recordKey, cursor.slice(split + 1))),
  );
};

export const cartDiagnosticStore = (transaction: ScopedTransactionExecutor, _scope: OperationalScope) =>
  Effect.sync(() => {
    const { tenantId } = transaction.scope;

    /** One bounded page of the Tenant's diagnostics, newest first. Its filters narrow; none widens past the Tenant. */
    const list = Effect.fn('cartDiagnosticStore.list')(function* listDiagnostics(request: CartDiagnosticsRequest) {
      const limit = Math.min(request.limit ?? CART_DIAGNOSTIC_PAGE_MAX, CART_DIAGNOSTIC_PAGE_MAX);
      const paged = request.cursor === undefined ? undefined : afterCursor(request.cursor);
      if (request.cursor !== undefined && paged === undefined) {
        return { records: noRecords };
      }
      const rows = yield* transaction
        .select()
        .from(cartDiagnosticRecords)
        .where(
          and(
            eq(cartDiagnosticRecords.tenantId, tenantId),
            request.correlationId === undefined
              ? undefined
              : eq(cartDiagnosticRecords.requestRef, request.correlationId),
            request.cartId === undefined ? undefined : eq(cartDiagnosticRecords.cartId, request.cartId),
            request.from === undefined
              ? undefined
              : gte(cartDiagnosticRecords.observedAt, DateTime.toDateUtc(request.from)),
            request.to === undefined
              ? undefined
              : lte(cartDiagnosticRecords.observedAt, DateTime.toDateUtc(request.to)),
            paged,
          ),
        )
        .orderBy(desc(cartDiagnosticRecords.observedAt), desc(cartDiagnosticRecords.recordKey))
        .limit(limit + 1)
        .pipe(Effect.mapError(unavailable));
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const records = yield* Effect.forEach(page, (row) => recordOfRow(row), { concurrency: 1 }).pipe(
        Effect.mapError(unavailable),
      );
      return rows.length > limit && last !== undefined ? { nextCursor: cursorOf(last), records } : { records };
    });

    return { list };
  });
