import type { OperationalScope } from '@app/core-runtime';
import type {
  CoreSearchStaffWriters,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import { withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect } from 'effect';

import type { PromotionStaffRecord, VoucherStaffRecord } from '../../shared/domain/promotion-staff-record.ts';
import { upsertPromotionStaffIndexEntry } from '../search/promotion.staff-index.ts';
import type { PromotionStaffIndexEntry } from '../search/promotion.staff-index.ts';
import { upsertVoucherStaffIndexEntry } from '../search/voucher.staff-index.ts';
import type { VoucherStaffIndexEntry } from '../search/voucher.staff-index.ts';
import type { PromotionLifecycleRecord } from './lifecycle.service.ts';
import { promotionLegalEntityId, promotionStaffRecord } from './promotion-staff-record.ts';
import type { PromotionStaffRow } from './promotion-staff-rows.ts';

/*
 * Promotions (`commerce.promotion.promotion`) and Vouchers (`commerce.promotion.voucher`) in the OntOS Search staff
 * corpus. A managed Promotion sells in exactly one company (every commercial scope names the company it was created
 * in), so each entry names that company and Core decides it under the record's detail read in that company:
 * `commerce.promotion.promotion.read` shows a Promotion's name and state, `commerce.promotion.voucher.read` a
 * Voucher's code, state and Promotion name. A Promotion is found by its name, a Voucher by its code (as text, so a
 * typed prefix finds it, and as an exact code) and by its Promotion's name.
 *
 * Writes, each in the transaction of its business change: creating, editing and succeeding a draft, publishing,
 * disabling, ending and retiring a Promotion (its technical version is the entry version), and provisioning and
 * disabling a Voucher (version 1, then 2: a disabled Voucher never returns). A Promotion stays searchable in every
 * state, which its entry shows; a Voucher stays searchable once disabled, so staff can find why a code is refused.
 */

const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });

/** The staff entry of one Promotion in the company it sells in. */
export const promotionStaffIndexEntry = (
  record: PromotionStaffRecord,
  legalEntityId: string,
): PromotionStaffIndexEntry => ({
  fields: { name: shown(record.name), state: shown(record.state) },
  legalEntityId,
  listAccess: { recordKey: record.promotionId },
  resourceId: record.promotionId,
  title: record.name,
  version: String(record.version),
});

/** The staff entry of one Voucher in its Promotion's company. */
export const voucherStaffIndexEntry = (record: VoucherStaffRecord, legalEntityId: string): VoucherStaffIndexEntry => ({
  fields: {
    code: shown(record.code),
    promotionName: shown(record.promotionName),
    state: shown(record.disabled ? 'disabled' : 'active'),
    voucherCode: [shown(record.code)],
  },
  legalEntityId,
  listAccess: { recordKey: record.voucherId },
  resourceId: record.voucherId,
  title: record.code,
  version: record.disabled ? '2' : '1',
});

const logRefusal = (refusal: { readonly _tag: string }) =>
  Effect.logWarning('A Promotion staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: refusal._tag }),
  );

/**
 * Writes the staff entry of the Promotion `record` as the business transaction `transaction` just stored it; a refused
 * write fails the change with the owner's `unavailable` failure, so the Promotion and its entry commit together.
 */
export const writePromotionStaffEntry = <Failure>(
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  record: PromotionLifecycleRecord,
  unavailable: (cause: { readonly _tag: string }) => Failure,
): Effect.Effect<void, Failure, CoreSearchStaffWriters> => {
  const legalEntityId = promotionLegalEntityId(record);
  return legalEntityId === undefined
    ? Effect.void
    : withStaffWriterOf(
        transaction,
        upsertPromotionStaffIndexEntry(promotionStaffIndexEntry(promotionStaffRecord(record), legalEntityId), scope),
      ).pipe(Effect.tapError(logRefusal), Effect.mapError(unavailable), Effect.asVoid);
};

/** Writes the staff entries of the Vouchers `records`, each in its Promotion's company, in `transaction`. */
export const writeVoucherStaffEntries = <Failure>(
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  records: readonly PromotionStaffRow<VoucherStaffRecord>[],
  unavailable: (cause: { readonly _tag: string }) => Failure,
): Effect.Effect<void, Failure, CoreSearchStaffWriters> =>
  withStaffWriterOf(
    transaction,
    Effect.forEach(
      records,
      ({ legalEntityId, record }) =>
        legalEntityId === undefined
          ? Effect.void
          : upsertVoucherStaffIndexEntry(voucherStaffIndexEntry(record, legalEntityId), scope),
      { concurrency: 1, discard: true },
    ),
  ).pipe(Effect.tapError(logRefusal), Effect.mapError(unavailable));
