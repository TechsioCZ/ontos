import type { PromotionStaffRecord, PromotionStaffState } from '../../shared/domain/promotion-staff-record.ts';
import type { PromotionLifecycleRecord } from './lifecycle.service.ts';

/** The staff-visible state of a Promotion: its last recorded lifecycle fact, else published or draft. */
const stateOf = (record: PromotionLifecycleRecord): PromotionStaffState => {
  if (record.retiredAt !== undefined) {
    return 'retired';
  }
  if (record.endedAt !== undefined) {
    return 'ended';
  }
  if (record.disabledAt !== undefined) {
    return 'disabled';
  }
  return record.status === 'PUBLISHED' ? 'published' : 'draft';
};

/** A Promotion as its staff detail read opens it and OntOS Search indexes it. */
export const promotionStaffRecord = (record: PromotionLifecycleRecord): PromotionStaffRecord => ({
  name: record.meaning.displayName,
  promotionId: record.promotionId,
  state: stateOf(record),
  version: record.technicalVersion,
});

/**
 * The company a Promotion sells in: every commercial scope of a managed Promotion names the selected company it was
 * created in (`validatePromotionManagementScope`), so the first one is the Promotion's company.
 */
export const promotionLegalEntityId = (record: Pick<PromotionLifecycleRecord, 'meaning'>): string | undefined =>
  record.meaning.eligibility.commercialScopes[0]?.sellingLegalEntityId;
