import type { VerifyGuestDiscoveryCoverageRequest } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import type {
  GuestStorefrontDiscoveryContext,
  guestStorefrontDiscoveryContextOperation,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { OperationalScope } from '@app/core-runtime';
import {
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  isVerifiedGatewayPrincipalContext,
  readVerifiedGatewayActor,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { CallForbiddenSchema, callAnswer } from '@app/core-runtime/sdk';
import type { CallFailure, DeclaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { readNow } from '../query/read-clock.ts';

export type GuestAdmissionContext = Pick<
  ReadRunContext<unknown, { guest: DeclaredCall<typeof guestStorefrontDiscoveryContextOperation> }, NoAccessQuestions>,
  'call' | 'scope'
>;

/** The only app the Shell may sign as the immediate caller of a Guest discovery read. */
const storefrontEdgeApp = 'commerce-storefront-api';

const denied = () =>
  new ReadPermissionDenied({
    code: 'read_permission_denied',
    reason: 'Storefront discovery is outside the trusted scope',
  });

const SearchFailureStageSchema = Schema.Literals([
  'RetailInventoryUnavailable',
  'RetailInventoryRecheckFailed',
  'RetailDisclosureInputInvalid',
  'RetailDisclosureScopeMismatch',
  'RetailProofExpired',
  'RetailDisclosureAnswerInvalid',
  'RetailDisclosureEvidenceMismatch',
  'RetailDisclosureIncomplete',
  'RetailDisclosureNotCurrent',
  'RetailPricingInputInvalid',
  'RetailPricingPrerequisiteFailed',
  'RetailPricingAnswerInvalid',
  'RetailPricingOwnerUnavailable',
  'RetailPricingMismatch',
  'RetailPricingNotCurrent',
  'RetailLanguageInvalid',
  'RetailOwnerUnavailable',
  'RetailContextInvalid',
  'RetailScopeMismatch',
  'RetailNotCurrent',
  'GuestUnavailable',
  'GuestScopeMismatch',
  'GuestNotCurrent',
  'GuestBoundaryExpired',
  'InventoryChangedEpoch',
  'InventoryInvalidChain',
  'InventoryOwnerUnavailable',
  'InventoryPageBudget',
  'DisclosureInputInvalid',
  'DisclosureContextMismatch',
  'DisclosureInclusionInvalid',
  'TitleIdentityMismatch',
  'TitleLocalizationMismatch',
  'InventoryFenceMismatch',
  'QueryRuntimeAbsent',
  'QueryInvalid',
  'QueryProjectionUnavailable',
  'QueryHitMismatch',
  'SliceMissing',
  'LaneNotServing',
  'LaneExpired',
  'CoverageStale',
  'CatalogStale',
  'CoreUnavailable',
  'CorePageDatabase',
  'CorePageDecode',
  'CorePageUnavailable',
  'CorePageLexical',
  'ListingOutcomeUnavailable',
  'PagePricingUnavailable',
  'WithdrawalCompleteInput',
  'WithdrawalProofChanged',
  'CursorRestart',
  // The storefront fast path (query/fast-path.ts): its memoized lane or admission moved (the read runs again), or its
  // fence statement could not decide (the read takes the full path); a governed transaction that did not run; a
  // verified page whose release window closed before it was released.
  'FastLaneMoved',
  'FastAdmissionMoved',
  'FastUndecided',
  'TransactionUnavailable',
  'ReleaseWindowClosed',
]);
type SearchFailureStage = typeof SearchFailureStageSchema.Type;
const SearchCallNameSchema = Schema.Literals([
  'RetailAdmission',
  'RetailDisclosure',
  'RetailPricing',
  'Guest',
  'Inventory',
  'Disclosure',
  'Title',
  'InventoryFence',
]);
type SearchCallName = typeof SearchCallNameSchema.Type;
const knownCallReasons = new Map<
  string,
  | 'DelegationUnavailable'
  | 'ProviderUnreachable'
  | 'InvalidRequest'
  | 'InvalidAnswer'
  | 'MissingRequirement'
  | 'CompositionMismatch'
  | 'CallerNotAdmitted'
  | 'CallBudget'
>([
  ['The gateway did not delegate a credential for this call', 'DelegationUnavailable'],
  ['The provider could not be reached', 'ProviderUnreachable'],
  ['The call input does not match the operation request', 'InvalidRequest'],
  ['The provider answer does not match the operation response', 'InvalidAnswer'],
  ['The call requirement is unresolved: not_declared', 'MissingRequirement'],
  ['The call requirement is unresolved: provider_mismatch', 'MissingRequirement'],
  ['The call requirement is unresolved: lease_mismatch', 'CompositionMismatch'],
  ['The gateway delegated under another composition revision', 'CompositionMismatch'],
  ['The requirement does not permit this execution as caller', 'CallerNotAdmitted'],
  ['The execution has spent its call budget', 'CallBudget'],
]);
const SearchCorrelationSchema = Schema.String.check(Schema.isUUID());
export const describeProductSearchCallFailure = (call: SearchCallName, outcome: CallFailure) =>
  `${call}${knownCallReasons.get(outcome.reason) ?? outcome._tag}` as const;

type FailureStage = SearchFailureStage | ReturnType<typeof describeProductSearchCallFailure>;

export const logProductSearchFailure = (scope: OperationalScope, stage: FailureStage) =>
  Schema.is(SearchCorrelationSchema)(scope.correlationId)
    ? Effect.logWarning(`storefront-read-failure ${scope.correlationId} ${stage}`)
    : Effect.void;

export const productSearchUnavailable = (scope: OperationalScope, stage: FailureStage, cause?: unknown) => {
  const error = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'Current storefront discovery could not be established',
  });
  const failure = Effect.fail(
    cause === undefined ? error : Object.defineProperty(error, 'cause', { value: Redacted.make(cause) }),
  );
  return logProductSearchFailure(scope, stage).pipe(Effect.andThen(failure));
};

const matchesGuestScope = (
  admitted: GuestStorefrontDiscoveryContext,
  scope: OperationalScope,
  languageTag: string,
  requestedMarketId: NonNullable<VerifyGuestDiscoveryCoverageRequest['requestedMarketId']> | undefined,
) =>
  admitted.tenantId === scope.tenantId &&
  admitted.sellingLegalEntityId === scope.legalEntityId &&
  admitted.storefrontAppId === scope.trustedStorefrontId &&
  (scope.trustedStorefrontResourceId === undefined ||
    admitted.materialBasis?.storefrontApplicationId === scope.trustedStorefrontResourceId) &&
  admitted.channel === 'B2C' &&
  admitted.languageTag === Intl.getCanonicalLocales(languageTag)[0] &&
  (requestedMarketId === undefined || admitted.marketId === requestedMarketId);

/**
 * The local half of admission: the seller and storefront a Shell-signed storefront edge relays for its staff-namespace
 * API-key subject, or none for any other caller.
 */
export const storefrontEdgeRelay = (
  scope: OperationalScope,
): { readonly legalEntityId: string; readonly storefrontAppId: string } | undefined =>
  isVerifiedGatewayPrincipalContext(scope) &&
  readVerifiedGatewayActor(scope)?.appId === storefrontEdgeApp &&
  scope.authMethod === 'api_key' &&
  scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID &&
  scope.trustedStorefrontId !== undefined &&
  scope.legalEntityId !== undefined
    ? { legalEntityId: scope.legalEntityId, storefrontAppId: scope.trustedStorefrontId }
    : undefined;

/**
 * Only the storefront edge relaying its D24 managed storefront client is admitted: a Shell-signed
 * immediate actor and a staff-namespace API-key subject with a signed seller and storefront. The
 * subject's active `commerce.storefront-client` enrollment is checked by the governed read boundary.
 */
export const admitStorefrontGuest = Effect.fn('CommerceSearch.admitStorefrontGuest')(function* admitStorefrontGuest(
  languageTag: string,
  context: GuestAdmissionContext,
  requestedMarketId?: NonNullable<VerifyGuestDiscoveryCoverageRequest['requestedMarketId']>,
) {
  const { scope } = context;
  const relay = storefrontEdgeRelay(scope);
  if (relay === undefined) {
    return yield* denied();
  }

  const payload = {
    channel: 'B2C' as const,
    languageTag,
    storefrontAppId: relay.storefrontAppId,
    tenantId: scope.tenantId,
  };
  const answer = yield* context.call(
    'guest',
    requestedMarketId === undefined ? payload : { ...payload, marketId: requestedMarketId },
  );
  const guest = Option.getOrUndefined(callAnswer(answer));
  if (Schema.is(CallForbiddenSchema)(answer) || guest?.outcome === 'DENIED') {
    return yield* denied();
  }
  if (!('value' in answer)) {
    return yield* productSearchUnavailable(scope, describeProductSearchCallFailure('Guest', answer));
  }
  if (guest?.outcome !== 'ADMITTED') {
    return yield* productSearchUnavailable(scope, 'GuestUnavailable');
  }
  const admitted = guest.context;
  const now = yield* readNow;
  if (!matchesGuestScope(admitted, scope, languageTag, requestedMarketId)) {
    return yield* productSearchUnavailable(scope, 'GuestScopeMismatch');
  }
  // The answer arrived after the call was issued, so its own instant needs no check. Only the exclusive applicability boundary the owner names ends the admission.
  if (
    admitted.nextApplicabilityBoundary !== undefined &&
    DateTime.Order(now, admitted.nextApplicabilityBoundary) >= 0
  ) {
    return yield* productSearchUnavailable(scope, 'GuestNotCurrent');
  }
  return admitted;
});
