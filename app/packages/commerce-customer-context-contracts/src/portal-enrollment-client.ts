import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect, Redacted } from 'effect';

import { PortalEnrollmentApi } from './portal-enrollment.ts';
import type { PortalEnrollmentStartViewRequest } from './portal-enrollment.ts';

export interface PortalEnrollmentClientOptions {
  readonly baseUrl: string | URL;
  readonly compositionRevision: string;
}

interface PortalEnrollmentRequest {
  readonly credential: Redacted.Redacted;
  readonly options: PortalEnrollmentClientOptions;
  readonly requestCorrelation: string;
}

const portalEnrollmentClient = (
  { credential, options, requestCorrelation }: PortalEnrollmentRequest,
  idempotencyKey?: string,
) =>
  makeGovernedEffectBffClient(
    {
      api: PortalEnrollmentApi,
      credential,
      defaultApiPrefix: '/commerce-customer-context-api',
      idempotencyKey,
      requestCorrelation,
    },
    options,
  );

/**
 * One start of an enrollment, sent once with the storefront's Idempotency-Key and the shopper's Origin, and for an
 * existing account with the shopper's portal session cookies.
 */
export const startPortalEnrollment = (
  request: PortalEnrollmentRequest & {
    readonly idempotencyKey: string;
    readonly origin: string;
    readonly payload: PortalEnrollmentStartViewRequest;
    readonly portalSession?: Redacted.Redacted;
  },
) =>
  portalEnrollmentClient(request, request.idempotencyKey).pipe(
    Effect.flatMap((client) =>
      client.portalAuthEnrollment.startEnrollment({
        headers:
          request.portalSession === undefined
            ? { origin: request.origin }
            : { cookie: Redacted.value(request.portalSession), origin: request.origin },
        payload: request.payload,
      }),
    ),
  );

/** The realm checks both the originating Storefront and the shopper who owns the Attempt. */
export const readPortalEnrollment = (
  request: PortalEnrollmentRequest & {
    readonly attemptId: string;
    readonly portalSession: Redacted.Redacted | undefined;
  },
) =>
  portalEnrollmentClient(request).pipe(
    Effect.flatMap((client) =>
      client.portalAuthEnrollment.readEnrollment({
        headers: request.portalSession === undefined ? {} : { cookie: Redacted.value(request.portalSession) },
        params: { attemptId: request.attemptId },
      }),
    ),
  );
