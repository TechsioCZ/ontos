import { randomUUID } from 'node:crypto';

import {
  EmailDeliveryAcceptanceIndeterminate,
  EmailDeliveryRejected,
  EmailDeliveryUnavailable,
} from '@app/email-delivery/server';
import type { EmailDeliveryError } from '@app/email-delivery/server';
import { eq } from 'drizzle-orm';
import { Effect, Layer, Option, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CommercePortalAuthAccountCreationUnavailable } from '../../api/portal-auth/provider/account-creation-unavailable.ts';
import { COMMERCE_PORTAL_ACCOUNT_CORRELATION_HEADERS } from '../../api/portal-auth/provider/auth.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import {
  EnrollmentActionInvocationIdSchema,
  EnrollmentAttemptIdSchema,
  EnrollmentTenantIdSchema,
} from '../../shared/enrollment-contracts.ts';
import { CommercePortalAuthCommunicationOutcomeReader } from '../../src/portal-auth/communications/communication-outcome-reader.ts';
import type { PortalAuthSourceOutcome } from '../../src/portal-auth/communications/communication-outcome-reader.ts';
import { declaredEmailRouteLayer } from '../../src/portal-auth/communications/email-route.ts';
import { CommercePortalAuthProtectedHandoff } from '../../src/portal-auth/communications/protected-handoff.ts';
import {
  enrollmentVerificationIssuanceRef,
  verificationReplayLayer,
} from '../../src/portal-auth/communications/verification-replay.ts';
import { communicationIssuance, user } from '../../src/portal-auth/persistence/portal-auth-tables.ts';
import {
  headersOf,
  makeEnrollmentContinuation,
  makeGatewayOverReplay,
  makePortalAuthSource,
  makePostgresRealm,
  makeRoutedRealm,
  PASSWORD,
  verificationSendStoreOf,
} from '../support/portal-auth-communications-world.ts';

/**
 * #1616 / #1678 AC-D4: after an unknown outcome neither the enrollment continuation nor a replay of the same enrollment
 * invocation sends the verification e-mail again or creates a new issuance. A PROVEN non-submission behaves as before. The
 * user's own request for a new message is the public route, proven over HTTP in
 * `portal-auth-verification-resend-http.test.ts`. Real Better Auth realm and `commerce_auth` schema in native PostgreSQL.
 * The e-mail transport (DIRECT) and the Communications outcome Read (the scripted cases) are LABELLED DOUBLES; no
 * Communications, worker or provider runs. Every address is FICTIONAL.
 */

const enrollmentOf = (email: string) => ({
  email,
  enrollmentAttemptId: Schema.decodeSync(EnrollmentAttemptIdSchema)(randomUUID()),
  name: 'Verification resend fixture',
  ownerInvocationId: Schema.decodeSync(EnrollmentActionInvocationIdSchema)(randomUUID()),
  password: Redacted.make(PASSWORD),
  tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(randomUUID()),
});
type Enrollment = ReturnType<typeof enrollmentOf>;

const reasonOf = <Value>(effect: Effect.Effect<Value, unknown>) =>
  Effect.flip(effect).pipe(
    Effect.map((failure) =>
      Schema.is(CommercePortalAuthAccountCreationUnavailable)(failure) ? failure.reason : 'another failure',
    ),
  );

const UNRESOLVED = 'earlier verification message is unresolved';
const REPLAY_UNKNOWN = 'does not know what happened to the earlier verification email';
/** A refusal is told apart from an unknown outcome (#1616 AC3), and still sends nothing. */
const REFUSED = 'after the provider refused the verification message';
const REPLAY_REFUSED = 'refused by the provider';

type Routed = Effect.Success<ReturnType<typeof makeRoutedRealm>>;

/** A DIRECT deployment whose transport double answers `failure.current` after counting each hand-over. */
const directDeployment = Effect.fn('VerificationResend.direct')(function* direct(
  caseName: string,
  initial: Option.Option<EmailDeliveryError>,
) {
  const failure = { current: initial };
  const deployment = yield* makeRoutedRealm({
    caseName,
    declaration: 'DIRECT',
    tenantId: randomUUID(),
    transport: () => failure.current,
  });
  return { ...deployment, failure };
});

/** The account committed for the invocation exactly as the gateway commits it, with the process gone before any send. */
const commitWithoutSending = (realm: Routed['realm'], enrollment: Enrollment) =>
  Effect.promise(
    async () =>
      await realm.auth.api.signUpEmail({
        body: { email: enrollment.email, name: enrollment.name, password: PASSWORD },
        headers: new Headers({
          ...Object.fromEntries(headersOf(realm.ip)),
          [COMMERCE_PORTAL_ACCOUNT_CORRELATION_HEADERS.attempt]: enrollment.enrollmentAttemptId,
          [COMMERCE_PORTAL_ACCOUNT_CORRELATION_HEADERS.ownerInvocation]: enrollment.ownerInvocationId,
          [COMMERCE_PORTAL_ACCOUNT_CORRELATION_HEADERS.tenant]: enrollment.tenantId,
        }),
      }),
  );

const UNREPEATED_ANSWERS: readonly (readonly [string, EmailDeliveryError, string, string])[] = [
  ['timeout', new EmailDeliveryAcceptanceIndeterminate({ reason: 'timeout' }), UNRESOLVED, REPLAY_UNKNOWN],
  [
    'server-error',
    new EmailDeliveryUnavailable({ reason: 'provider_unavailable', status: 500 }),
    UNRESOLVED,
    REPLAY_UNKNOWN,
  ],
  ['refusal', new EmailDeliveryRejected({ reason: 'provider_rejected', status: 422 }), REFUSED, REPLAY_REFUSED],
  ['rate-limit', new EmailDeliveryRejected({ reason: 'rate_limited', status: 429 }), REFUSED, REPLAY_REFUSED],
];

describe('DIRECT: nothing is sent again once the transport may have been given the message', () => {
  for (const [name, answer, continuationReason, replayReason] of UNREPEATED_ANSWERS) {
    it.live(`[${name}] neither the continuation nor a replay hands the transport a second message`, () =>
      Effect.gen(function* unknown() {
        const direct = yield* directDeployment(`resend-${name}`, Option.some(answer));
        const enrollment = enrollmentOf(direct.realm.email);
        const operation = { ownerInvocationId: enrollment.ownerInvocationId };
        yield* Effect.flip(direct.gateway.create(enrollment));
        expect(yield* direct.sent).toBe(1);

        // the transport recovers; nothing automatic uses it for this operation
        direct.failure.current = Option.none();
        expect(yield* reasonOf(direct.continuation(operation))).toContain(continuationReason);
        expect(yield* reasonOf(direct.continuation(operation))).toContain(continuationReason);
        expect(yield* reasonOf(direct.gateway.create(enrollment))).toContain(replayReason);
        expect(yield* direct.sent).toBe(1);
      }).pipe(Effect.scoped),
    );
  }

  it.live(
    'an accepted message whose outcome was never recorded is not sent again, and verification reconciles it',
    () =>
      Effect.gen(function* accepted() {
        const direct = yield* directDeployment('resend-accepted', Option.none());
        const enrollment = enrollmentOf(direct.realm.email);
        const operation = { ownerInvocationId: enrollment.ownerInvocationId };
        const { providerSubjectId } = yield* direct.gateway.create(enrollment);
        expect(yield* reasonOf(direct.continuation(operation))).toContain(UNRESOLVED);
        expect(yield* reasonOf(direct.gateway.create(enrollment))).toContain(REPLAY_UNKNOWN);
        expect(yield* direct.sent).toBe(1);

        yield* direct.realm.database.executor
          .update(user)
          .set({ emailVerified: true })
          .where(eq(user.id, providerSubjectId));
        expect(yield* direct.continuation(operation)).toEqual(Option.some({ providerSubjectId }));
        expect(yield* direct.gateway.create(enrollment)).toEqual({ providerSubjectId });
        expect(yield* direct.sent).toBe(1);
      }).pipe(Effect.scoped),
  );
});

/** One pass's own answer, so two passes can run side by side whatever each one answers. */
const settledOrRefused = <Value>(pass: Effect.Effect<Value, unknown>) =>
  pass.pipe(Effect.match({ onFailure: () => 'refused' as const, onSuccess: () => 'settled' as const }));

describe('two passes of one operation hand the transport one message (#1616)', () => {
  it.live('DIRECT: two concurrent continuations of an account nothing was sent for', () =>
    Effect.gen(function* twoContinuations() {
      const direct = yield* directDeployment('resend-two-fibers', Option.none());
      const enrollment = enrollmentOf(direct.realm.email);
      const operation = { ownerInvocationId: enrollment.ownerInvocationId };
      yield* commitWithoutSending(direct.realm, enrollment);
      const answers = yield* Effect.all(
        [settledOrRefused(direct.continuation(operation)), settledOrRefused(direct.continuation(operation))],
        { concurrency: 2 },
      );
      expect(yield* direct.sent).toBe(1);
      expect(answers.toSorted()).toEqual(['refused', 'settled']);
    }).pipe(Effect.scoped),
  );

  it.live('DIRECT: a repeated start and a continuation side by side', () =>
    Effect.gen(function* startAndContinuation() {
      const direct = yield* directDeployment('resend-start-and-pass', Option.none());
      const enrollment = enrollmentOf(direct.realm.email);
      yield* commitWithoutSending(direct.realm, enrollment);
      yield* Effect.all(
        [
          settledOrRefused(direct.gateway.create(enrollment)),
          settledOrRefused(direct.continuation({ ownerInvocationId: enrollment.ownerInvocationId })),
        ],
        { concurrency: 2 },
      );
      expect(yield* direct.sent).toBe(1);
    }).pipe(Effect.scoped),
  );
});

describe('DIRECT: a proven non-submission behaves as before', () => {
  it.live('a message the transport could not be asked to send is sent by the continuation', () =>
    Effect.gen(function* notConfigured() {
      const direct = yield* directDeployment(
        'resend-configuration',
        Option.some(new EmailDeliveryUnavailable({ reason: 'configuration' })),
      );
      const enrollment = enrollmentOf(direct.realm.email);
      const operation = { ownerInvocationId: enrollment.ownerInvocationId };
      yield* Effect.flip(direct.gateway.create(enrollment));
      // still not configured: still proven, so the next pass asks again
      yield* Effect.flip(direct.continuation(operation));
      expect(yield* direct.sent).toBe(2);

      direct.failure.current = Option.none();
      expect(Option.isSome(yield* direct.continuation(operation))).toBe(true);
      expect(yield* direct.sent).toBe(3);
      // that one was accepted: nothing more follows
      yield* Effect.flip(direct.continuation(operation));
      expect(yield* direct.sent).toBe(3);
    }).pipe(Effect.scoped),
  );

  it.live('a replay of a message the transport could not be asked to send sends it', () =>
    Effect.gen(function* replayed() {
      const direct = yield* directDeployment(
        'resend-configuration-replay',
        Option.some(new EmailDeliveryUnavailable({ reason: 'configuration' })),
      );
      const enrollment = enrollmentOf(direct.realm.email);
      yield* Effect.flip(direct.gateway.create(enrollment));
      direct.failure.current = Option.none();
      yield* direct.gateway.create(enrollment);
      expect(yield* direct.sent).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.live('an account committed before any send is sent once', () =>
    Effect.gen(function* neverStarted() {
      const direct = yield* directDeployment('resend-never-started', Option.none());
      const enrollment = enrollmentOf(direct.realm.email);
      const operation = { ownerInvocationId: enrollment.ownerInvocationId };
      yield* commitWithoutSending(direct.realm, enrollment);
      expect(yield* direct.sent).toBe(0);
      expect(Option.isSome(yield* direct.continuation(operation))).toBe(true);
      yield* Effect.flip(direct.continuation(operation));
      expect(yield* direct.sent).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.live('an account that carries no send record is treated as unknown', () =>
    Effect.gen(function* beforeTheRecord() {
      const direct = yield* directDeployment('resend-no-record', Option.none());
      const enrollment = enrollmentOf(direct.realm.email);
      yield* commitWithoutSending(direct.realm, enrollment);
      yield* direct.realm.database.executor
        .update(user)
        .set({ verificationPossibleSubmissions: null })
        .where(eq(user.email, enrollment.email));
      expect(yield* reasonOf(direct.continuation({ ownerInvocationId: enrollment.ownerInvocationId }))).toContain(
        UNRESOLVED,
      );
      expect(yield* direct.sent).toBe(0);
    }).pipe(Effect.scoped),
  );
});

/** What the scripted outcome Read answers; a test changes it between passes. */
interface ScriptedOutcome {
  current: PortalAuthSourceOutcome;
}

/** A COMMUNICATIONS realm whose outcome Read is scripted: the enrollment gateway and continuation share its replay rule. */
const communicationsWithOutcome = Effect.fn('VerificationResend.communications')(function* communications(
  caseName: string,
) {
  const tenantId = randomUUID();
  const world = yield* makePortalAuthSource({ tenantId });
  const realm = yield* makePostgresRealm(
    { delivery: world.rawDelivery, ledgerProbe: world.ledgerProbe, recoveryStore: world.recoveryStore },
    caseName,
  );
  const outcome: ScriptedOutcome = { current: 'NOT_SUBMITTED' };
  const replay = verificationReplayLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(CommercePortalAuthProtectedHandoff, world.handoff),
        declaredEmailRouteLayer('COMMUNICATIONS'),
        Layer.succeed(CommercePortalAuthCommunicationOutcomeReader, {
          outcomeOf: () => Effect.sync(() => outcome.current),
        }),
        commercePortalAuthPlatformCryptoLive,
        verificationSendStoreOf(realm),
      ),
    ),
  );
  const gateway = yield* makeGatewayOverReplay(realm, replay);
  const continuation = yield* makeEnrollmentContinuation(realm, replay);
  /** The issuances and outbox requests Auth holds for this realm: what a Communications message is committed as. */
  const committed = Effect.all(
    {
      issuances: Effect.suspend(() =>
        realm.accountOf(realm.email).pipe(
          Effect.flatMap(([account]) =>
            realm.database.executor
              .select({ issuanceRef: communicationIssuance.issuanceRef })
              .from(communicationIssuance)
              .where(eq(communicationIssuance.providerSubjectId, account?.id ?? '')),
          ),
          Effect.map((rows) => rows.map(({ issuanceRef }) => issuanceRef)),
        ),
      ),
      requests: world.outboxRows.pipe(Effect.map((rows) => rows.length)),
    },
    { concurrency: 1 },
  );
  return { committed, continuation, gateway, outcome, realm };
});

describe('COMMUNICATIONS: nothing new is issued while the earlier message may exist', () => {
  for (const outcome of ['NOT_SUBMITTED', 'IN_PROGRESS', 'ACCEPTED', 'UNCERTAIN', 'NON_ACCEPTANCE_PROVEN'] as const) {
    it.live(`[${outcome}] with its issuance held, the continuation commits no issuance and no request`, () =>
      Effect.gen(function* held() {
        const communications = yield* communicationsWithOutcome(`resend-held-${outcome.toLowerCase()}`);
        const enrollment = enrollmentOf(communications.realm.email);
        const operation = { ownerInvocationId: enrollment.ownerInvocationId };
        yield* communications.gateway.create(enrollment);
        const first = yield* communications.committed;
        expect(first.requests).toBe(1);

        communications.outcome.current = outcome;
        expect(yield* reasonOf(communications.continuation(operation))).toContain(UNRESOLVED);
        expect(yield* reasonOf(communications.continuation(operation))).toContain(UNRESOLVED);
        expect(yield* communications.committed).toEqual(first);
      }).pipe(Effect.scoped),
    );
  }

  it.live('with nothing ever committed, the continuation issues the one issuance of the operation', () =>
    Effect.gen(function* nothingCommitted() {
      const communications = yield* communicationsWithOutcome('resend-none-held');
      const enrollment = enrollmentOf(communications.realm.email);
      const operation = { ownerInvocationId: enrollment.ownerInvocationId };
      yield* commitWithoutSending(communications.realm, enrollment);

      expect(Option.isSome(yield* communications.continuation(operation))).toBe(true);
      const issued = yield* enrollmentVerificationIssuanceRef(enrollment.ownerInvocationId).pipe(
        Effect.provide(commercePortalAuthPlatformCryptoLive),
      );
      expect(yield* communications.committed).toEqual({ issuances: [issued], requests: 1 });
      yield* Effect.flip(communications.continuation(operation));
      expect((yield* communications.committed).requests).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.live('two concurrent continuations commit one issuance and one request', () =>
    Effect.gen(function* twoCommunications() {
      const communications = yield* communicationsWithOutcome('resend-comms-two-fibers');
      const enrollment = enrollmentOf(communications.realm.email);
      const operation = { ownerInvocationId: enrollment.ownerInvocationId };
      yield* commitWithoutSending(communications.realm, enrollment);
      yield* Effect.all(
        [
          settledOrRefused(communications.continuation(operation)),
          settledOrRefused(communications.continuation(operation)),
        ],
        { concurrency: 2 },
      );
      const committed = yield* communications.committed;
      expect([committed.issuances.length, committed.requests]).toEqual([1, 1]);
    }).pipe(Effect.scoped),
  );

  it.live('a repeated start of a verified account settles, with the outcome Read answering nothing useful', () =>
    Effect.gen(function* verifiedReplay() {
      const communications = yield* communicationsWithOutcome('resend-comms-verified');
      const enrollment = enrollmentOf(communications.realm.email);
      const { providerSubjectId } = yield* communications.gateway.create(enrollment);
      communications.outcome.current = 'STOPPED';
      yield* communications.realm.database.executor
        .update(user)
        .set({ emailVerified: true })
        .where(eq(user.id, providerSubjectId));
      expect(yield* communications.gateway.create(enrollment)).toEqual({ providerSubjectId });
      expect((yield* communications.committed).requests).toBe(1);
    }).pipe(Effect.scoped),
  );
});
