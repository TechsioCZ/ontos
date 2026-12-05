import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { CommerceAuthSha256 } from '../sha256.ts';
import type { PlatformError } from 'effect';

import { withCause } from '../../../api/portal-auth/problems-support.ts';
import { PortalAuthIssuanceRefSchema } from '../../../shared/portal-auth-communications.ts';
import type { PortalAuthIssuanceRef } from '../../../shared/portal-auth-communications.ts';
import { CommercePortalAuthCommunicationOutcomeReader } from './communication-outcome-reader.ts';
import { CommercePortalAuthEmailRoute } from './email-route.ts';
import type { PortalAuthEmailRoute } from './email-route.ts';
import { CommercePortalAuthProtectedHandoff } from './protected-handoff.ts';
import { CommercePortalAuthVerificationSendStore } from './verification-send-store.ts';
import { VerificationReplayUnavailable } from './verification-replay-unavailable.ts';

/**
 * The enrollment replay rule of the verification e-mail (#1406 D.9, AUTH-COM-09, #1681). One enrollment operation (the
 * `ownerInvocationId`) stays on the ROUTE it started on, pinned on its account, and a replay may never send a second message
 * or issue a second link on mere uncertainty or because the deployment's route changed.
 *
 * An operation is a Communications one when its pin says so or Auth holds its deterministic issuance. Any other operation
 * (pinned `DIRECT`, or from before the pin with no issuance, so no Communication Request was ever committed for it) is
 * answered only while the deployment is still on `DIRECT`; otherwise nothing is sent (`PREVIOUS_ROUTE_DIFFERS`). On
 * `DIRECT` it is sent only while the account's record proves that no verification e-mail ever left; while one may have
 * left the outcome is unknown and stays unknown (`PREVIOUS_OUTCOME_UNKNOWN`, #1616), and when the provider refused every
 * one that was handed over it says so (`PREVIOUS_SUBMISSION_REFUSED`); neither is sent again.
 *
 * A replay of a verified account needs no message, whatever the route. Every `ISSUE`, the first creation included, is
 * claimed on the account row in one conditional write before the send, so two passes never both send.
 *
 * A Communications operation causes ONE verification issuance; the issuance has its own identity, derived from the invocation
 * under a fixed namespace, so a replay of the same invocation names the SAME issuance and therefore the same Communication
 * Request, intent and last outcome. It is never sent directly:
 *
 * - Auth holds no issuance of the operation: its own record proves that no request was ever committed (the issuance and its
 *   request commit together, and no issuance row is deleted), so nothing was ever sent and the same issuance is issued, if
 *   the deployment is still on `COMMUNICATIONS`, without asking Communications (#1405 E23-11: a request-time replay has no
 *   source authority to ask the outcome Read, and needs none here);
 * - NOT_SUBMITTED: Communications has NO request for a held issuance (any ADMITTED request is never NOT_SUBMITTED, whatever
 *   the caller saw: a timeout does not un-admit it). A held issuance has a committed request in the
 *   Auth-local outbox: owed, not NOT_SUBMITTED, while it is usable. A held issuance that EXPIRED while Communications still
 *   holds no request for it can never be sent any more (the relay closes its row EXPIRED unsubmitted, and Communications
 *   stops any handoff past the request's `validUntil`), so the replay stops truthfully instead of claiming a message is owed;
 *   it never issues the same deterministic issuance again (that identity is already spent);
 * - IN_PROGRESS, ACCEPTED, UNCERTAIN, NON_ACCEPTANCE_PROVEN: a message exists or is being continued under the approved
 *   recovery rule of the SAME intent; the replay sends nothing and issues nothing (an uncertain effect is reconciled, a
 *   proven non-acceptance continues the same intent, never a new link);
 * - STOPPED: Communications decided no message leaves; the replay does not repair it by issuing another one;
 * - the outcome of a HELD issuance cannot be established: nothing is sent either. This is where the API process stays
 *   fail-closed: only the source workflow, inside its own Outbox delivery, may ask the outcome Read, so the replay answers
 *   `OUTCOME_UNAVAILABLE` and the Attempt stays retryable. Every outcome of a held issuance means "no new issuance" anyway
 *   (owed, existing, continuing, stopped or expired), so the only thing lost is which of those it is, never a message.
 *
 * Only Auth itself issues a new issuance (a user-initiated resend through the provider), never a replay. The enrollment
 * continuation asks this same rule before it sends, and sends only on `ISSUE`. A user's own request for a new e-mail is
 * not a replay: it asks only `requireOriginalRoute`.
 */
export const VerificationReplayDecisionSchema = Schema.Literals(['ISSUE', 'NO_NEW_ISSUANCE']);
export type VerificationReplayDecision = typeof VerificationReplayDecisionSchema.Type;

/** What Auth's own account row proves about the verification e-mails of the account. */
export const VerificationSubmissionRecordSchema = Schema.Literals([
  'NEVER_SUBMITTED',
  'POSSIBLY_SUBMITTED',
  'REFUSED',
  'VERIFIED',
]);
export type VerificationSubmissionRecord = typeof VerificationSubmissionRecordSchema.Type;

export const verificationSubmissionRecordOf = (account: {
  readonly emailVerified: boolean;
  readonly possibleSubmissions: number | null;
  readonly refusedSubmissions: number;
}): VerificationSubmissionRecord => {
  if (account.emailVerified) {
    return 'VERIFIED';
  }
  if (account.possibleSubmissions === 0) {
    return 'NEVER_SUBMITTED';
  }
  // refused only when every possible submission was; no record at all proves nothing
  return account.possibleSubmissions !== null && account.refusedSubmissions >= account.possibleSubmissions
    ? 'REFUSED'
    : 'POSSIBLY_SUBMITTED';
};

export interface VerificationReplayService {
  /**
   * Asks, before the provider issues the verification link of one enrollment operation, whether it may. `ISSUE` lets the
   * provider send on the deployment's route (on `COMMUNICATIONS` it has reserved the deterministic issuance for the
   * provider callback); `NO_NEW_ISSUANCE` means a message already exists or is owed to the previous issuance, so the caller
   * must send nothing and issue nothing.
   */
  readonly begin: (input: {
    readonly ownerInvocationId: string;
    /** The route pinned on the account of a replayed operation; none for an account created before the pin. */
    readonly pinnedRoute: Option.Option<PortalAuthEmailRoute>;
    readonly providerSubjectId: string;
    readonly replay: boolean;
    /** Read from the account of a replayed operation; only a direct operation is decided by it. */
    readonly submissionRecord: VerificationSubmissionRecord;
  }) => Effect.Effect<VerificationReplayDecision, VerificationReplayUnavailable>;
  /** Drops the reservation once the provider call is over, so a later issuance of the same subject (a user-initiated resend) can never borrow it. */
  readonly release: (input: { readonly providerSubjectId: string }) => Effect.Effect<void>;
  /**
   * Gives the claim of an `ISSUE` back after its send FAILED, only when nothing was submitted: on `DIRECT` while the
   * account still records zero, on `COMMUNICATIONS` while Auth holds no issuance of the operation. When that cannot be
   * told the claim stays.
   */
  readonly releaseUnsubmitted: (input: {
    readonly ownerInvocationId: string;
    readonly providerSubjectId: string;
  }) => Effect.Effect<void>;
  /**
   * Fails unless the deployment is on the route the operation started on: its pin, or else `COMMUNICATIONS` when Auth
   * holds its deterministic issuance and `DIRECT` when it holds none. A user's own request asks this before it sends.
   */
  readonly requireOriginalRoute: (input: {
    readonly ownerInvocationId: string;
    readonly pinnedRoute: Option.Option<PortalAuthEmailRoute>;
  }) => Effect.Effect<void, VerificationReplayUnavailable>;
}

export class CommercePortalAuthVerificationReplay extends Context.Service<
  CommercePortalAuthVerificationReplay,
  VerificationReplayService
>()(
  '@app/commerce-customer-context/portal-auth/communications/verification-replay/CommercePortalAuthVerificationReplay',
) {}

const decodeIssuanceRef = Schema.decodeUnknownEffect(PortalAuthIssuanceRefSchema);
const VERIFY_EMAIL = 'verify-email' as const;
const ISSUE = 'ISSUE' as const;
const NO_NEW_ISSUANCE = 'NO_NEW_ISSUANCE' as const;
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** The deterministic issuance of one enrollment operation: namespaced, one-way and distinct from the invocation identity itself. */
export const enrollmentVerificationIssuanceRef = (
  ownerInvocationId: string,
): Effect.Effect<PortalAuthIssuanceRef, PlatformError.PlatformError | Schema.SchemaError, CommerceAuthSha256> =>
  CommerceAuthSha256.pipe(
    Effect.flatMap((crypto) => crypto.hash(`portal-auth.verify-email.enrollment|${ownerInvocationId}`)),
    Effect.flatMap((digest) => decodeIssuanceRef(`pae-${hex(digest).slice(0, 40)}`)),
  );

const unavailable = (cause: unknown) =>
  withCause(new VerificationReplayUnavailable({ reason: 'OUTCOME_UNAVAILABLE' }), cause);
const routeDiffers = () => new VerificationReplayUnavailable({ reason: 'PREVIOUS_ROUTE_DIFFERS' });

/** A claim that cannot be given back stays taken: nothing is then sent automatically. */
const claimStays = ({ _tag }: { readonly _tag: string }) =>
  Effect.annotateLogs(Effect.logWarning('A Portal Auth verification send claim was not given back'), {
    failure: _tag,
  });

export const makeVerificationReplay = Effect.fn('CommercePortalAuthVerificationReplay.make')(
  function* makeVerificationReplayEffect() {
    const emailRoute = yield* CommercePortalAuthEmailRoute;
    const handoff = yield* CommercePortalAuthProtectedHandoff;
    const outcomes = yield* CommercePortalAuthCommunicationOutcomeReader;
    const sends = yield* CommercePortalAuthVerificationSendStore;
    const context = yield* Effect.context<CommerceAuthSha256>();
    const issuanceRefOf = (ownerInvocationId: string) =>
      enrollmentVerificationIssuanceRef(ownerInvocationId).pipe(
        Effect.provideContext(context),
        Effect.mapError(unavailable),
      );
    /** Claims the send, then lets the provider send on `route`; a Communications send takes the operation's deterministic issuance. */
    const issueOn = Effect.fn('CommercePortalAuthVerificationReplay.issue')(function* issue(
      route: PortalAuthEmailRoute,
      input: { readonly ownerInvocationId: string; readonly providerSubjectId: string },
    ) {
      const claimed = yield* sends
        .claim({ onlyWhenNothingSubmitted: route === 'DIRECT', providerSubjectId: input.providerSubjectId })
        .pipe(Effect.mapError(unavailable));
      if (!claimed) {
        return yield* new VerificationReplayUnavailable({ reason: 'PREVIOUS_OUTCOME_UNKNOWN' });
      }
      if (route === 'COMMUNICATIONS') {
        const issuanceRef = yield* issuanceRefOf(input.ownerInvocationId);
        yield* handoff.reserve({
          flow: VERIFY_EMAIL,
          providerSubjectId: input.providerSubjectId,
          reservation: { enrollmentOwnerInvocationId: input.ownerInvocationId, issuanceRef },
        });
      }
      return ISSUE;
    });
    const currentRoute = emailRoute.current.pipe(
      Effect.mapError((cause) => withCause(new VerificationReplayUnavailable({ reason: 'ROUTE_UNDETERMINED' }), cause)),
    );
    const heldIssuanceOf = (issuanceRef: PortalAuthIssuanceRef) =>
      handoff.issuanceOf(issuanceRef).pipe(Effect.mapError(unavailable));
    const begin: VerificationReplayService['begin'] = Effect.fn('CommercePortalAuthVerificationReplay.begin')(
      function* beginIssuance({ ownerInvocationId, pinnedRoute, providerSubjectId, replay, submissionRecord }) {
        const operation = { ownerInvocationId, providerSubjectId };
        if (replay && submissionRecord === 'VERIFIED') {
          return NO_NEW_ISSUANCE;
        }
        const route = yield* currentRoute;
        if (!replay) {
          return yield* issueOn(route, operation);
        }
        const issuanceRef = yield* issuanceRefOf(ownerInvocationId);
        const held = yield* heldIssuanceOf(issuanceRef);
        const pinnedToCommunications = Option.contains(pinnedRoute, 'COMMUNICATIONS');
        if (Option.isNone(held) && !pinnedToCommunications) {
          // never a Communications operation: answered only while the deployment is direct
          if (route !== 'DIRECT') {
            return yield* routeDiffers();
          }
          if (submissionRecord === 'REFUSED') {
            return yield* new VerificationReplayUnavailable({ reason: 'PREVIOUS_SUBMISSION_REFUSED' });
          }
          if (submissionRecord === 'POSSIBLY_SUBMITTED') {
            return yield* new VerificationReplayUnavailable({ reason: 'PREVIOUS_OUTCOME_UNKNOWN' });
          }
          return yield* issueOn(route, operation);
        }
        if (Option.isNone(held)) {
          // Auth's own stored record is the source authority here: the issuance and its Communication Request commit together
          // (`hold`) and no issuance row is ever deleted, so an operation whose deterministic issuance Auth does not hold never
          // recorded a request, and Communications cannot hold one for it. Nothing was submitted; the outcome Read is not asked
          // (a request-time replay has no source authority to ask it). Issuing names the SAME deterministic issuance, so even a
          // request Communications did hold would be the same occurrence, never a second message; the account claim keeps
          // two passes from both sending.
          return route === 'COMMUNICATIONS' ? yield* issueOn(route, operation) : yield* routeDiffers();
        }
        const outcome = yield* outcomes.outcomeOf({ flow: VERIFY_EMAIL, issuanceRef });
        if (outcome === 'NOT_SUBMITTED') {
          // A held issuance was committed together with its request in the Auth-local outbox, so its request exists and the relay
          // submits it (or already has, with a lost answer that `NOT_SUBMITTED` cannot yet show). That is a request owed to the
          // previous issuance, never proof that nothing was submitted.
          const now = yield* DateTime.now;
          if (!DateTime.isGreaterThan(held.value.expiresAt, now)) {
            // never submitted and no longer usable: nothing is owed and nothing can be sent for it any more
            return yield* new VerificationReplayUnavailable({ reason: 'PREVIOUS_ISSUANCE_EXPIRED' });
          }
          return NO_NEW_ISSUANCE;
        }
        if (outcome === 'STOPPED') {
          // nothing leaves for this issuance and a replay never repairs it: the Attempt stays retryable, truthfully unfinished
          return yield* new VerificationReplayUnavailable({ reason: 'PREVIOUS_ISSUANCE_STOPPED' });
        }
        return NO_NEW_ISSUANCE;
      },
    );
    const release: VerificationReplayService['release'] = ({ providerSubjectId }) =>
      handoff.takeReservation(VERIFY_EMAIL, providerSubjectId).pipe(Effect.asVoid);
    const giveClaimBack = Effect.fn('CommercePortalAuthVerificationReplay.releaseUnsubmitted')(function* giveBack({
      ownerInvocationId,
      providerSubjectId,
    }: Parameters<VerificationReplayService['releaseUnsubmitted']>[0]) {
      const route = yield* currentRoute;
      if (route === 'COMMUNICATIONS') {
        const held = yield* issuanceRefOf(ownerInvocationId).pipe(Effect.flatMap(heldIssuanceOf));
        if (Option.isSome(held)) {
          return;
        }
      }
      yield* sends.releaseClaim({ onlyWhenNothingSubmitted: route === 'DIRECT', providerSubjectId });
    });
    const releaseUnsubmitted: VerificationReplayService['releaseUnsubmitted'] = (input) =>
      giveClaimBack(input).pipe(
        Effect.catchTags({ VerificationReplayUnavailable: claimStays, VerificationSendStoreUnavailable: claimStays }),
      );
    const requireOriginalRoute: VerificationReplayService['requireOriginalRoute'] = Effect.fn(
      'CommercePortalAuthVerificationReplay.requireOriginalRoute',
    )(function* originalRoute({ ownerInvocationId, pinnedRoute }) {
      const route = yield* currentRoute;
      const started = Option.isSome(pinnedRoute)
        ? pinnedRoute.value
        : yield* issuanceRefOf(ownerInvocationId).pipe(
            Effect.flatMap(heldIssuanceOf),
            Effect.map((held) => (Option.isSome(held) ? ('COMMUNICATIONS' as const) : ('DIRECT' as const))),
          );
      return yield* started === route ? Effect.void : Effect.fail(routeDiffers());
    });
    return { begin, release, releaseUnsubmitted, requireOriginalRoute } satisfies VerificationReplayService;
  },
);

export const verificationReplayLayer = Layer.effect(CommercePortalAuthVerificationReplay, makeVerificationReplay());
