import { Context, DateTime, Effect, Option, Schema } from 'effect';

import { auditedLayer } from '../../../../src/portal-auth/audit/audit.ts';
import type { CommercePortalAuthAuditRecorder } from '../../../../src/portal-auth/audit/audit.ts';
import { CommercePortalAuthEmailRoute } from '../../../../src/portal-auth/communications/email-route.ts';
import { CommercePortalAuthVerificationReplay } from '../../../../src/portal-auth/communications/verification-replay.ts';
import { CommercePortalAuthVerificationSendStore } from '../../../../src/portal-auth/communications/verification-send-store.ts';
import { normalizeCommercePortalAuthEmail } from '../../../../src/portal-auth/email-normalization.ts';
import { withSafeCause } from '../safe-failure.ts';
import { storefrontVerificationCallback } from '../storefront-verification-link.ts';
import { CommercePortalAuthVerificationResendRequestSchema } from './contracts.ts';
import type { CommercePortalAuthVerificationResendRequestBoundary } from './contracts.ts';
import { CommercePortalAuthRecoveryInvalidRequest } from './invalid-request.ts';
import { CommercePortalAuthRecoveryProviderService } from './provider-service.ts';
import { CommercePortalAuthRecoveryUnavailable } from './unavailable.ts';

const OPERATION = 'send-verification-email';

/** The input and the stores involved carry an address, so only the safe kind of a failure is kept. */
const unavailable = (cause: unknown) =>
  withSafeCause(
    new CommercePortalAuthRecoveryUnavailable({
      operation: OPERATION,
      reason: 'Commerce portal authentication verification request is unavailable',
    }),
    cause,
  );

const sendFailure = (stage: 'account-lookup' | 'original-route' | 'provider-send') => (cause: unknown) => ({
  failure: unavailable(cause),
  stage,
});

/**
 * A user's own request for a new verification e-mail (#1616): an explicit new request to Auth, so it is neither a replay
 * of an enrollment nor limited by what an earlier send did.
 */
export class CommercePortalAuthVerificationResendService extends Context.Service<
  CommercePortalAuthVerificationResendService,
  {
    /**
     * Succeeds alike for an unknown, an unverified and a verified address. It fails only for what is true of the whole
     * deployment: a malformed request, no determined e-mail route, or evidence that cannot be written.
     * `storefrontOrigin` is the trusted origin of the requesting storefront; the mailed link returns there.
     */
    readonly request: (
      input: CommercePortalAuthVerificationResendRequestBoundary,
      storefrontOrigin: URL,
    ) => Effect.Effect<void, CommercePortalAuthRecoveryInvalidRequest | CommercePortalAuthRecoveryUnavailable>;
  }
>()(
  '@app/commerce-customer-context/api/portal-auth/provider/recovery/verification-resend/CommercePortalAuthVerificationResendService',
) {}

export const makeCommercePortalAuthVerificationResend = Effect.fn('CommercePortalAuthVerificationResend.make')(
  function* makeVerificationResend(audit: CommercePortalAuthAuditRecorder) {
    const emailRoute = yield* CommercePortalAuthEmailRoute;
    const replay = yield* CommercePortalAuthVerificationReplay;
    const accounts = yield* CommercePortalAuthVerificationSendStore;
    const provider = yield* CommercePortalAuthRecoveryProviderService;

    /**
     * Everything that depends on the account. An enrollment account stays on the route it started on: on another route
     * nothing is sent. Better Auth issues a fresh link back to the requesting storefront, and the delivery of the current
     * route carries it.
     */
    const send = Effect.fn('CommercePortalAuthVerificationResend.send')(function* sendToAccount(
      email: string,
      storefrontOrigin: URL,
    ) {
      // each failure is made safe here, before the span of this send closes over it: it may hold the address
      const account = yield* accounts.accountByAddress({ email }).pipe(Effect.mapError(sendFailure('account-lookup')));
      if (Option.isNone(account) || account.value.emailVerified) {
        return;
      }
      const { enrollmentOwnerInvocationId, pinnedRoute } = account.value;
      if (Option.isSome(enrollmentOwnerInvocationId)) {
        yield* replay
          .requireOriginalRoute({ ownerInvocationId: enrollmentOwnerInvocationId.value, pinnedRoute })
          .pipe(Effect.mapError(sendFailure('original-route')));
      }
      yield* provider
        .sendVerificationEmail({ body: { callbackURL: storefrontVerificationCallback(storefrontOrigin), email } })
        .pipe(Effect.mapError(sendFailure('provider-send')));
    });

    const request = Effect.fn('CommercePortalAuthVerificationResend.request')(function* requestNewMessage(
      input: CommercePortalAuthVerificationResendRequestBoundary,
      storefrontOrigin: URL,
    ) {
      const decoded = yield* Schema.decodeEffect(CommercePortalAuthVerificationResendRequestSchema, {
        onExcessProperty: 'error',
      })(input).pipe(
        Effect.mapError((cause) =>
          withSafeCause(
            new CommercePortalAuthRecoveryInvalidRequest({
              reason: 'The Commerce portal authentication recovery input is invalid',
            }),
            cause,
          ),
        ),
      );
      yield* emailRoute.current.pipe(Effect.mapError(unavailable));
      // Evidence before any send, with no subject and no address: the answer must not enumerate.
      yield* audit
        .record({
          eventType: 'commerce.portal-auth.email-verification-resend-requested.v1',
          occurredAt: yield* DateTime.nowAsDate,
          operation: OPERATION,
          outcome: 'requested',
        })
        .pipe(Effect.mapError(unavailable));
      // Detached, so neither the answer nor its timing depends on whether there is an account or a message to send.
      // Only the failure's tag and fixed stage are logged: a statement, a link or an address could be in the rest of it.
      yield* send(normalizeCommercePortalAuthEmail(decoded.email), storefrontOrigin).pipe(
        Effect.catch((error) =>
          Effect.annotateLogs(Effect.logWarning('A requested Portal Auth verification e-mail was not sent'), {
            failure: error.failure._tag,
            stage: error.stage,
          }),
        ),
        Effect.forkDetach,
      );
    });

    return { request };
  },
);

export const CommercePortalAuthVerificationResendServiceLive = auditedLayer(
  CommercePortalAuthVerificationResendService,
  makeCommercePortalAuthVerificationResend,
);
