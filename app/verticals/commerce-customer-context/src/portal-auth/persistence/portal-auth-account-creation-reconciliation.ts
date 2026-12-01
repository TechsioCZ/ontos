import { and, eq } from 'drizzle-orm';
import { Effect, Layer, Option } from 'effect';

import { providerCallMayStillRun } from '../../../api/portal-auth/provider/account-create.ts';
import { CommercePortalAuthAccountCreationUnavailable } from '../../../api/portal-auth/provider/account-creation-unavailable.ts';
import { CommercePortalAuthAccountCreationProviderService } from '../../../api/portal-auth/provider/account-creation-provider-service.ts';
import { CommercePortalAuthAccountCreationReconciliationService } from '../../../api/portal-auth/provider/account-creation-reconciliation-service.ts';
import type { CommercePortalAuthAccountCreationReconciliation } from '../../../api/portal-auth/provider/account-creation-reconciliation-service.ts';
import { CommercePortalAuthAccountLookupService } from '../../../api/portal-auth/provider/account-lookup-service.ts';
import { CommercePortalAuthVerificationReplay } from '../communications/verification-replay.ts';
import type { VerificationReplayUnavailable } from '../communications/verification-replay-unavailable.ts';
import { CommercePortalAuthDatabase } from './portal-auth-database.ts';
import { user } from './portal-auth-tables.ts';

const reconciliationUnavailable = (reason: string, cause?: unknown): CommercePortalAuthAccountCreationUnavailable => {
  const failure = new CommercePortalAuthAccountCreationUnavailable({ reason });
  return cause === undefined
    ? failure
    : Object.defineProperty(failure, 'cause', { configurable: false, enumerable: false, value: cause });
};

const UNRESOLVED_REASON =
  'Commerce portal account reconciliation sends nothing while the earlier verification message is unresolved';
const OTHER_ROUTE_REASON = 'Commerce portal account reconciliation does not send on another e-mail route';
const PROVIDER_REFUSED_REASON =
  'Commerce portal account reconciliation sends nothing after the provider refused the verification message';

const refusedReason = ({ reason }: VerificationReplayUnavailable) => {
  if (reason === 'PREVIOUS_SUBMISSION_REFUSED') {
    return PROVIDER_REFUSED_REASON;
  }
  return reason === 'PREVIOUS_ROUTE_DIFFERS' || reason === 'ROUTE_UNDETERMINED'
    ? OTHER_ROUTE_REASON
    : UNRESOLVED_REASON;
};

const makeCommercePortalAuthAccountCreationReconciliation = Effect.fn(
  'CommercePortalAuthAccountCreationReconciliation.make',
)(function* makeReconciliation() {
  const { executor: database } = yield* CommercePortalAuthDatabase;
  const provider = yield* CommercePortalAuthAccountCreationProviderService;
  const accountLookup = yield* CommercePortalAuthAccountLookupService;
  // REQUIRED, like the gateway (#1282): a composition without the replay rule does not build, so nothing sends past it.
  const verificationReplay = yield* CommercePortalAuthVerificationReplay;

  /**
   * Sends the verification e-mail of an unverified account only when the one replay rule of an enrollment says to
   * (#1616, #1681): on the operation's own route, and only when no earlier message ever left. Every other answer leaves
   * the outcome as unknown as it was.
   */
  const sendIfNeverSubmitted = Effect.fn('CommercePortalAuthAccountCreationReconciliation.sendIfNeverSubmitted')(
    function* sendIfNeverSubmitted(input: Parameters<typeof verificationReplay.begin>[0] & { readonly email: string }) {
      const { email, ...operation } = input;
      const decision = yield* verificationReplay
        .begin(operation)
        .pipe(Effect.mapError((cause) => reconciliationUnavailable(refusedReason(cause), cause)));
      if (decision !== 'ISSUE') {
        return yield* reconciliationUnavailable(UNRESOLVED_REASON);
      }
      const { ownerInvocationId, providerSubjectId } = operation;
      return yield* provider.api.sendVerificationEmail({ body: { email } }).pipe(
        // only a failed send gives its claim back: an interrupted or timed-out one may still be running
        Effect.tapError((failure) =>
          providerCallMayStillRun(failure)
            ? Effect.void
            : verificationReplay.releaseUnsubmitted({ ownerInvocationId, providerSubjectId }),
        ),
        Effect.mapError((cause) =>
          reconciliationUnavailable(
            'Commerce portal account reconciliation could not send the verification email',
            cause,
          ),
        ),
      );
    },
    (effect, { providerSubjectId }) => effect.pipe(Effect.ensuring(verificationReplay.release({ providerSubjectId }))),
  );

  return {
    settleCreatedAccount: Effect.fn('CommercePortalAuthAccountCreationReconciliation.settleCreatedAccount')(
      function* settleCreatedAccount({ ownerInvocationId }) {
        const correlated = yield* database
          .select({ email: user.email, providerSubjectId: user.id })
          .from(user)
          .where(eq(user.enrollmentOwnerInvocationId, ownerInvocationId))
          .limit(1)
          .pipe(
            Effect.mapError((cause) =>
              reconciliationUnavailable(
                'The Commerce portal account creation correlation could not be read for reconciliation',
                cause,
              ),
            ),
          );
        const [account] = correlated;
        if (account === undefined) {
          return Option.none();
        }

        const subject = { providerSubjectId: account.providerSubjectId };
        const submissionRecord = yield* accountLookup.verificationRecordOfSubject(subject);
        if (submissionRecord !== 'VERIFIED') {
          yield* sendIfNeverSubmitted({
            email: account.email,
            ownerInvocationId,
            pinnedRoute: yield* accountLookup.emailRouteOfSubject(subject),
            providerSubjectId: account.providerSubjectId,
            replay: true,
            submissionRecord,
          });
        }

        const persisted = yield* database
          .select({ providerSubjectId: user.id })
          .from(user)
          .where(and(eq(user.id, account.providerSubjectId), eq(user.enrollmentOwnerInvocationId, ownerInvocationId)))
          .limit(1)
          .pipe(
            Effect.mapError((cause) =>
              reconciliationUnavailable(
                'The Commerce portal account correlation could not be confirmed after reconciliation',
                cause,
              ),
            ),
          );
        return persisted[0] === undefined
          ? Option.none()
          : Option.some({ providerSubjectId: persisted[0].providerSubjectId });
      },
    ),
  } satisfies CommercePortalAuthAccountCreationReconciliation;
});

export const CommercePortalAuthAccountCreationReconciliationLive = Layer.effect(
  CommercePortalAuthAccountCreationReconciliationService,
  makeCommercePortalAuthAccountCreationReconciliation(),
);
