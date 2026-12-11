import { staffOwnerFirstBuildSweep } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Layer } from 'effect';

import type { PromotionStaffRecord, VoucherStaffRecord } from '../../shared/domain/promotion-staff-record.ts';
import { backfillPromotionStaffIndexEntry, promotionStaffIndexUnit } from '../search/promotion.staff-index.ts';
import { backfillVoucherStaffIndexEntry, voucherStaffIndexUnit } from '../search/voucher.staff-index.ts';
import { promotionStaffIndexEntry, voucherStaffIndexEntry } from './promotion-staff-index.service.ts';
import { promotionStaffPage, voucherStaffPage } from './promotion-staff-rows.ts';
import type { PromotionStaffRow } from './promotion-staff-rows.ts';

/** Records backfilled per short Tenant transaction of a first build. */
const PAGE_SIZE = 200;

/** The first builds of the Promotion and Voucher units in every Tenant Core provisioned them in. */
export const PromotionStaffFirstBuildLive = Layer.mergeAll(
  staffOwnerFirstBuildSweep({
    backfill: ({ legalEntityId, record }: PromotionStaffRow<PromotionStaffRecord>, rebuildEpoch, scope) =>
      legalEntityId === undefined
        ? Effect.void
        : backfillPromotionStaffIndexEntry(promotionStaffIndexEntry(record, legalEntityId), rebuildEpoch, scope),
    pageSize: PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c012',
    readPage: (transaction, afterId, limit) =>
      promotionStaffPage(transaction, transaction.scope.tenantId, afterId, limit),
    resourceId: ({ record }) => record.promotionId,
    unit: promotionStaffIndexUnit,
  }),
  staffOwnerFirstBuildSweep({
    backfill: ({ legalEntityId, record }: PromotionStaffRow<VoucherStaffRecord>, rebuildEpoch, scope) =>
      legalEntityId === undefined
        ? Effect.void
        : backfillVoucherStaffIndexEntry(voucherStaffIndexEntry(record, legalEntityId), rebuildEpoch, scope),
    pageSize: PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c013',
    readPage: (transaction, afterId, limit) =>
      voucherStaffPage(transaction, transaction.scope.tenantId, afterId, limit),
    resourceId: ({ record }) => record.voucherId,
    unit: voucherStaffIndexUnit,
  }),
);
