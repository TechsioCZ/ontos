import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';

import {
  COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  VerifyExternalAuthenticationRequestSchema,
} from '../../../shared/portal-auth-contracts.ts';
import { COMMERCE_PORTAL_AUTH_VERIFY_OPERATION } from '../../../shared/portal-auth-verification.ts';
import { staffImpersonationSessionIdOf } from '../../../shared/domain/customer-impersonation.ts';
import type {
  VerifyExternalAuthenticationRequest,
  VerifyExternalAuthenticationResult,
} from '../../../shared/portal-auth-contracts.ts';
import { CommerceEnrollmentProofService } from '../enrollment-proof-port.ts';
import { decodeCommerceEnrollmentAuthenticationReference } from '../../../shared/portal-auth-enrollment-reference.ts';
import type { CommerceEnrollmentProof } from '../enrollment-proof-port.ts';
import { COMMERCE_PORTAL_AUTH_POLICY } from './config.ts';
import { CommercePortalAuthPresentedSessionCredential } from './presented-session-credential.ts';
import { CommercePortalAuthSessionPossessionService } from './session-possession-service.ts';
import type { CommercePortalAuthSessionPossession } from './session-possession-service.ts';
import { parseCommerceSessionReference } from './session-reference.ts';
import type { CommercePortalAuthVerificationCallerRejected } from './verification-caller-rejected.ts';
import type { CommercePortalAuthVerificationCallerUnavailable } from './verification-caller-unavailable.ts';
import { CommercePortalAuthVerificationInvalidRequest } from './verification-invalid-request.ts';
import { CommercePortalAuthVerificationCaller } from './verification-caller-service.ts';
import { CommercePortalAuthSessionReaderService } from './session-reader-service.ts';
import type { CommercePortalAuthSessionReader } from './session-reader-service.ts';
import { StaffSessionReader } from './staff-session-reader-service.ts';

export { CommercePortalAuthVerificationCallerRejected } from './verification-caller-rejected.ts';
export { CommercePortalAuthVerificationInvalidRequest } from './verification-invalid-request.ts';
export { CommercePortalAuthVerificationCaller } from './verification-caller-service.ts';

/** Trusted workload authorization is injected by the owner composition; there is no allow default. */
export interface CommercePortalAuthVerificationAuthorization extends VerifyExternalAuthenticationRequest {
  readonly operation: typeof COMMERCE_PORTAL_AUTH_VERIFY_OPERATION;
}

/**
 * The reader deliberately has no token member. It can only obtain state by the provider session
 * id parsed from a namespaced Core reference.
 */
export interface CommercePortalAuthAuthoritativeSession {
  readonly banExpiresAt: Date | null;
  readonly banned: boolean;
  readonly createdAt: Date;
  readonly emailVerified: boolean;
  readonly expiresAt: Date;
  readonly providerSubjectId: string;
  readonly sessionId: string;
}

export type CommercePortalAuthVerificationInput = Schema.Codec.Encoded<
  typeof VerifyExternalAuthenticationRequestSchema
>;

export type CommercePortalAuthVerificationFailure =
  | CommercePortalAuthVerificationCallerRejected
  | CommercePortalAuthVerificationCallerUnavailable
  | CommercePortalAuthVerificationInvalidRequest;

export class CommercePortalAuthVerificationService extends Context.Service<
  CommercePortalAuthVerificationService,
  {
    readonly verifyExternalAuthentication: (
      input: CommercePortalAuthVerificationInput,
    ) => Effect.Effect<VerifyExternalAuthenticationResult, CommercePortalAuthVerificationFailure>;
  }
>()('@app/commerce-customer-context/api/portal-auth/provider/verification/CommercePortalAuthVerificationService') {}

const rejectedResult = (nonce: string, observedAt: Schema.Schema.Type<typeof Schema.DateTimeUtc>) => ({
  nonce,
  observedAt,
  outcome: 'REJECTED' as const,
});

const unavailableResult = (nonce: string, observedAt: Schema.Schema.Type<typeof Schema.DateTimeUtc>) => ({
  nonce,
  observedAt,
  outcome: 'UNAVAILABLE' as const,
});

const callerRejected = () => Effect.succeed('REJECTED' as const);
const callerUnavailable = () => Effect.succeed('UNAVAILABLE' as const);
const enrollmentProofRejected = () => Effect.succeed({ outcome: 'REJECTED' as const });
const enrollmentProofUnavailable = () => Effect.succeed({ outcome: 'UNAVAILABLE' as const });

const toUtc = (date: Date): Schema.Schema.Type<typeof Schema.DateTimeUtc> => DateTime.makeUnsafe(date);

const epochMillis = (date: Date): number => {
  const decoded = DateTime.make(date);
  return Option.isSome(decoded) ? DateTime.toEpochMillis(decoded.value) : Number.NaN;
};

const activeBan = (record: CommercePortalAuthAuthoritativeSession, now: number): boolean => {
  if (!record.banned) {
    return false;
  }
  if (record.banExpiresAt === null) {
    return true;
  }
  const expiresAt = epochMillis(record.banExpiresAt);
  return !Number.isFinite(expiresAt) || expiresAt > now;
};

const absoluteExpiry = (record: Pick<CommercePortalAuthAuthoritativeSession, 'createdAt'>): number => {
  const createdAt = DateTime.make(record.createdAt);
  return Option.isSome(createdAt)
    ? createdAt.value.pipe(
        DateTime.add({
          seconds: COMMERCE_PORTAL_AUTH_POLICY.session.absoluteLifetimeSeconds,
        }),
        DateTime.toEpochMillis,
      )
    : Number.NaN;
};

/** Common provider liveness bound for the Core verifier and a subsequent signed-in discovery recheck. */
export const liveCommerceSessionEnd = (record: CommercePortalAuthAuthoritativeSession, now: number) => {
  const createdAt = epochMillis(record.createdAt);
  const expiresAt = Math.min(epochMillis(record.expiresAt), absoluteExpiry(record));
  return Number.isFinite(createdAt) &&
    Number.isFinite(expiresAt) &&
    createdAt <= now &&
    expiresAt > now &&
    !activeBan(record, now) &&
    record.emailVerified
    ? Option.some(expiresAt)
    : Option.none();
};

const isLiveSession = (
  record: CommercePortalAuthAuthoritativeSession,
  request: VerifyExternalAuthenticationRequest,
  now: number,
): boolean =>
  record.providerSubjectId === request.providerSubjectId &&
  request.authenticationNamespaceId === COMMERCE_AUTHENTICATION_NAMESPACE_ID &&
  request.subjectType === 'user' &&
  Option.isSome(liveCommerceSessionEnd(record, now));

/**
 * A presented credential must prove the exact session and subject the request claims. A reference
 * alone attests nothing: the result then carries no possession member for a caller to rely on.
 */
const provePresentedSession = Effect.fn('CommercePortalAuthVerification.provePresentedSession')(
  function* provePresentedSessionEffect(
    possession: CommercePortalAuthSessionPossession,
    claimed: { readonly providerSubjectId: string; readonly sessionId: string },
  ) {
    const presented = yield* CommercePortalAuthPresentedSessionCredential;
    if (Option.isNone(presented)) {
      return { attestation: {}, outcome: 'ALLOWED' as const };
    }
    return yield* possession.proveSession(presented.value).pipe(
      Effect.map((proven) =>
        Option.isSome(proven) &&
        proven.value.sessionId === claimed.sessionId &&
        proven.value.providerSubjectId === claimed.providerSubjectId
          ? { attestation: { sessionPossessionVerified: true as const }, outcome: 'ALLOWED' as const }
          : { outcome: 'REJECTED' as const },
      ),
      Effect.catchTag('CommercePortalAuthSessionPossessionUnavailable', () =>
        Effect.succeed({ outcome: 'UNAVAILABLE' as const }),
      ),
    );
  },
);

/**
 * Construct the live verifier with mandatory caller, Attempt-proof and possession services from
 * Context. Provider state is read by session.id and checked against the claimed subject; a presented
 * credential goes only to the possession port, never into the result.
 */
export const makeCommercePortalAuthVerificationService = Effect.fn('CommercePortalAuthVerification.make')(
  function* makeCommercePortalAuthVerificationServiceEffect(
    sessionReader: CommercePortalAuthSessionReader,
  ): Effect.fn.Return<
    CommercePortalAuthVerificationService['Service'],
    never,
    CommercePortalAuthVerificationCaller | CommerceEnrollmentProofService | CommercePortalAuthSessionPossessionService
  > {
    const possession = yield* CommercePortalAuthSessionPossessionService;
    const caller = yield* CommercePortalAuthVerificationCaller;
    const enrollmentProof = yield* CommerceEnrollmentProofService;
    // A realm composed without the staff reader knows no staff session, so it verifies none.
    const staffSessions = yield* Effect.serviceOption(StaffSessionReader);
    /** A staff member's session is never read as a customer's own: it is proven anew, for the request's own Tenant. */
    const readSession = (sessionId: string, tenantId: string) =>
      staffImpersonationSessionIdOf(sessionId) === undefined
        ? sessionReader.findBySessionId(sessionId)
        : Option.match(staffSessions, {
            onNone: () => Effect.succeedNone,
            onSome: (reader) => reader.readStanding(sessionId, tenantId),
          });

    /** A session reference that names an enrollment: only its reservation or activation, proved by its own binding. */
    const verifyEnrollmentReference = Effect.fn('CommercePortalAuthVerification.verifyEnrollmentReference')(
      function* verifyEnrollmentReference(
        request: typeof VerifyExternalAuthenticationRequestSchema.Type,
        reference: Option.Option.Value<ReturnType<typeof decodeCommerceEnrollmentAuthenticationReference>>,
        observedAt: DateTime.Utc,
      ) {
        if (
          (request.authenticationOperation !== 'reserve' && request.authenticationOperation !== 'activate') ||
          (request.enrollmentAttemptId !== undefined && request.enrollmentAttemptId !== reference.enrollmentAttemptId)
        ) {
          return rejectedResult(request.nonce, observedAt);
        }
        const proof = yield* enrollmentProof
          .verifyBinding({
            ...reference,
            authenticationNamespaceId: request.authenticationNamespaceId,
            providerSubjectId: request.providerSubjectId,
            subjectType: request.subjectType,
            tenantId: request.tenantId,
          })
          .pipe(
            Effect.map((value) => ({ outcome: 'ALLOWED' as const, value })),
            Effect.catchTags({
              CommerceEnrollmentProofRejected: enrollmentProofRejected,
              CommerceEnrollmentProofUnavailable: enrollmentProofUnavailable,
            }),
          );
        if (proof.outcome === 'REJECTED') {
          return rejectedResult(request.nonce, observedAt);
        }
        if (proof.outcome === 'UNAVAILABLE') {
          return unavailableResult(request.nonce, observedAt);
        }
        return {
          ...request,
          authenticatedAt: proof.value.observedAt,
          emailVerified: false,
          enrollmentProof: proof.value,
          observedAt,
          outcome: 'ALLOWED' as const,
        };
      },
    );

    const verifyExternalAuthentication = Effect.fn('CommercePortalAuthVerification.verify')(function* verify(
      input: CommercePortalAuthVerificationInput,
    ): Effect.fn.Return<VerifyExternalAuthenticationResult, CommercePortalAuthVerificationFailure> {
      const request = yield* Schema.decodeEffect(VerifyExternalAuthenticationRequestSchema, {
        onExcessProperty: 'error',
      })(input).pipe(
        Effect.mapError((cause) =>
          Object.defineProperty(
            new CommercePortalAuthVerificationInvalidRequest({
              reason: 'Commerce portal authentication verification input is invalid',
            }),
            'cause',
            { configurable: true, value: cause },
          ),
        ),
      );
      const observedAtDate = yield* DateTime.nowAsDate;
      const observedAt = toUtc(observedAtDate);

      const authorization = yield* caller
        .authorize({ operation: COMMERCE_PORTAL_AUTH_VERIFY_OPERATION, ...request })
        .pipe(
          Effect.map(() => 'AUTHORIZED' as const),
          Effect.catchTags({
            CommercePortalAuthVerificationCallerRejected: callerRejected,
            CommercePortalAuthVerificationCallerUnavailable: callerUnavailable,
          }),
        );
      if (authorization === 'REJECTED') {
        return rejectedResult(request.nonce, observedAt);
      }
      if (authorization === 'UNAVAILABLE') {
        return unavailableResult(request.nonce, observedAt);
      }

      const enrollmentReference = decodeCommerceEnrollmentAuthenticationReference(request.sessionRef);
      if (Option.isSome(enrollmentReference)) {
        return yield* verifyEnrollmentReference(request, enrollmentReference.value, observedAt);
      }

      const sessionId = yield* parseCommerceSessionReference(request.sessionRef).pipe(
        Effect.mapError((cause) =>
          Object.defineProperty(
            new CommercePortalAuthVerificationInvalidRequest({
              reason: 'Commerce portal session reference is invalid',
            }),
            'cause',
            { configurable: true, value: cause },
          ),
        ),
      );
      const readResult = yield* readSession(sessionId, request.tenantId).pipe(
        Effect.map((record) => ({ outcome: 'FOUND' as const, record })),
        Effect.catchTag('CommercePortalAuthSessionReadUnavailable', () =>
          Effect.succeed({ outcome: 'UNAVAILABLE' as const }),
        ),
      );
      if (readResult.outcome === 'UNAVAILABLE') {
        return unavailableResult(request.nonce, observedAt);
      }
      const { record } = readResult;
      if (Option.isNone(record) || record.value.sessionId !== sessionId) {
        return rejectedResult(request.nonce, observedAt);
      }

      const now = DateTime.toEpochMillis(observedAt);
      if (!isLiveSession(record.value, request, now)) {
        return rejectedResult(request.nonce, observedAt);
      }

      const possessed = yield* provePresentedSession(possession, {
        providerSubjectId: request.providerSubjectId,
        sessionId,
      });
      if (possessed.outcome === 'REJECTED') {
        return rejectedResult(request.nonce, observedAt);
      }
      if (possessed.outcome === 'UNAVAILABLE') {
        return unavailableResult(request.nonce, observedAt);
      }

      if (request.enrollmentAttemptId === undefined) {
        return {
          ...request,
          ...possessed.attestation,
          authenticatedAt: toUtc(record.value.createdAt),
          emailVerified: record.value.emailVerified,
          observedAt,
          outcome: 'ALLOWED' as const,
        };
      }

      const proofResult = yield* enrollmentProof
        .verify({
          authenticationNamespaceId: request.authenticationNamespaceId,
          enrollmentAttemptId: request.enrollmentAttemptId,
          providerSubjectId: request.providerSubjectId,
          subjectType: request.subjectType,
          tenantId: request.tenantId,
        })
        .pipe(
          Effect.map((value: CommerceEnrollmentProof) => ({ outcome: 'ALLOWED' as const, value })),
          Effect.catchTags({
            CommerceEnrollmentProofRejected: enrollmentProofRejected,
            CommerceEnrollmentProofUnavailable: enrollmentProofUnavailable,
          }),
        );
      if (proofResult.outcome === 'REJECTED') {
        return rejectedResult(request.nonce, observedAt);
      }
      if (proofResult.outcome === 'UNAVAILABLE') {
        return unavailableResult(request.nonce, observedAt);
      }
      if (proofResult.value.enrollmentAttemptId !== request.enrollmentAttemptId || proofResult.value.revision < 1) {
        return rejectedResult(request.nonce, observedAt);
      }

      return {
        ...request,
        ...possessed.attestation,
        authenticatedAt: toUtc(record.value.createdAt),
        emailVerified: record.value.emailVerified,
        enrollmentProof: proofResult.value,
        observedAt,
        outcome: 'ALLOWED' as const,
      };
    });

    return { verifyExternalAuthentication };
  },
);

/** Dependencies remain explicit for owner-root composition. */
export const CommercePortalAuthVerificationLive = Layer.effect(
  CommercePortalAuthVerificationService,
  Effect.gen(function* commercePortalAuthVerificationProvider() {
    const reader = yield* CommercePortalAuthSessionReaderService;
    return yield* makeCommercePortalAuthVerificationService(reader);
  }),
);
