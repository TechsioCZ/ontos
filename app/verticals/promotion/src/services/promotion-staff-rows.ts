import type { ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import type {
  PromotionStaffRecord,
  PromotionStaffState,
  VoucherStaffRecord,
} from '../../shared/domain/promotion-staff-record.ts';
import { PromotionMeaningSchema } from '../../shared/resources/promotion.ts';
import type { PromotionMeaning } from '../../shared/resources/promotion.ts';
import {
  lifecycleFacts,
  promotionDrafts,
  publishedPromotions,
  voucherDisableFacts,
  vouchers,
} from './persistence-schema.service.ts';

type Transaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The Promotions and Vouchers OntOS Search indexes, read by the owner statements one record of a write or one
 * first-build page at a time. A managed Promotion sells in exactly one company: every commercial scope names the
 * company it was created in, so the first one is the Promotion's company and the company of its Vouchers.
 */

/** One Promotion or Voucher staff record with the company it sells in (absent: none, so it is not indexed). */
export interface PromotionStaffRow<StaffRecord> {
  readonly legalEntityId: string | undefined;
  readonly record: StaffRecord;
}

/** The company a Promotion sells in. */
export const promotionLegalEntityOf = (meaning: Pick<PromotionMeaning, 'eligibility'>): string | undefined =>
  meaning.eligibility.commercialScopes[0]?.sellingLegalEntityId;

const decodeMeaning = Schema.decodeUnknownEffect(PromotionMeaningSchema);

/** The Promotions in the company `legalEntityId` only, when one is given. */
export const promotionMeaningInCompany = (
  meaning: typeof promotionDrafts.meaning | typeof publishedPromotions.meaning,
  legalEntityId: string | undefined,
) =>
  legalEntityId === undefined
    ? undefined
    : sql<boolean>`exists (
      select 1 from jsonb_array_elements(${meaning} -> 'eligibility' -> 'commercialScopes') as commercial_scope
      where commercial_scope ->> 'sellingLegalEntityId' = ${legalEntityId}
    )`;

const STATE_BY_FACT = { DISABLED: 'disabled', ENDED: 'ended', RETIRED: 'retired' } as const;
/** The later lifecycle fact wins in this order, as the Promotion's own lifecycle record reads it. */
const FACT_ORDER = ['RETIRED', 'ENDED', 'DISABLED'] as const;

/** The staff-visible state of a Promotion: its latest lifecycle fact, else published or draft. */
const stateOf = (published: boolean, facts: readonly { readonly kind: string }[]): PromotionStaffState => {
  const fact = FACT_ORDER.find((kind) => facts.some((candidate) => candidate.kind === kind));
  if (fact !== undefined) {
    return STATE_BY_FACT[fact];
  }
  return published ? 'published' : 'draft';
};

/** One Promotion's staff row from its stored draft, publication and lifecycle facts. */
const promotionStaffRow = (
  row: { readonly draftVersion: number; readonly promotionId: string; readonly publishedVersion: number | null },
  meaning: PromotionMeaning,
  facts: readonly { readonly kind: string; readonly version: number }[],
): PromotionStaffRow<PromotionStaffRecord> => ({
  legalEntityId: promotionLegalEntityOf(meaning),
  record: {
    name: meaning.displayName,
    promotionId: row.promotionId,
    state: stateOf(row.publishedVersion !== null, facts),
    version: Math.max(row.draftVersion, row.publishedVersion ?? 0, ...facts.map(({ version }) => version)),
  },
});

/** One first-build page of Promotions after `afterId`, each with its staff record and company. */
export const promotionStaffPage = Effect.fn('PromotionStaffRows.promotions')(function* promotionStaffPage(
  transaction: Transaction,
  tenantId: string,
  afterId: string | undefined,
  limit: number,
) {
  const rows = yield* transaction
    .select({
      draftMeaning: promotionDrafts.meaning,
      draftVersion: promotionDrafts.version,
      promotionId: promotionDrafts.promotionId,
      publishedMeaning: publishedPromotions.meaning,
      publishedVersion: publishedPromotions.version,
    })
    .from(promotionDrafts)
    .leftJoin(
      publishedPromotions,
      and(
        eq(publishedPromotions.tenantId, promotionDrafts.tenantId),
        eq(publishedPromotions.promotionId, promotionDrafts.promotionId),
      ),
    )
    .where(
      and(
        eq(promotionDrafts.tenantId, tenantId),
        afterId === undefined ? undefined : gt(promotionDrafts.promotionId, afterId),
      ),
    )
    .orderBy(asc(promotionDrafts.promotionId))
    .limit(limit);
  const ids = rows.map(({ promotionId }) => promotionId);
  const facts =
    ids.length === 0
      ? []
      : yield* transaction
          .select({
            kind: lifecycleFacts.kind,
            promotionId: lifecycleFacts.promotionId,
            version: lifecycleFacts.version,
          })
          .from(lifecycleFacts)
          .where(and(eq(lifecycleFacts.tenantId, tenantId), inArray(lifecycleFacts.promotionId, ids)));
  const factsOf = (promotionId: string) => facts.filter((fact) => fact.promotionId === promotionId);
  return yield* Effect.all(
    rows.map((row) =>
      decodeMeaning(row.publishedMeaning ?? row.draftMeaning).pipe(
        Effect.map((meaning) => promotionStaffRow(row, meaning, factsOf(row.promotionId))),
      ),
    ),
    { concurrency: 1 },
  );
});

/**
 * The Vouchers of published Promotions in the company `legalEntityId` (every company when absent) that `where`
 * selects, in id order: each with its code, disabled state and its Promotion's name and company.
 */
export const voucherStaffRows = Effect.fn('PromotionStaffRows.vouchers')(function* voucherStaffRows(
  transaction: Transaction,
  tenantId: string,
  legalEntityId: string | undefined,
  where: SQL | undefined,
  limit: number,
) {
  const rows = yield* transaction
    .select({
      code: vouchers.normalizedCode,
      disabled: isNotNull(voucherDisableFacts.voucherId).mapWith(Boolean),
      meaning: publishedPromotions.meaning,
      promotionId: vouchers.promotionId,
      voucherId: vouchers.voucherId,
    })
    .from(vouchers)
    .innerJoin(
      publishedPromotions,
      and(
        eq(publishedPromotions.tenantId, vouchers.tenantId),
        eq(publishedPromotions.promotionId, vouchers.promotionId),
      ),
    )
    .leftJoin(
      voucherDisableFacts,
      and(eq(voucherDisableFacts.tenantId, vouchers.tenantId), eq(voucherDisableFacts.voucherId, vouchers.voucherId)),
    )
    .where(
      and(
        eq(vouchers.tenantId, tenantId),
        promotionMeaningInCompany(publishedPromotions.meaning, legalEntityId),
        where,
      ),
    )
    .orderBy(asc(vouchers.voucherId))
    .limit(limit);
  return yield* Effect.all(
    rows.map(({ meaning, ...row }) =>
      decodeMeaning(meaning).pipe(
        Effect.map((decoded): PromotionStaffRow<VoucherStaffRecord> => ({
          legalEntityId: promotionLegalEntityOf(decoded),
          record: { ...row, promotionName: decoded.displayName },
        })),
      ),
    ),
    { concurrency: 1 },
  );
});

/** The Voucher `voucherId`, for the staff entry write of the transaction that changed it. */
export const voucherStaffRow = (transaction: Transaction, tenantId: string, voucherId: string) =>
  voucherStaffRows(transaction, tenantId, undefined, eq(vouchers.voucherId, voucherId), 1);

/** One first-build page of Vouchers after `afterId`. */
export const voucherStaffPage = (
  transaction: Transaction,
  tenantId: string,
  afterId: string | undefined,
  limit: number,
) =>
  voucherStaffRows(
    transaction,
    tenantId,
    undefined,
    afterId === undefined ? undefined : gt(vouchers.voucherId, afterId),
    limit,
  );
