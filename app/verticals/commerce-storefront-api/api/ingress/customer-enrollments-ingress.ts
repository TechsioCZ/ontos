import { startPortalEnrollment } from '@app/commerce-customer-context-contracts/portal-enrollment/client';
import type { PortalEnrollmentAttemptView } from '@app/commerce-customer-context-contracts/portal-enrollment';
import type { StorefrontPublicChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontCustomerEnrollment,
  StorefrontCustomerEnrollmentStartRequest,
  StorefrontCustomerEnrollmentStarted,
} from '@app/commerce-storefront-api-contracts/customer-enrollments';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Match, Option, Predicate, Redacted, Struct } from 'effect';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { answerCreated, storefrontLocation } from './change-semantics.ts';
import {
  forwardCustomerChange,
  markIdempotentReplay,
  publicAction,
  storefrontChannelBoundaryLive,
} from './channel-gateway.ts';
import { relayShopperOrigin } from './channel-cors.ts';
import { portalCredential } from './customer-session.ts';
import { mapOwnerChangeFailure, retryAfterSecondsOf } from './owner-outcome-mapping.ts';
import type { OwnerCause } from './owner-outcome-mapping.ts';

export const customerEnrollmentsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.customer-enrollments',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

export const CUSTOMER_CONTEXT = 'commerce-customer-context';

const codeOf = <Failure>(failure: Failure) =>
  Predicate.hasProperty(failure, 'code') && Predicate.isString(failure.code) ? failure.code : undefined;

/** The realm's declared refusals as public problems; anything undeclared leaves the start unconfirmed. */
export const enrollmentStartCause = <Failure>(failure: Failure): OwnerCause =>
  Match.value(Predicate.hasProperty(failure, '_tag') ? String(failure._tag) : '').pipe(
    Match.withReturnType<OwnerCause>(),
    Match.when('CommercePortalAuthEnrollmentInvalidProblem', () => ({ code: 'ACTION_INVALID_INPUT', status: 400 })),
    Match.when('CommercePortalAuthEnrollmentJourneyUnavailableProblem', () => ({
      code: 'ACTION_INVALID_INPUT',
      status: 422,
    })),
    // The realm accepted the relayed assertion but holds no live portal session for the existing account: the shopper
    // signs in again. Any other authentication refusal is of this edge's own credential, an outage of the delegation.
    Match.when('CommercePortalAuthEnrollmentAuthenticationProblem', () =>
      codeOf(failure) === 'session_required'
        ? { code: 'CUSTOMER_SESSION_INVALID' }
        : { code: 'AUTHORIZATION_UNAVAILABLE' },
    ),
    Match.when('CommercePortalAuthEnrollmentIdempotencyConflictProblem', () => ({
      code: 'ACTION_IDEMPOTENCY_CONFLICT',
      status: 422,
    })),
    Match.when('CommercePortalAuthEnrollmentForbiddenProblem', () =>
      codeOf(failure) === 'origin_not_trusted' ? { code: 'ORIGIN_NOT_ALLOWED' } : { code: 'ACTION_PERMISSION_DENIED' },
    ),
    Match.when('CommercePortalAuthEnrollmentNotFoundProblem', () => ({ code: 'CUSTOMER_ENROLLMENT_NOT_FOUND' })),
    Match.when('CommercePortalAuthEnrollmentRateLimitedProblem', () => {
      const delay = retryAfterSecondsOf(failure);
      const limited = { code: 'ACTION_RATE_LIMITED', retryable: true } as const;
      return delay === undefined ? limited : { ...limited, retryAfterSeconds: delay };
    }),
    Match.when('CommercePortalAuthEnrollmentUnavailableProblem', () => ({
      code: 'ACTION_SERVICE_UNAVAILABLE',
      retryable: true,
      status: 503,
    })),
    Match.orElse(() => mapOwnerChangeFailure(failure)),
  );

export const projectEnrollment = ({
  portalEnrollmentAttemptId,
  revision,
  state,
}: PortalEnrollmentAttemptView): StorefrontCustomerEnrollment => ({
  attemptId: portalEnrollmentAttemptId,
  revision,
  state,
});

/**
 * Starts the visitor's enrollment at the Commerce Portal realm, once, with the storefront's Idempotency-Key and the
 * shopper's Origin: a Retail self-enrollment creates the account, an existing account is proven from the shopper's portal
 * session; the continuation binds its profile. A repeat under the
 * same key is the realm's answer to the first send: `200` `EXISTING` with `Idempotent-Replayed: true`.
 */
const startEnrollment = Effect.fn('CustomerEnrollmentsIngress.start')(function* startCustomerEnrollment(
  {
    payload,
    request,
  }: {
    readonly payload: StorefrontCustomerEnrollmentStartRequest;
    readonly request: HttpServerRequest.HttpServerRequest;
  },
  channel: StorefrontPublicChangeChannelContext,
) {
  const origin = yield* relayShopperOrigin(channel, request.headers);
  const { sellingLegalEntityId } = channel;
  // An existing account is proven by the realm from the shopper's portal session, handed over unchanged: only its
  // portal-realm cookies, and none at all for a new account.
  const relayed =
    payload.journey === 'EXISTING_ACCOUNT'
      ? {
          payload: { email: payload.email, journey: 'EXISTING_ACCOUNT' as const, sellingLegalEntityId },
          portalSession: yield* Option.fromNullishOr(request.headers['ontos-customer-session']).pipe(
            Option.flatMap((presented) => portalCredential(Redacted.make(presented))),
            Effect.fromOption,
            Effect.catchTag('NoSuchElementError', () => channel.refuse({ code: 'CUSTOMER_SESSION_INVALID' })),
          ),
        }
      : {
          payload: {
            displayName: payload.displayName,
            email: payload.email,
            journey: 'RETAIL_SELF_ENROLLMENT' as const,
            password: payload.password,
            ...Struct.pick(payload, ['company', 'phone']),
            sellingLegalEntityId,
          },
        };
  // Both enrollment Actions forbid a Legal Entity in the caller's scope: the Storefront client is relayed for its
  // Tenant, and the seller the access token names travels in the payload as the Attempt's target.
  const delegation = yield* channel.delegate(CUSTOMER_CONTEXT, 'tenant');
  const started = yield* forwardCustomerChange(
    channel,
    startPortalEnrollment({
      ...relayed,
      credential: delegation.authorization,
      idempotencyKey: channel.change.idempotencyKey,
      options: { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
      origin,
      requestCorrelation: channel.correlationId,
    }),
    enrollmentStartCause,
  );
  // The realm answers a repeat of this key with the enrollment its first send started, and starts nothing.
  if (started.replayed === true) {
    yield* markIdempotentReplay;
  }
  const enrollment = projectEnrollment(started.attempt);
  const located = {
    location: storefrontLocation('customer-enrollment-detail.read', { attemptId: enrollment.attemptId }),
  };
  const body: StorefrontCustomerEnrollmentStarted = { ...enrollment, outcome: started.outcome };
  // The definition answers `CREATED` as `201` and `EXISTING` as `200`: each is its own declared answer.
  return Match.value(body).pipe(
    Match.discriminatorsExhaustive('outcome')({
      CREATED: (created) => answerCreated(created, located),
      EXISTING: (existing) => answerCreated(existing, located),
    }),
  );
});

export const customerEnrollmentsChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'customer-enrollments',
  (handlers) =>
    handlers.handle(
      'start',
      publicAction({ channels: ['B2C'], routeKey: 'customer-enrollments.start' }, startEnrollment),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(customerEnrollmentsChannelEntrypoint)));
