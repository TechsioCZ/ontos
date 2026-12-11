import type { OperationContextUnavailable, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriteFailure } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Context, Effect, Option, Predicate } from 'effect';

import { PaymentTermCatalogPersistenceUnavailable } from '../persistence/errors.ts';
import { paymentTermCatalogPersistenceForScope } from '../persistence/payment-term-catalog-persistence.ts';
import type { PaymentTermCatalogPersistence } from '../persistence/payment-term-catalog-persistence.ts';
import { findPaymentTermListRow, listPaymentTermPage } from '../persistence/payment-term-list-rows.ts';
import type { PaymentTermListRow } from '../persistence/payment-term-list-rows.ts';
import { paymentTermSourcePersistenceForScope } from '../persistence/payment-term-source-persistence.ts';
import type { PaymentTermSourcePersistence } from '../persistence/payment-term-source-persistence.ts';
import {
  backfillPaymentTermStaffIndexEntry,
  paymentTermStaffIndexUnit,
  tombstonePaymentTermStaffIndexEntry,
  upsertPaymentTermStaffIndexEntry,
} from '../search/payment-term.staff-index.ts';
import type {
  PaymentTermStaffIndexContradictoryGrants,
  PaymentTermStaffIndexEntry,
} from '../search/payment-term.staff-index.ts';

/*
 * The Payment Term unit (`payment.term-catalog.payment-term`) of the OntOS Search staff corpus. A Payment Term is
 * listed under the legal-entity scoped staff LIST read `payment.term-catalog.payment-term.list`, which lists every
 * Payment Term of the selected legal entity, so an entry carries the term's legal entity and only the Payment Term id
 * as its record key. It shows what that list shows: the name (title and hit title), the description (body) and the
 * business code (exact code), all of the latest revision. Every Action that changes a Payment Term writes the entry
 * in the same transaction; a retired term and a term reconciled into an alias are tombstoned and the first build skips
 * them. The entry's version counts the term's append-only changes.
 */

/** Every indexed fact is shown in the Payment Term list to every caller who may list the legal entity's terms. */
const SHOWN = { display: true, match: true } as const;

/** Whether a listed Payment Term is searched: neither retired nor reconciled into an alias of another term. */
const isSearched = (paymentTerm: PaymentTermListRow): boolean =>
  paymentTerm.lifecycleState === 'ACTIVE' && !paymentTerm.aliased;

/** The staff entry of one listed Payment Term. */
export const paymentTermStaffIndexEntry = (paymentTerm: PaymentTermListRow): PaymentTermStaffIndexEntry => ({
  fields: {
    code: [{ grants: SHOWN, value: paymentTerm.code }],
    description: { grants: SHOWN, value: paymentTerm.description },
    name: { grants: SHOWN, value: paymentTerm.name },
  },
  legalEntityId: paymentTerm.legalEntityId,
  listAccess: { recordKey: paymentTerm.paymentTermId },
  resourceId: paymentTerm.paymentTermId,
  title: paymentTerm.name,
  version: paymentTerm.version,
});

const unavailable = () =>
  new PaymentTermCatalogPersistenceUnavailable({
    code: 'payment_term_catalog_persistence_unavailable',
    reason: 'Payment Term Catalog persistence is temporarily unavailable',
  });

/** A refused staff write fails the Payment Term change: the term and its entry commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | PaymentTermStaffIndexContradictoryGrants) =>
  Effect.logWarning('A Payment Term staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(Effect.fail(unavailable())),
  );

/**
 * Writes the staff entry of the Payment Term `paymentTermId` in the business transaction `transaction`, from the term
 * as that transaction left it, so the entry changes in the commit that changes the term.
 */
export const writePaymentTermStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  paymentTermId: string,
): Effect.Effect<void, PaymentTermCatalogPersistenceUnavailable, CoreSearchStaffWriters> =>
  findPaymentTermListRow(transaction, paymentTermId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (paymentTerm) =>
          withStaffWriterOf(
            transaction,
            isSearched(paymentTerm)
              ? upsertPaymentTermStaffIndexEntry(paymentTermStaffIndexEntry(paymentTerm), scope)
              : tombstonePaymentTermStaffIndexEntry(
                  paymentTerm.paymentTermId,
                  paymentTerm.version,
                  paymentTerm.legalEntityId,
                  scope,
                ),
          ).pipe(
            Effect.asVoid,
            Effect.catchTags({
              CoreSearchProjectionInvalid: refused,
              CoreSearchProjectionUnavailable: refused,
              CoreSearchStaffNotProvisioned: refused,
              PaymentTermStaffIndexContradictoryGrants: refused,
            }),
          ),
      }),
    ),
  );

/** The staff entry writer of one Action transaction, on the staff writers the Action runtime provides. */
const staffEntryWriter = Effect.fn('PaymentTermStaffIndex.entryWriter')(function* staffEntryWriter(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) {
  const writers = Context.make(CoreSearchStaffWriters, yield* CoreSearchStaffWriters);
  return (...paymentTermIds: readonly string[]) =>
    Effect.forEach(paymentTermIds, (paymentTermId) => writePaymentTermStaffEntry(transaction, scope, paymentTermId), {
      concurrency: 1,
      discard: true,
    }).pipe(Effect.provideContext(writers));
});

/**
 * The Payment Term persistence of the Payment Term Actions: every change (create, correct, retire, reconcile) also
 * writes the changed terms' staff entries in the same transaction.
 */
export const paymentTermStaffSearchedPersistenceForScope = Effect.fn('PaymentTermStaffIndex.actionPersistence')(
  function* paymentTermStaffSearchedPersistenceForScope(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
  ): Effect.fn.Return<PaymentTermCatalogPersistence, OperationContextUnavailable, CoreSearchStaffWriters> {
    const [persistence, writeEntries] = yield* Effect.all(
      [paymentTermCatalogPersistenceForScope(transaction, scope), staffEntryWriter(transaction, scope)],
      { concurrency: 1 },
    );
    const searched: PaymentTermCatalogPersistence = {
      ...persistence,
      correct: (input) => persistence.correct(input).pipe(Effect.tap(() => writeEntries(input.paymentTermId))),
      create: (input) =>
        persistence
          .create(input)
          .pipe(
            Effect.tap((outcome) =>
              Predicate.isTagged(outcome, 'created')
                ? writeEntries(outcome.definition.paymentTermRef.resourceId)
                : Effect.void,
            ),
          ),
      reconcile: (input) =>
        persistence
          .reconcile(input)
          .pipe(Effect.tap(() => writeEntries(input.aliasPaymentTermId, input.canonicalPaymentTermId))),
      retire: (input) => persistence.retire(input).pipe(Effect.tap(() => writeEntries(input.paymentTermId))),
    };
    return Object.freeze(searched);
  },
);

/** The source persistence of the source Actions: an accepted statement writes its term's staff entry. */
export const paymentTermStaffSearchedSourcePersistenceForScope = Effect.fn(
  'PaymentTermStaffIndex.sourceActionPersistence',
)(function* paymentTermStaffSearchedSourcePersistenceForScope(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
): Effect.fn.Return<PaymentTermSourcePersistence, OperationContextUnavailable, CoreSearchStaffWriters> {
  const [persistence, writeEntries] = yield* Effect.all(
    [paymentTermSourcePersistenceForScope(transaction, scope), staffEntryWriter(transaction, scope)],
    { concurrency: 1 },
  );
  const searched: PaymentTermSourcePersistence = {
    ...persistence,
    acceptSourceStatement: (input) =>
      persistence
        .acceptSourceStatement(input)
        .pipe(
          Effect.tap(({ result }) =>
            Predicate.isTagged(result, 'ACCEPTED')
              ? writeEntries(result.definition.paymentTermRef.resourceId)
              : Effect.void,
          ),
        ),
  };
  return Object.freeze(searched);
});

/** Payment Terms backfilled per short tenant-wide transaction of the first build. */
const PAYMENT_TERM_STAFF_BUILD_PAGE_SIZE = 200;

/**
 * The first build of the Payment Term unit in every Tenant Core provisioned it in. It runs tenant-wide, so the owner
 * routine lists every legal entity's terms and each entry names its own legal entity.
 */
export const PaymentTermStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (paymentTerm: PaymentTermListRow, rebuildEpoch, scope) =>
    isSearched(paymentTerm)
      ? backfillPaymentTermStaffIndexEntry(paymentTermStaffIndexEntry(paymentTerm), rebuildEpoch, scope)
      : Effect.void,
  pageSize: PAYMENT_TERM_STAFF_BUILD_PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: listPaymentTermPage,
  resourceId: (paymentTerm) => paymentTerm.paymentTermId,
  unit: paymentTermStaffIndexUnit,
});
