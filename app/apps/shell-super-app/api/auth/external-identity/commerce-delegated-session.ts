import {
  AuthenticationNamespaceRegistry,
  makeAuthenticationNamespaceRegistry,
} from '@app/core-runtime/auth/external-identity-admission';
import {
  AuthenticationNamespaceRegistrationSchema,
  PrincipalIdSchema,
} from '@app/core-runtime/auth/external-identity-contracts';
import { COMMERCE_ADMISSION_DEADLINE_MS } from '@app/commerce-customer-context/portal-auth/contracts';
import {
  COMMERCE_PORTAL_AUTH_VERIFY_OPERATION,
  CommercePortalAuthVerificationRequestSchema,
} from '@app/commerce-customer-context/portal-auth/verification';
import { CommercePortalAuthVerificationClient } from '@app/commerce-customer-context/portal-auth/verification/client';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { CommerceExternalIdentityConfiguration } from '../commerce-external-identity.ts';
import { matchesProviderResult } from './commerce-admission-observation.ts';
import { DelegatedSessionUnreadable } from './delegated-session-unreadable.ts';
import { DelegatedExternalSessionAuthority } from './delegated-session.ts';
import type { DelegatedSessionQuestion } from './delegated-session.ts';
import { provideExternalIdentityHttpWorkload } from './workload-context.ts';

const unreadable = (cause?: unknown) =>
  cause === undefined
    ? new DelegatedSessionUnreadable({ reason: 'Commerce session verification is unavailable' })
    : new DelegatedSessionUnreadable({ cause, reason: 'Commerce session verification is unavailable' });

/**
 * Shell receivers of this subject: the calling module only, and without operation admission, because this
 * registration exists only after the session was just verified for this request.
 */
const revalidatedSubjectContext = (configuration: CommerceExternalIdentityConfiguration, receivingAudience: string) =>
  Schema.decodeEffect(AuthenticationNamespaceRegistrationSchema)({
    allowedAudiences: [receivingAudience],
    authenticationNamespaceId: configuration.authenticationNamespaceId,
    provider: 'better-auth',
    requiresOperationAdmission: false,
    reservationPrincipalKind: 'human',
    subjectTypes: ['user'],
    trustedAttesterPrincipalIds: [PrincipalIdSchema.make(configuration.attesterPrincipalId)],
  }).pipe(
    Effect.map((registration) =>
      Context.make(AuthenticationNamespaceRegistry, makeAuthenticationNamespaceRegistry([registration])),
    ),
    Effect.mapError(unreadable),
  );

const makeRevalidate = Effect.fn('CommerceDelegatedSession.make')(function* makeRevalidate(
  configuration: CommerceExternalIdentityConfiguration,
) {
  const client = yield* CommercePortalAuthVerificationClient;
  const crypto = yield* SecureRandom.SecureRandom;
  return Effect.fn('CommerceDelegatedSession.revalidate')(function* revalidate(question: DelegatedSessionQuestion) {
    const [nonce, operationRef] = yield* Effect.all([crypto.uuidV4(), Effect.suspend(() => crypto.uuidV4())], {
      concurrency: 1,
    }).pipe(Effect.mapError(unreadable));
    // No session credential: this proves nothing about who is asking, only whether the named session is live.
    const request = yield* Schema.decodeEffect(CommercePortalAuthVerificationRequestSchema)({
      audience: configuration.providerEndpointAudience,
      authenticationNamespaceId: configuration.authenticationNamespaceId,
      nonce,
      operation: COMMERCE_PORTAL_AUTH_VERIFY_OPERATION,
      operationRef,
      providerSubjectId: question.providerSubjectId,
      sessionRef: question.sessionRef,
      subjectType: 'user',
      tenantId: question.tenantId,
    }).pipe(Effect.mapError(unreadable));
    // The workload context lives for this one provider call; its grant is rechecked before anything is signed.
    const result = yield* provideExternalIdentityHttpWorkload(
      {
        authenticationRef: question.sessionRef,
        compositionRevision: question.compositionRevision,
        operation: 'delegation-revalidate',
        principal: question.verifier,
        providerSubjectId: question.providerSubjectId,
        targetAudience: question.destinationAudience,
        targetAuthenticationNamespaceId: configuration.authenticationNamespaceId,
      },
      client.verify(request, { requestCorrelation: operationRef }),
    ).pipe(
      Effect.mapError(unreadable),
      Effect.timeoutOrElse({
        duration: COMMERCE_ADMISSION_DEADLINE_MS,
        orElse: () => Effect.fail(unreadable()),
      }),
    );
    if (result.outcome === 'REJECTED') {
      return Option.none();
    }
    if (result.outcome === 'UNAVAILABLE' || !matchesProviderResult(result, request)) {
      return yield* unreadable();
    }
    return Option.some(yield* revalidatedSubjectContext(configuration, question.receivingAudience));
  });
});

export const commerceDelegatedSessionAuthorityLive = (configuration: CommerceExternalIdentityConfiguration) =>
  Layer.effect(
    DelegatedExternalSessionAuthority,
    makeRevalidate(configuration).pipe(Effect.map((revalidate) => ({ revalidate }))),
  );
