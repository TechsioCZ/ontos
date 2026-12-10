// Promotion publishes this kernel through its contracts package; the owner keeps its local path.
export {
  VoucherIdSchema,
  NormalizedVoucherCodeSchema,
  VoucherRecordSchema,
  VoucherTenantRecordSchema,
  ProductVoucherChoiceSchema,
  VoucherChoicesSchema,
  VoucherChoiceTransitionSchema,
  VoucherRefSchema,
  ProvisionVoucherPayloadSchema,
  ProvisionVoucherResultSchema,
  DisableVoucherPayloadSchema,
  DisableVoucherResultSchema,
  voucherResourceDescriptor,
} from '@app/promotion-contracts/resources/voucher';
export type {
  VoucherRecord,
  VoucherTenantRecord,
  VoucherChoices,
  VoucherChoiceTransition,
  VoucherRef,
} from '@app/promotion-contracts/resources/voucher';
