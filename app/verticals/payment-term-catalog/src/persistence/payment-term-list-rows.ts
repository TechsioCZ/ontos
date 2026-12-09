import { defineScopedRoutine } from '@app/core-runtime';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

import { ListedPaymentTermSchema } from '../../shared/apis/list-payment-terms.ts';
import { PaymentTermCatalogPersistenceUnavailable } from './errors.ts';

/**
 * One listed Payment Term with its latest revision, as the staff LIST read and its OntOS Search entry show it, its
 * legal entity and `version`: the count of its append-only changes (canonical decimal text).
 */
export const PaymentTermListRowSchema = Schema.Struct({
  ...ListedPaymentTermSchema.fields,
  legalEntityId: LegalEntityIdSchema,
  version: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
});
export type PaymentTermListRow = typeof PaymentTermListRowSchema.Type;

/**
 * `payment_term_catalog.list_payment_terms`: a page after a Payment Term id, or one Payment Term, of the session's
 * legal entity, or of every legal entity of the tenant under a tenant-wide session.
 */
const listPaymentTermsRoutine = defineScopedRoutine({
  name: 'list_payment_terms',
  ownerModuleKey: 'payment.term-catalog',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({ payload: PaymentTermListRowSchema }),
  routineKey: 'catalog.list-payment-terms',
  schema: 'payment_term_catalog',
});

type RoutineTransaction = Pick<ScopedTransactionExecutor, 'invoke'>;

const unavailable = (cause: unknown) => {
  const failure = new PaymentTermCatalogPersistenceUnavailable({
    code: 'payment_term_catalog_persistence_unavailable',
    reason: 'Payment Term Catalog persistence is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

const invokeList = (
  transaction: RoutineTransaction,
  afterPaymentTermId: string | null,
  paymentTermId: string | null,
  limit: number,
): Effect.Effect<readonly PaymentTermListRow[], PaymentTermCatalogPersistenceUnavailable> =>
  transaction.invoke(listPaymentTermsRoutine, [afterPaymentTermId, paymentTermId, limit]).pipe(
    Effect.map((rows) => rows.map(({ payload }) => payload)),
    Effect.mapError(unavailable),
  );

/** At most `limit` Payment Terms of the session after `afterPaymentTermId`, in Payment Term id order. */
export const listPaymentTermPage = (
  transaction: RoutineTransaction,
  afterPaymentTermId: string | undefined,
  limit: number,
): Effect.Effect<readonly PaymentTermListRow[], PaymentTermCatalogPersistenceUnavailable> =>
  invokeList(transaction, afterPaymentTermId ?? null, null, limit);

/** The listed facts of one Payment Term of the session, when it exists. */
export const findPaymentTermListRow = (
  transaction: RoutineTransaction,
  paymentTermId: string,
): Effect.Effect<Option.Option<PaymentTermListRow>, PaymentTermCatalogPersistenceUnavailable> =>
  invokeList(transaction, null, paymentTermId, 1).pipe(Effect.map(([row]) => Option.fromUndefinedOr(row)));
