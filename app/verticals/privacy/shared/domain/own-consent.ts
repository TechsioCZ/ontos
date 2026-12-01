// The customer-facing payload and result live in the contract package: the storefront edge may import only packages.
export {
  OwnConsentWithdrawPayloadSchema,
  OwnConsentWithdrawResultSchema,
} from '@app/privacy-contracts/domain/own-consent';
export type { OwnConsentWithdrawPayload, OwnConsentWithdrawResult } from '@app/privacy-contracts/domain/own-consent';
