import { ExternalSessionCredentialSchema } from '@app/shared-contracts/external-identity';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import {
  VerifyExternalAuthenticationRequestSchema,
  VerifyExternalAuthenticationResultSchema,
} from './portal-auth-contracts.ts';

/** Stable operation name shared with the lane05 provider service. */
export const COMMERCE_PORTAL_AUTH_VERIFY_OPERATION =
  'commerce-portal-authentication.verify-external-authentication.v1' as const;

const boundedReference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500));

/**
 * The provider verification route is a private workload boundary.  The operation
 * and receiving audience are carried in the signed/composed request context rather
 * than inferred from a customer credential.
 */
export const CommercePortalAuthVerificationRequestSchema = Schema.Struct({
  ...VerifyExternalAuthenticationRequestSchema.fields,
  audience: boundedReference,
  operation: Schema.Literal(COMMERCE_PORTAL_AUTH_VERIFY_OPERATION),
  operationRef: boundedReference,
  /** The customer's own session credential, relayed to be proven against `sessionRef`. */
  sessionCredential: Schema.optionalKey(ExternalSessionCredentialSchema),
});

export type CommercePortalAuthVerificationRequest = typeof CommercePortalAuthVerificationRequestSchema.Type;

export const CommercePortalAuthVerificationHeadersSchema = Schema.Struct({
  authorization: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)).pipe(
    Schema.Redacted,
    Schema.optionalKey,
  ),
  'x-correlation-id': Schema.optionalKey(boundedReference),
});

export type CommercePortalAuthVerificationHeaders = typeof CommercePortalAuthVerificationHeadersSchema.Type;

export const CommercePortalAuthVerificationInvalidProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthVerificationInvalidProblem',
  400,
);
export const CommercePortalAuthVerificationUnauthorizedProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthVerificationUnauthorizedProblem',
  401,
);
export const CommercePortalAuthVerificationForbiddenProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthVerificationForbiddenProblem',
  403,
);
export const CommercePortalAuthVerificationUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'CommercePortalAuthVerificationUnavailableProblem',
  503,
);

export const commercePortalAuthVerificationProblems = [
  CommercePortalAuthVerificationInvalidProblemSchema,
  CommercePortalAuthVerificationUnauthorizedProblemSchema,
  CommercePortalAuthVerificationForbiddenProblemSchema,
  CommercePortalAuthVerificationUnavailableProblemSchema,
] as const;

/**
 * The private provider verification contract, mounted on the deployed Commerce API. It declares the headers it reads,
 * so a strict composing API must not refuse the transport's own headers.
 */
export const CommercePortalAuthVerificationApi = HttpApi.make('CommercePortalAuthVerificationApi').add(
  HttpApiGroup.make('externalAuthenticationVerification')
    .add(
      HttpApiEndpoint.post('verifyExternalAuthentication', '/portal-auth/internal/verify', {
        error: commercePortalAuthVerificationProblems,
        headers: CommercePortalAuthVerificationHeadersSchema,
        payload: CommercePortalAuthVerificationRequestSchema,
        success: VerifyExternalAuthenticationResultSchema,
      }),
    )
    .annotate(HttpApi.HeadersParseOptions, { onExcessProperty: 'ignore' }),
);

export type { VerifyExternalAuthenticationResult } from './portal-auth-contracts.ts';
