// Persisted withdrawal statements of the AKROS storefront: a legal record separate from complaints, linked to one
// order of the same company. Written by the storefront lifecycle command and read by staff in the orders admin.
import { CalendarDateSchema } from '@app/shared-contracts';
import { OrderIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { and, desc, eq } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import {
  StorefrontWithdrawalDeadlineStateSchema,
  WithdrawalIdSchema,
  WithdrawalRequestIdSchema,
  evaluateWithdrawalDeadline,
  withdrawalDeclarationText,
  withdrawalTimestampLabel,
} from '@app/merchandise-storefront-contracts/withdrawal';
import type {
  StorefrontWithdrawalRecord,
  StorefrontWithdrawalResult,
  SubmitStorefrontWithdrawalCommand,
} from '@app/merchandise-storefront-contracts/withdrawal';
import { orders, withdrawals } from '../database/schema.ts';
import { decodeOrderDocument, MerchandiseStoreFailure, query, whereScope } from './merchandise-store.ts';
import type { MerchandiseDb, StoreScope } from './merchandise-store.ts';

const WITHDRAWAL_READ_LIMIT = 100;
const WITHDRAWAL_MAX_READ_LIMIT = 250;

const resultOf = (
  row: typeof withdrawals.$inferSelect,
  outcome: StorefrontWithdrawalResult['outcome'],
): StorefrontWithdrawalResult => {
  const deadlineState = Schema.decodeUnknownOption(StorefrontWithdrawalDeadlineStateSchema)(row.deadlineState);
  const base = {
    outcome,
    submittedAt: DateTime.makeUnsafe(row.submittedAt),
    withdrawalId: WithdrawalIdSchema.make(row.id),
  };
  const withDeadlineState = Option.isSome(deadlineState) ? { ...base, deadlineState: deadlineState.value } : base;
  const withDeadlineAt =
    row.deadlineAt === null
      ? withDeadlineState
      : { ...withDeadlineState, deadlineAt: CalendarDateSchema.make(row.deadlineAt) };
  return row.deadlineReason === null ? withDeadlineAt : { ...withDeadlineAt, deadlineReason: row.deadlineReason };
};

const recordOf = (row: typeof withdrawals.$inferSelect): StorefrontWithdrawalRecord => {
  const deadlineState = Option.getOrThrow(
    Schema.decodeUnknownOption(StorefrontWithdrawalDeadlineStateSchema)(row.deadlineState),
  );
  const base = {
    customerEmail: row.customerEmail,
    customerName: row.customerName,
    deadlineState,
    declarationText: row.declarationText,
    id: WithdrawalIdSchema.make(row.id),
    orderId: OrderIdSchema.make(row.orderId),
    orderNumber: row.orderNumber,
    requestId: WithdrawalRequestIdSchema.make(row.requestId),
    submittedAt: DateTime.makeUnsafe(row.submittedAt),
  };
  const withDeadlineAt =
    row.deadlineAt === null ? base : { ...base, deadlineAt: CalendarDateSchema.make(row.deadlineAt) };
  const withReason =
    row.deadlineReason === null ? withDeadlineAt : { ...withDeadlineAt, deadlineReason: row.deadlineReason };
  return row.deliveryDate === null
    ? withReason
    : { ...withReason, deliveryDate: CalendarDateSchema.make(row.deliveryDate) };
};

/**
 * Records one guest's withdrawal statement for an order of this company. The entered order number and e-mail must
 * match the order; any mismatch (unknown order, foreign order, wrong e-mail) answers the same empty result, so no
 * private data or foreign order existence is revealed. The first statement for an order is stored once and repeated
 * declarations return the stored record without another row or another confirmation e-mail.
 */
export const submitStorefrontWithdrawal = Effect.fn('Merchandise.submitStorefrontWithdrawal')(
  function* submitStorefrontWithdrawal(
    db: MerchandiseDb,
    scope: StoreScope,
    command: SubmitStorefrontWithdrawalCommand,
    input: { readonly invocationId: string; readonly now: DateTime.Utc },
  ): Effect.fn.Return<StorefrontWithdrawalResult, MerchandiseStoreFailure> {
    const rows = yield* query(
      db
        .select({ document: orders.document })
        .from(orders)
        .where(and(whereScope(orders, scope), eq(orders.number, command.orderNumber), eq(orders.removed, false)))
        .limit(1),
      'Order for withdrawal could not be read',
    );
    const [row] = rows;
    if (row === undefined) {
      return { outcome: 'NOT_VERIFIED' };
    }
    const order = yield* decodeOrderDocument(row.document).pipe(
      Effect.mapError((cause) => new MerchandiseStoreFailure({ cause, reason: 'Stored order does not decode' })),
    );
    const email = command.customerEmail.trim().toLowerCase();
    const orderEmail = order.contact?.email?.trim().toLowerCase();
    if (orderEmail === undefined || orderEmail === '' || orderEmail !== email) {
      return { outcome: 'NOT_VERIFIED' };
    }
    const existingRows = yield* query(
      db
        .select()
        .from(withdrawals)
        .where(and(whereScope(withdrawals, scope), eq(withdrawals.orderId, order.id)))
        .limit(1),
      'Withdrawal could not be read',
    );
    const [existing] = existingRows;
    if (existing !== undefined) {
      return resultOf(existing, 'REPLAYED');
    }

    const submittedAtIso = DateTime.formatIso(input.now);
    const submittedAt = DateTime.toDateUtc(input.now);
    const facts = {
      billingCompany: order.billingCompany,
      channel: order.channel,
      erpState:
        order.erpState === undefined
          ? undefined
          : {
              shipments: (order.erpState.shipments ?? []).map((shipment) => ({
                deliveredAt: shipment.deliveredAt,
              })),
            },
      history: (order.history ?? []).map((entry) => ({
        after: entry.after,
        at: DateTime.formatIso(entry.at),
        kind: entry.kind,
      })),
      lines: order.lines.map((line) => ({ cut: line.cut })),
      status: order.status,
      withdrawalInstructionProvided: order.withdrawalInstructionProvided,
    } satisfies Parameters<typeof evaluateWithdrawalDeadline>[0];
    const evaluation = evaluateWithdrawalDeadline(facts, submittedAtIso);
    const declarationText = withdrawalDeclarationText({
      customerEmail: email,
      customerName: command.customerName,
      orderNumber: order.number,
      submittedAtLabel: withdrawalTimestampLabel(submittedAtIso),
    });
    const insert = {
      ...scope,
      createdAt: submittedAt,
      customerEmail: email,
      customerName: command.customerName,
      deadlineAt: evaluation.deadlineAt ?? null,
      deadlineReason: evaluation.deadlineReason,
      deadlineState: evaluation.deadlineState,
      declarationText,
      deliveryDate: evaluation.deliveryDate ?? null,
      id: input.invocationId,
      orderId: order.id,
      orderNumber: order.number,
      requestId: command.requestId,
      submittedAt,
    };
    const inserted = yield* query(
      db.insert(withdrawals).values(insert).onConflictDoNothing().returning(),
      'Withdrawal could not be written',
    );
    const [created] = inserted;
    if (created !== undefined) {
      return resultOf(created, 'RECORDED');
    }
    const raced = yield* query(
      db
        .select()
        .from(withdrawals)
        .where(and(whereScope(withdrawals, scope), eq(withdrawals.orderId, order.id)))
        .limit(1),
      'Withdrawal could not be read',
    );
    const [stored] = raced;
    return stored === undefined ? { outcome: 'NOT_VERIFIED' } : resultOf(stored, 'REPLAYED');
  },
);

/** Staff list of this company's withdrawal statements, newest first. */
export const readStorefrontWithdrawals = Effect.fn('Merchandise.readStorefrontWithdrawals')(
  function* readStorefrontWithdrawals(
    db: MerchandiseDb,
    scope: StoreScope,
    limit: number = WITHDRAWAL_READ_LIMIT,
  ): Effect.fn.Return<readonly StorefrontWithdrawalRecord[], MerchandiseStoreFailure> {
    const bounded = Math.min(Math.max(limit, 1), WITHDRAWAL_MAX_READ_LIMIT);
    const rows = yield* query(
      db
        .select()
        .from(withdrawals)
        .where(whereScope(withdrawals, scope))
        .orderBy(desc(withdrawals.submittedAt), desc(withdrawals.id))
        .limit(bounded),
      'Withdrawals could not be read',
    );
    return rows.map(recordOf);
  },
);
