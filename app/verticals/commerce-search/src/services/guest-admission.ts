import type { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { ReadHandlerUnavailable, ReadPermissionDenied, isVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { CallForbiddenSchema, callAnswer } from '@app/core-runtime/sdk';
import type { DeclaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';

type GuestAdmissionContext = Pick<
  ReadRunContext<unknown, { guest: DeclaredCall<typeof guestStorefrontDiscoveryContextOperation> }, NoAccessQuestions>,
  'call' | 'scope'
>;

const denied = () =>
  new ReadPermissionDenied({
    code: 'read_permission_denied',
    reason: 'Storefront discovery is outside the trusted scope',
  });

export const productSearchUnavailable = (cause?: unknown) => {
  const error = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'Current storefront discovery could not be established',
  });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { value: Redacted.make(cause) });
};

export const admitStorefrontGuest = Effect.fn('CommerceSearch.admitStorefrontGuest')(function* admitStorefrontGuest(
  languageTag: string,
  context: GuestAdmissionContext,
) {
  const { scope } = context;
  if (
    !isVerifiedGatewayPrincipalContext(scope) ||
    scope.authMethod !== 'oauth_client' ||
    scope.trustedStorefrontChannel !== 'B2C' ||
    scope.trustedStorefrontId === undefined ||
    scope.legalEntityId === undefined
  ) {
    return yield* denied();
  }

  const answer = yield* context.call('guest', {
    channel: 'B2C',
    languageTag,
    storefrontAppId: scope.trustedStorefrontId,
    tenantId: scope.tenantId,
  });
  const guest = Option.getOrUndefined(callAnswer(answer));
  if (Schema.is(CallForbiddenSchema)(answer) || guest?.outcome === 'DENIED') {
    return yield* denied();
  }
  if (guest?.outcome !== 'ADMITTED') {
    return yield* productSearchUnavailable();
  }
  const admitted = guest.context;
  const now = yield* DateTime.now;
  if (
    admitted.tenantId !== scope.tenantId ||
    admitted.sellingLegalEntityId !== scope.legalEntityId ||
    admitted.storefrontAppId !== scope.trustedStorefrontId ||
    admitted.channel !== scope.trustedStorefrontChannel ||
    admitted.languageTag !== Intl.getCanonicalLocales(languageTag)[0] ||
    DateTime.Order(now, admitted.evaluatedAt) < 0 ||
    (admitted.nextApplicabilityBoundary !== undefined && DateTime.Order(now, admitted.nextApplicabilityBoundary) >= 0)
  ) {
    return yield* productSearchUnavailable();
  }
  return admitted;
});
