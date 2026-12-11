import { readPortalEnrollment } from '@app/commerce-customer-context-contracts/portal-enrollment/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Predicate } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callStorefrontOwner, publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { CUSTOMER_CONTEXT, projectEnrollment } from './customer-enrollments-ingress.ts';
import type { OwnerCause } from './owner-outcome-mapping.ts';

export const customerEnrollmentDetailChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.customer-enrollment-detail',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** The realm's refusals of a read; anything undeclared is an outage of the owner. */
export const enrollmentReadCause = <Failure>(failure: Failure): OwnerCause =>
  Predicate.isTagged(failure, 'CommercePortalAuthEnrollmentNotFoundProblem') ||
  Predicate.isTagged(failure, 'CommercePortalAuthEnrollmentInvalidProblem')
    ? { code: 'CUSTOMER_ENROLLMENT_NOT_FOUND' }
    : { code: 'AUTHORIZATION_UNAVAILABLE' };

const readEnrollment = Effect.fn('CustomerEnrollmentsIngress.read')(function* readCustomerEnrollment(
  { params }: { readonly params: { readonly attemptId: string } },
  channel: StorefrontChannelRequestContext,
) {
  const delegation = yield* channel.delegate(CUSTOMER_CONTEXT);
  const attempt = yield* callStorefrontOwner(
    channel,
    readPortalEnrollment({
      attemptId: params.attemptId,
      credential: delegation.authorization,
      options: { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
      requestCorrelation: channel.correlationId,
    }),
    enrollmentReadCause,
  );
  return projectEnrollment(attempt);
});

export const customerEnrollmentDetailChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'customer-enrollment-detail',
  (handlers) =>
    handlers.handle(
      'read',
      publicRead({ channels: ['B2C'], routeKey: 'customer-enrollment-detail.read' }, readEnrollment),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(customerEnrollmentDetailChannelEntrypoint)));
