import './server-only.ts';

/** Consumes the public Storefront API. */
export const STOREFRONT_D24_ENTRY = '@app/storefront-foundation/d24' as const;

export { STOREFRONT_SERVER_ONLY_MARKER } from './server-only.ts';
export { StorefrontCredentialRejectedError } from './storefront-credential-rejected-error.ts';
export { StorefrontTokenUnavailableError } from './storefront-token-unavailable-error.ts';
export { StorefrontTokenProvider } from './token-provider.ts';
export type { StorefrontTokenError, StorefrontTokenProviderService, TokenSeller } from './token-provider.ts';
export { CallLimits, STOREFRONT_API_MAXIMUM_IN_FLIGHT, STOREFRONT_API_RATE } from './call-limits.ts';
export type { CallLimitsOptions, CallLimitsService } from './call-limits.ts';
export { OwnerUnavailableRetryError, retryAfterOfUnavailable } from './owner-unavailable-retry-error.ts';
export {
  d24PageLayer,
  D24PageScope,
  pageBudgetExceeded,
  PAGE_CALL_BUDGET_SPENT,
  withD24Page,
  withNewD24Page,
} from './d24-page.ts';
export type { D24PageValue } from './d24-page.ts';
export { D24Reader } from './d24-reader.ts';
export type { D24Read, D24ReaderService, D24Result, StorefrontApiClient } from './d24-reader.ts';
export { D24_OPERATIONS, DECLARED_CODES, DISPOSITION_OF_CODE, dispositionOf, isDeclaredFor } from './outcomes.ts';
export type { ApiRefusal, D24Operation, Disposition } from './outcomes.ts';
export { D24HostAdmission } from './host-admission.ts';
export { readLocalizedResource, resourceOperation } from './localized-resource.ts';
export { D24DisclosureGate } from './disclosure-gate.ts';
export { StorefrontOwnerFacts } from './owner-facts.ts';
export { RetailPriceReads } from './retail-price-reads.ts';
export type { RetailPriceAnswer, RetailPriceQuery, RetailPriceReadsService } from './retail-price-reads.ts';
