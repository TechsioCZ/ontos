import { webCryptoDigestFixture } from '@app/core-runtime/testing/webcrypto-digest';
import { DateTime, Effect, Fiber, Layer, Option, Redacted } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import {
  CommercePortalAuthCommunicationOutcomeReader,
  unavailableCommunicationOutcomeReaderLayer,
} from '../../src/portal-auth/communications/communication-outcome-reader.ts';
import type { PortalAuthSourceOutcome } from '../../src/portal-auth/communications/communication-outcome-reader.ts';
import { declaredEmailRouteLayer } from '../../src/portal-auth/communications/email-route.ts';
import { CommercePortalAuthProtectedHandoff } from '../../src/portal-auth/communications/protected-handoff.ts';
import {
  CommercePortalAuthVerificationReplay,
  enrollmentVerificationIssuanceRef,
  verificationReplayLayer,
  verificationSubmissionRecordOf,
} from '../../src/portal-auth/communications/verification-replay.ts';
import { CommerceAuthSha256, makeCommerceAuthSha256 } from '../../src/portal-auth/sha256.ts';
import {
  handoffOverDouble,
  holdWithRequest,
  verificationSendStoreDoubleLayer,
} from '../support/portal-auth-communication-store.double.ts';

/**
 * #1406 AUTH-COM-09, D.2 and D.9: one enrollment operation causes ONE verification issuance with its OWN identity, and a replay
 * of the same operation sends nothing and issues nothing on uncertainty. The outcomes below are scripted; the end-to-end suite
 * reads the real outcome from Communications' history.
 */

const INVOCATION = '22222222-2222-4222-8222-222222222222';
const SUBJECT = 'subject-1';
/** An operation that started on Communications and is replayed while the deployment is still on it. */
const communicationsRoute = declaredEmailRouteLayer('COMMUNICATIONS');
const pinnedRoute = Option.some('COMMUNICATIONS' as const);

const replayWith = (
  outcome: PortalAuthSourceOutcome,
  platformCrypto: Layer.Layer<CommerceAuthSha256> = commercePortalAuthPlatformCryptoLive,
) => {
  const handoff = handoffOverDouble(() => Effect.succeed('CURRENT'));
  const reader = Layer.succeed(CommercePortalAuthCommunicationOutcomeReader, {
    outcomeOf: () => Effect.succeed(outcome),
  });
  return Layer.mergeAll(
    handoff,
    verificationReplayLayer.pipe(
      Layer.provide(
        Layer.mergeAll(communicationsRoute, handoff, reader, platformCrypto, verificationSendStoreDoubleLayer),
      ),
    ),
  );
};

/** The first creation held the operation's issuance with its request (Communications may or may not have admitted it). */
const holdTheIssuance = Effect.gen(function* holdIssuance() {
  const handoff = yield* CommercePortalAuthProtectedHandoff;
  const issuanceRef = yield* enrollmentVerificationIssuanceRef(INVOCATION).pipe(
    Effect.provide(commercePortalAuthPlatformCryptoLive),
  );
  const issuedAt = DateTime.makeUnsafe('2026-11-19T10:00:00.000Z');
  yield* holdWithRequest(
    handoff,
    {
      endpoint: Redacted.make('fictional@example.test'),
      issuance: {
        expiresAt: DateTime.add(issuedAt, { hours: 1 }),
        flow: 'verify-email',
        issuanceRef,
        issuedAt,
        providerSubjectId: SUBJECT,
      },
      secret: Redacted.make('https://fictional.example.test/verify'),
    },
    true,
  );
});

const decideReplay = (held: boolean) =>
  Effect.gen(function* decide() {
    const replay = yield* CommercePortalAuthVerificationReplay;
    const handoff = yield* CommercePortalAuthProtectedHandoff;
    if (held) {
      yield* holdTheIssuance;
    }
    const decision = yield* Effect.result(
      replay.begin({
        ownerInvocationId: INVOCATION,
        pinnedRoute,
        providerSubjectId: SUBJECT,
        replay: true,
        submissionRecord: 'POSSIBLY_SUBMITTED',
      }),
    );
    const reserved = yield* handoff.takeReservation('verify-email', SUBJECT);
    return { decision, reserved };
  });

const replayOutcome = (layer: ReturnType<typeof replayWith>, held: boolean) =>
  decideReplay(held).pipe(Effect.provide(layer));

describe('The enrollment verification issuance and its replay (#1406)', () => {
  it.effect(
    'the issuance identity derives from the operation under a fixed namespace: stable, one-way, and never the invocation itself',
    () =>
      Effect.gen(function* identity() {
        const first = yield* enrollmentVerificationIssuanceRef(INVOCATION);
        const again = yield* enrollmentVerificationIssuanceRef(INVOCATION);
        const other = yield* enrollmentVerificationIssuanceRef('33333333-3333-4333-8333-333333333333');
        expect(first).toBe(again);
        expect(first).not.toBe(other);
        expect(first).toMatch(/^pae-[0-9a-f]{40}$/u);
        expect(first).not.toContain(INVOCATION);
      }).pipe(Effect.provide(commercePortalAuthPlatformCryptoLive)),
  );

  for (const [name, digest] of [
    ['fails', () => Promise.reject(new Error('Host digest unavailable'))],
    ['stalls', () => Promise.withResolvers<ArrayBuffer>().promise],
  ] as const) {
    it.effect(`a host digest that ${name} reports unavailability without reserving an issuance`, () =>
      Effect.gen(function* boundedReplay() {
        const platform = Layer.succeed(CommerceAuthSha256, makeCommerceAuthSha256(webCryptoDigestFixture(digest)));
        const fiber = yield* replayOutcome(replayWith('NOT_SUBMITTED', platform), false).pipe(Effect.forkChild);
        yield* TestClock.adjust('5 seconds');
        const { decision, reserved } = yield* Fiber.join(fiber);
        expect(decision).toMatchObject({
          failure: { _tag: 'VerificationReplayUnavailable', reason: 'OUTCOME_UNAVAILABLE' },
        });
        expect(Option.isNone(reserved)).toBe(true);
      }),
    );
  }

  it.effect('the first creation of an operation reserves its issuance for the provider callback', () =>
    Effect.gen(function* firstCreation() {
      const replay = yield* CommercePortalAuthVerificationReplay;
      const handoff = yield* CommercePortalAuthProtectedHandoff;
      expect(
        yield* replay.begin({
          ownerInvocationId: INVOCATION,
          pinnedRoute,
          providerSubjectId: SUBJECT,
          replay: false,
          submissionRecord: 'NEVER_SUBMITTED',
        }),
      ).toBe('ISSUE');
      const reserved = Option.getOrThrow(yield* handoff.takeReservation('verify-email', SUBJECT));
      expect(reserved.enrollmentOwnerInvocationId).toBe(INVOCATION);
      expect(reserved.issuanceRef).toBe(yield* enrollmentVerificationIssuanceRef(INVOCATION));
      // the send is claimed: while it is, no other pass of the operation may send
      expect(
        yield* Effect.flip(
          replay.begin({
            ownerInvocationId: INVOCATION,
            pinnedRoute,
            providerSubjectId: SUBJECT,
            replay: false,
            submissionRecord: 'NEVER_SUBMITTED',
          }),
        ),
      ).toMatchObject({ reason: 'PREVIOUS_OUTCOME_UNKNOWN' });
      // a send that failed with nothing held gives the claim back
      yield* replay.releaseUnsubmitted({ ownerInvocationId: INVOCATION, providerSubjectId: SUBJECT });
      // release drops a reservation nobody took, so a user-initiated resend can never borrow it
      yield* replay.begin({
        ownerInvocationId: INVOCATION,
        pinnedRoute,
        providerSubjectId: SUBJECT,
        replay: false,
        submissionRecord: 'NEVER_SUBMITTED',
      });
      yield* replay.release({ providerSubjectId: SUBJECT });
      expect(Option.isNone(yield* handoff.takeReservation('verify-email', SUBJECT))).toBe(true);
    }).pipe(Effect.provide(replayWith('NOT_SUBMITTED')), Effect.provide(commercePortalAuthPlatformCryptoLive)),
  );

  it.effect('a replay issues only when Communications has NO request for the issuance', () =>
    Effect.gen(function* notSubmitted() {
      const { decision, reserved } = yield* replayOutcome(replayWith('NOT_SUBMITTED'), false);
      expect(decision).toMatchObject({ success: 'ISSUE' });
      expect(Option.isSome(reserved)).toBe(true);
    }).pipe(Effect.provide(commercePortalAuthPlatformCryptoLive)),
  );

  it.effect(
    "#1405 E23-11: an operation whose issuance Auth never held converges on Auth's own record, without the outcome Read",
    () => {
      const handoff = handoffOverDouble(() => Effect.succeed('CURRENT'));
      // the production API composition: the outcome Read cannot be asked at request time
      const layer = Layer.mergeAll(
        handoff,
        verificationReplayLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              communicationsRoute,
              handoff,
              unavailableCommunicationOutcomeReaderLayer,
              commercePortalAuthPlatformCryptoLive,
              verificationSendStoreDoubleLayer,
            ),
          ),
        ),
      );
      return Effect.gen(function* converges() {
        const { decision, reserved } = yield* decideReplay(false);
        // no issuance held means no request was ever committed: the same deterministic issuance is issued once
        expect(decision).toMatchObject({ success: 'ISSUE' });
        expect(Option.getOrThrow(reserved).issuanceRef).toBe(yield* enrollmentVerificationIssuanceRef(INVOCATION));
        // the account claim is taken: a second pass while it is sends nothing
        const again = yield* decideReplay(false);
        expect(again.decision).toMatchObject({
          failure: { _tag: 'VerificationReplayUnavailable', reason: 'PREVIOUS_OUTCOME_UNKNOWN' },
        });
        expect(Option.isNone(again.reserved)).toBe(true);
      }).pipe(Effect.provide(layer), Effect.provide(commercePortalAuthPlatformCryptoLive));
    },
  );

  it.effect(
    'REGRESSION: a request this process submitted whose answer was lost is never NOT_SUBMITTED: a replay issues no second link',
    () =>
      Effect.gen(function* lostAnswer() {
        const handoff = yield* CommercePortalAuthProtectedHandoff;
        const replay = yield* CommercePortalAuthVerificationReplay;
        const issuanceRef = yield* enrollmentVerificationIssuanceRef(INVOCATION);
        const issuedAt = DateTime.makeUnsafe('2026-11-19T10:00:00.000Z');
        // the first creation held the issuance with its request; Communications may have admitted it with a lost answer
        yield* holdWithRequest(
          handoff,
          {
            endpoint: Redacted.make('fictional@example.test'),
            issuance: {
              expiresAt: DateTime.add(issuedAt, { hours: 1 }),
              flow: 'verify-email',
              issuanceRef,
              issuedAt,
              providerSubjectId: SUBJECT,
            },
            secret: Redacted.make('https://fictional.example.test/verify'),
          },
          true,
        );
        const decision = yield* replay.begin({
          ownerInvocationId: INVOCATION,
          pinnedRoute,
          providerSubjectId: SUBJECT,
          replay: true,
          submissionRecord: 'POSSIBLY_SUBMITTED',
        });
        expect(decision).toBe('NO_NEW_ISSUANCE');
        expect(Option.isNone(yield* handoff.takeReservation('verify-email', SUBJECT))).toBe(true);
      }).pipe(Effect.provide(replayWith('NOT_SUBMITTED')), Effect.provide(commercePortalAuthPlatformCryptoLive)),
  );

  it.effect(
    'A2: a held issuance that expired while Communications holds no request for it stops truthfully: nothing owed, nothing issued',
    () =>
      Effect.gen(function* expiredUnsubmitted() {
        const handoff = yield* CommercePortalAuthProtectedHandoff;
        const replay = yield* CommercePortalAuthVerificationReplay;
        const issuanceRef = yield* enrollmentVerificationIssuanceRef(INVOCATION);
        const issuedAt = DateTime.makeUnsafe('2026-11-19T10:00:00.000Z');
        const expiresAt = DateTime.add(issuedAt, { hours: 1 });
        yield* holdWithRequest(
          handoff,
          {
            endpoint: Redacted.make('fictional@example.test'),
            issuance: { expiresAt, flow: 'verify-email', issuanceRef, issuedAt, providerSubjectId: SUBJECT },
            secret: Redacted.make('https://fictional.example.test/verify'),
          },
          true,
        );
        const begin = replay.begin({
          ownerInvocationId: INVOCATION,
          pinnedRoute,
          providerSubjectId: SUBJECT,
          replay: true,
          submissionRecord: 'POSSIBLY_SUBMITTED',
        });
        // while usable, the committed request is still owed: no second link
        yield* TestClock.setTime(DateTime.subtract(expiresAt, { minutes: 1 }).epochMilliseconds);
        expect(yield* begin).toBe('NO_NEW_ISSUANCE');
        // expired and never admitted by Communications (the relay closed its row EXPIRED unsubmitted)
        yield* TestClock.setTime(expiresAt.epochMilliseconds);
        const stopped = yield* Effect.flip(begin);
        expect(stopped).toMatchObject({ reason: 'PREVIOUS_ISSUANCE_EXPIRED' });
        // the spent deterministic issuance is never reserved again
        expect(Option.isNone(yield* handoff.takeReservation('verify-email', SUBJECT))).toBe(true);
      }).pipe(
        Effect.provide(replayWith('NOT_SUBMITTED')),
        Effect.provide(commercePortalAuthPlatformCryptoLive),
        Effect.provide(TestClock.layer()),
      ),
  );

  for (const outcome of ['IN_PROGRESS', 'ACCEPTED', 'UNCERTAIN', 'NON_ACCEPTANCE_PROVEN'] as const) {
    it.effect(
      `[${outcome}] a replay sends nothing and issues nothing: the message exists or continues under its own recovery rule`,
      () =>
        Effect.gen(function* noNewIssuance() {
          const { decision, reserved } = yield* replayOutcome(replayWith(outcome), true);
          expect(decision).toMatchObject({ success: 'NO_NEW_ISSUANCE' });
          expect(Option.isNone(reserved)).toBe(true);
        }).pipe(Effect.provide(commercePortalAuthPlatformCryptoLive)),
    );
  }

  it.effect('[STOPPED] a replay never repairs a stopped message by issuing another link', () =>
    Effect.gen(function* stopped() {
      const { decision, reserved } = yield* replayOutcome(replayWith('STOPPED'), true);
      expect(decision).toMatchObject({
        failure: { _tag: 'VerificationReplayUnavailable', reason: 'PREVIOUS_ISSUANCE_STOPPED' },
      });
      expect(Option.isNone(reserved)).toBe(true);
    }).pipe(Effect.provide(commercePortalAuthPlatformCryptoLive)),
  );

  it.effect('an unavailable outcome Read (the production default) sends and issues nothing for a held issuance', () => {
    const handoff = handoffOverDouble(() => Effect.succeed('CURRENT'));
    const layer = Layer.mergeAll(
      handoff,
      verificationReplayLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            communicationsRoute,
            handoff,
            unavailableCommunicationOutcomeReaderLayer,
            commercePortalAuthPlatformCryptoLive,
            verificationSendStoreDoubleLayer,
          ),
        ),
      ),
    );
    return Effect.gen(function* unavailable() {
      // a held issuance has a committed request: which outcome it reached only the source workflow may ask, so nothing is sent
      const { decision, reserved } = yield* replayOutcome(layer, true);
      expect(decision).toMatchObject({
        failure: { _tag: 'VerificationReplayUnavailable', reason: 'OUTCOME_UNAVAILABLE' },
      });
      expect(Option.isNone(reserved)).toBe(true);
    }).pipe(Effect.provide(commercePortalAuthPlatformCryptoLive));
  });

  for (const [submissionRecord, expected] of [
    ['NEVER_SUBMITTED', { success: 'ISSUE' }],
    ['VERIFIED', { success: 'NO_NEW_ISSUANCE' }],
    ['POSSIBLY_SUBMITTED', { failure: { _tag: 'VerificationReplayUnavailable', reason: 'PREVIOUS_OUTCOME_UNKNOWN' } }],
    ['REFUSED', { failure: { _tag: 'VerificationReplayUnavailable', reason: 'PREVIOUS_SUBMISSION_REFUSED' } }],
  ] as const) {
    it.effect(`[#1616 DIRECT ${submissionRecord}] a direct replay sends only when no earlier message ever left`, () => {
      const layer = verificationReplayLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            declaredEmailRouteLayer('DIRECT'),
            handoffOverDouble(() => Effect.succeed('CURRENT')),
            unavailableCommunicationOutcomeReaderLayer,
            commercePortalAuthPlatformCryptoLive,
            verificationSendStoreDoubleLayer,
          ),
        ),
      );
      return Effect.gen(function* direct() {
        const replay = yield* CommercePortalAuthVerificationReplay;
        const decision = yield* Effect.result(
          replay.begin({
            ownerInvocationId: INVOCATION,
            pinnedRoute: Option.some('DIRECT'),
            providerSubjectId: SUBJECT,
            replay: true,
            submissionRecord,
          }),
        );
        expect(decision).toMatchObject(expected);
      }).pipe(Effect.provide(layer), Effect.provide(commercePortalAuthPlatformCryptoLive));
    });
  }

  it.effect('[#1616] an account row proves "never submitted" only with a recorded zero', () =>
    Effect.sync(() => {
      const records = (
        [
          [false, 0, 0],
          [false, 1, 0],
          [false, 2, 1],
          [false, 1, 1],
          [false, null, 0],
          [true, null, 0],
        ] as const
      ).map(([emailVerified, possibleSubmissions, refusedSubmissions]) =>
        verificationSubmissionRecordOf({ emailVerified, possibleSubmissions, refusedSubmissions }),
      );
      expect(records).toEqual([
        'NEVER_SUBMITTED',
        'POSSIBLY_SUBMITTED',
        'POSSIBLY_SUBMITTED',
        'REFUSED',
        'POSSIBLY_SUBMITTED',
        'VERIFIED',
      ]);
    }),
  );

  it.effect('[#1616] a replay of a verified Communications account needs no message and asks no outcome', () => {
    const handoff = handoffOverDouble(() => Effect.succeed('CURRENT'));
    const layer = verificationReplayLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          communicationsRoute,
          handoff,
          unavailableCommunicationOutcomeReaderLayer,
          commercePortalAuthPlatformCryptoLive,
          verificationSendStoreDoubleLayer,
        ),
      ),
    );
    return Effect.gen(function* verified() {
      const replay = yield* CommercePortalAuthVerificationReplay;
      expect(
        yield* replay.begin({
          ownerInvocationId: INVOCATION,
          pinnedRoute,
          providerSubjectId: SUBJECT,
          replay: true,
          submissionRecord: 'VERIFIED',
        }),
      ).toBe('NO_NEW_ISSUANCE');
    }).pipe(Effect.provide(layer), Effect.provide(commercePortalAuthPlatformCryptoLive));
  });
});
