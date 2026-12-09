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
} from '../support/portal-auth-communications-world.ts';

/**
 * OD-4 (#1616): the enrollment continuation is a read-only observation on BOTH routes: whatever the first send answered, any
 * number of passes adds no provider request, and once the user verified it reconciles with no send. The count is the same
 * on DIRECT (hand-overs to the transport) and on COMMUNICATIONS (committed Communication Requests). #1681: a replay of the
 * same enrollment invocation keeps the existing DIRECT path (each replay of an unverified account re-issues the link once),
 * and on COMMUNICATIONS creates no new issuance while the earlier message may exist (#1678 AC-D4). The user's own request
 * for a new message is the public route, proven over HTTP in `portal-auth-verification-resend-http.test.ts`. Real Better
 * Auth realm and `commerce_auth` schema in native PostgreSQL.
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
  verificationOrigin: new URL('https://storefront.example.test'),
});
type Enrollment = ReturnType<typeof enrollmentOf>;

const reasonOf = <Value>(effect: Effect.Effect<Value, unknown>) =>
  Effect.flip(effect).pipe(
    Effect.map((failure) =>
      Schema.is(CommercePortalAuthAccountCreationUnavailable)(failure) ? failure.reason : 'another failure',
    ),
  );

/** OD-4: an unverified account leaves the continuation unresolved, on every route. */
const NOT_VERIFIED = 'is not verified yet';
const PASSES = 3;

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

/** The user verifies the address of the account created for the enrollment (the link itself is not needed here). */
const verify = (realm: Routed['realm'], email: string) =>
  realm.database.executor.update(user).set({ emailVerified: true }).where(eq(user.email, email));

const FIRST_SEND_ANSWERS: readonly (readonly [string, Option.Option<EmailDeliveryError>])[] = [
  ['accepted', Option.none()],
  ['timeout', Option.some(new EmailDeliveryAcceptanceIndeterminate({ reason: 'timeout' }))],
  ['server-error', Option.some(new EmailDeliveryUnavailable({ reason: 'provider_unavailable', status: 500 }))],
  ['refusal', Option.some(new EmailDeliveryRejected({ reason: 'provider_rejected', status: 422 }))],
  ['rate-limit', Option.some(new EmailDeliveryRejected({ reason: 'rate_limited', status: 429 }))],
  ['not-configured', Option.some(new EmailDeliveryUnavailable({ reason: 'configuration' }))],
];

describe('OD-4 DIRECT: the continuation only observes, whatever the first send answered', () => {
  for (const [name, answer] of FIRST_SEND_ANSWERS) {
    it.live(`[${name}] any number of passes adds no hand-over, and the verified account reconciles with none`, () =>
      Effect.gen(function* observed() {
        const direct = yield* directDeployment(`od4-direct-${name}`, answer);
        const enrollment = enrollmentOf(direct.realm.email);
        const operation = { ownerInvocationId: enrollment.ownerInvocationId };
        yield* Effect.result(direct.gateway.create(enrollment));
        expect(yield* direct.sent).toBe(1);

        // the transport recovers; the continuation never uses it
        direct.failure.current = Option.none();
        for (let pass = 0; pass < PASSES; pass += 1) {
          expect(yield* reasonOf(direct.continuation(operation))).toContain(NOT_VERIFIED);
        }
        expect(yield* direct.sent).toBe(1);

        const [account] = yield* direct.realm.accountOf(direct.realm.email);
        yield* verify(direct.realm, enrollment.email);
        expect(yield* direct.continuation(operation)).toEqual(Option.some({ providerSubjectId: account?.id }));
        expect(yield* direct.sent).toBe(1);
      }).pipe(Effect.scoped),
    );
  }

  it.live('an account committed before any send stays unresolved and is never sent by the continuation', () =>
    Effect.gen(function* neverStarted() {
      const direct = yield* directDeployment('od4-direct-never-started', Option.none());
      const enrollment = enrollmentOf(direct.realm.email);
      yield* commitWithoutSending(direct.realm, enrollment);
      const operation = { ownerInvocationId: enrollment.ownerInvocationId };
      yield* Effect.all([reasonOf(direct.continuation(operation)), reasonOf(direct.continuation(operation))], {
        concurrency: 2,
      });
      expect(yield* direct.sent).toBe(0);
    }).pipe(Effect.scoped),
  );
});

/** One pass's own answer, so two passes can run side by side whatever each one answers. */
const settledOrUnresolved = <Value>(pass: Effect.Effect<Value, unknown>) =>
  pass.pipe(Effect.match({ onFailure: () => 'unresolved' as const, onSuccess: () => 'settled' as const }));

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
      ),
    ),
  );
  const gateway = yield* makeGatewayOverReplay(realm, replay);
  const continuation = yield* makeEnrollmentContinuation(realm);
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

describe('OD-4 COMMUNICATIONS: the continuation only observes, and the count matches DIRECT', () => {
  for (const outcome of [
    'NOT_SUBMITTED',
    'IN_PROGRESS',
    'ACCEPTED',
    'UNCERTAIN',
    'NON_ACCEPTANCE_PROVEN',
    'STOPPED',
  ] as const) {
    it.live(`[${outcome}] any number of passes commits no issuance and no request, and verified reconciles`, () =>
      Effect.gen(function* held() {
        const communications = yield* communicationsWithOutcome(`od4-comms-${outcome.toLowerCase()}`);
        const enrollment = enrollmentOf(communications.realm.email);
        const operation = { ownerInvocationId: enrollment.ownerInvocationId };
        const { providerSubjectId } = yield* communications.gateway.create(enrollment);
        const first = yield* communications.committed;
        expect(first.requests).toBe(1);

        communications.outcome.current = outcome;
        for (let pass = 0; pass < PASSES; pass += 1) {
          expect(yield* reasonOf(communications.continuation(operation))).toContain(NOT_VERIFIED);
        }
        expect(yield* communications.committed).toEqual(first);

        yield* verify(communications.realm, enrollment.email);
        expect(yield* communications.continuation(operation)).toEqual(Option.some({ providerSubjectId }));
        expect(yield* communications.committed).toEqual(first);
      }).pipe(Effect.scoped),
    );
  }

  it.live('with nothing ever committed, the continuation commits nothing either', () =>
    Effect.gen(function* nothingCommitted() {
      const communications = yield* communicationsWithOutcome('od4-comms-none-held');
      const enrollment = enrollmentOf(communications.realm.email);
      const operation = { ownerInvocationId: enrollment.ownerInvocationId };
      yield* commitWithoutSending(communications.realm, enrollment);
      const answers = yield* Effect.all(
        [
          settledOrUnresolved(communications.continuation(operation)),
          settledOrUnresolved(communications.continuation(operation)),
        ],
        { concurrency: 2 },
      );
      expect(answers).toEqual(['unresolved', 'unresolved']);
      expect(yield* communications.committed).toEqual({ issuances: [], requests: 0 });
    }).pipe(Effect.scoped),
  );

  it.live('the same count on both routes: one provider request after the first send, however many passes run', () =>
    Effect.gen(function* sameCount() {
      const direct = yield* directDeployment(
        'od4-same-count-direct',
        Option.some(new EmailDeliveryAcceptanceIndeterminate({ reason: 'timeout' })),
      );
      const communications = yield* communicationsWithOutcome('od4-same-count-comms');
      communications.outcome.current = 'UNCERTAIN';
      const directEnrollment = enrollmentOf(direct.realm.email);
      const communicationsEnrollment = enrollmentOf(communications.realm.email);
      yield* Effect.result(direct.gateway.create(directEnrollment));
      yield* communications.gateway.create(communicationsEnrollment);
      for (let pass = 0; pass < PASSES; pass += 1) {
        yield* Effect.result(direct.continuation({ ownerInvocationId: directEnrollment.ownerInvocationId }));
        yield* Effect.result(
          communications.continuation({ ownerInvocationId: communicationsEnrollment.ownerInvocationId }),
        );
      }
      const counts = [yield* direct.sent, (yield* communications.committed).requests];
      expect(counts).toEqual([1, 1]);
    }).pipe(Effect.scoped),
  );
});

describe('#1681 enrollment replay: DIRECT re-sends the link once per replay, the D22 route sends nothing new', () => {
  it.live('DIRECT: each replay of an unverified account hands the transport exactly one more message', () =>
    Effect.gen(function* directReplay() {
      const direct = yield* directDeployment('replay-direct', Option.none());
      const enrollment = enrollmentOf(direct.realm.email);
      const { providerSubjectId } = yield* direct.gateway.create(enrollment);
      expect(yield* direct.sent).toBe(1);

      expect(yield* direct.gateway.create(enrollment)).toEqual({ providerSubjectId });
      expect(yield* direct.sent).toBe(2);

      // a verified account needs no message
      yield* verify(direct.realm, enrollment.email);
      expect(yield* direct.gateway.create(enrollment)).toEqual({ providerSubjectId });
      expect(yield* direct.sent).toBe(2);
    }).pipe(Effect.scoped),
  );

  for (const outcome of ['NOT_SUBMITTED', 'IN_PROGRESS', 'ACCEPTED', 'UNCERTAIN', 'NON_ACCEPTANCE_PROVEN'] as const) {
    it.live(`COMMUNICATIONS [${outcome}]: a replay with the issuance held commits no issuance and no request`, () =>
      Effect.gen(function* communicationsReplay() {
        const communications = yield* communicationsWithOutcome(`replay-comms-${outcome.toLowerCase()}`);
        const enrollment = enrollmentOf(communications.realm.email);
        const { providerSubjectId } = yield* communications.gateway.create(enrollment);
        const first = yield* communications.committed;
        expect(first.requests).toBe(1);

        communications.outcome.current = outcome;
        expect(yield* communications.gateway.create(enrollment)).toEqual({ providerSubjectId });
        expect(yield* communications.committed).toEqual(first);
      }).pipe(Effect.scoped),
    );
  }

  it.live('COMMUNICATIONS: with nothing ever committed, a replay issues the one issuance of the operation, once', () =>
    Effect.gen(function* nothingCommitted() {
      const communications = yield* communicationsWithOutcome('replay-comms-none-held');
      const enrollment = enrollmentOf(communications.realm.email);
      yield* commitWithoutSending(communications.realm, enrollment);

      yield* communications.gateway.create(enrollment);
      const issued = yield* enrollmentVerificationIssuanceRef(enrollment.ownerInvocationId).pipe(
        Effect.provide(commercePortalAuthPlatformCryptoLive),
      );
      expect(yield* communications.committed).toEqual({ issuances: [issued], requests: 1 });
      yield* communications.gateway.create(enrollment);
      expect(yield* communications.committed).toEqual({ issuances: [issued], requests: 1 });
    }).pipe(Effect.scoped),
  );

  it.live(
    'COMMUNICATIONS: a repeated start of a verified account settles, with the outcome Read answering nothing useful',
    () =>
      Effect.gen(function* verifiedReplay() {
        const communications = yield* communicationsWithOutcome('replay-comms-verified');
        const enrollment = enrollmentOf(communications.realm.email);
        const { providerSubjectId } = yield* communications.gateway.create(enrollment);
        communications.outcome.current = 'STOPPED';
        yield* verify(communications.realm, enrollment.email);
        expect(yield* communications.gateway.create(enrollment)).toEqual({ providerSubjectId });
        expect((yield* communications.committed).requests).toBe(1);
      }).pipe(Effect.scoped),
  );
});
