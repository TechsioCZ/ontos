import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { Effect, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CommercePortalAuthAccountCreationUnavailable } from '../../api/portal-auth/provider/account-creation-unavailable.ts';
import {
  EnrollmentActionInvocationIdSchema,
  EnrollmentAttemptIdSchema,
  EnrollmentTenantIdSchema,
} from '../../shared/enrollment-contracts.ts';
import { user } from '../../src/portal-auth/persistence/portal-auth-tables.ts';
import { makeRoutedRealm, PASSWORD, signUp } from '../support/portal-auth-communications-world.ts';

/**
 * #1681: an enrollment operation stays on the e-mail route it started on, over the real Better Auth realm and the real
 * `commerce_auth` schema in native PostgreSQL, on the compositions `api/index.ts` selects for each declaration. A "switch" is
 * a second deployment of the same Tenant built with another declaration. Counted: what the direct sender handed its
 * transport (a LABELLED double) and what Auth committed (the pin, issuances, outbox requests). No Communications, worker or
 * provider runs here, so a Communications effect is the committed request only. Every address is FICTIONAL.
 */

const enrollmentOf = (email: string) => ({
  email,
  enrollmentAttemptId: Schema.decodeSync(EnrollmentAttemptIdSchema)(randomUUID()),
  name: 'Route pinning fixture',
  ownerInvocationId: Schema.decodeSync(EnrollmentActionInvocationIdSchema)(randomUUID()),
  password: Redacted.make(PASSWORD),
  tenantId: Schema.decodeSync(EnrollmentTenantIdSchema)(randomUUID()),
});

const refusalOf = <Value>(create: Effect.Effect<Value, unknown>) =>
  Effect.flip(create).pipe(
    Effect.map((failure) =>
      Schema.is(CommercePortalAuthAccountCreationUnavailable)(failure) ? failure.reason : 'another failure',
    ),
  );

const NOT_ESTABLISHED = 'could not establish the previous verification message';
const OTHER_ROUTE = 'started on another e-mail route';
const NO_ROUTE = 'cannot send while the e-mail route is not determined';
const OUTCOME_UNKNOWN = 'does not know what happened to the earlier verification email';

const deployment = (tenantId: string) => (declaration: Parameters<typeof makeRoutedRealm>[0]['declaration']) =>
  makeRoutedRealm({ caseName: `pin-${declaration.toLowerCase().replaceAll('_', '-')}`, declaration, tenantId });

describe('a COMMUNICATIONS operation stays one across every switch (#1681 AC-D1 AC-D2)', () => {
  it.live(
    'DIRECT, a forgotten route and the return to COMMUNICATIONS send nothing, issue nothing and keep the request',
    () =>
      Effect.gen(function* communicationsFirst() {
        const deploy = deployment(randomUUID());
        const communications = yield* deploy('COMMUNICATIONS');
        const enrollment = enrollmentOf(communications.realm.email);
        const { providerSubjectId } = yield* communications.gateway.create(enrollment);
        const committed = yield* communications.committedFor(providerSubjectId);
        expect(committed.pin).toBe('COMMUNICATIONS');
        expect(committed.issuances).toHaveLength(1);
        expect(committed.requests.map(({ state }) => state)).toEqual(['PENDING']);
        expect(yield* communications.sent).toBe(0);

        // the deployment turns DIRECT: the same invocation is replayed
        const direct = yield* deploy('DIRECT');
        expect(yield* refusalOf(direct.gateway.create(enrollment))).toContain(NOT_ESTABLISHED);
        // an upgrade that lost its declaration, with and without the relay credential, is blocked, never direct
        for (const declaration of ['DIRECT_UNLESS_REQUESTED', 'ROUTE_NOT_DECLARED', 'ROUTE_INVALID'] as const) {
          const blocked = yield* deploy(declaration);
          expect(yield* refusalOf(blocked.gateway.create(enrollment))).toContain(NO_ROUTE);
          expect(yield* blocked.sent).toBe(0);
        }
        // and back, after a restart: still the original operation, still nothing new
        const restored = yield* deploy('COMMUNICATIONS');
        expect(yield* refusalOf(restored.gateway.create(enrollment))).toContain(NOT_ESTABLISHED);

        expect([yield* direct.sent, yield* restored.sent]).toEqual([0, 0]);
        // nothing was issued, settled or turned into a non-acceptance by any switch
        expect(yield* restored.committedFor(providerSubjectId)).toEqual(committed);
      }).pipe(Effect.scoped),
  );

  it.live('a DIRECT operation never becomes a Communication Request, and stays direct when the route returns', () =>
    Effect.gen(function* directFirst() {
      const deploy = deployment(randomUUID());
      const direct = yield* deploy('DIRECT');
      const enrollment = enrollmentOf(direct.realm.email);
      const { providerSubjectId } = yield* direct.gateway.create(enrollment);
      expect((yield* direct.committedFor(providerSubjectId)).pin).toBe('DIRECT');
      expect(yield* direct.sent).toBe(1);

      const communications = yield* deploy('COMMUNICATIONS');
      expect(yield* refusalOf(communications.gateway.create(enrollment))).toContain(OTHER_ROUTE);
      const untouched = yield* communications.committedFor(providerSubjectId);
      expect([untouched.issuances, untouched.requests, yield* communications.sent]).toEqual([[], [], 0]);

      // back on DIRECT the earlier message may have left, so the replay sends no second one (#1616)
      const restored = yield* deploy('DIRECT');
      expect(yield* refusalOf(restored.gateway.create(enrollment))).toContain(OUTCOME_UNKNOWN);
      expect(yield* restored.sent).toBe(0);
      expect((yield* restored.committedFor(providerSubjectId)).requests).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live('an account from before the pin is replayed directly only on DIRECT, and never moves to Communications', () =>
    Effect.gen(function* beforeThePin() {
      const deploy = deployment(randomUUID());
      const direct = yield* deploy('DIRECT');
      const enrollment = enrollmentOf(direct.realm.email);
      const { providerSubjectId } = yield* direct.gateway.create(enrollment);
      yield* direct.realm.database.executor
        .update(user)
        .set({ emailRoute: null, verificationPossibleSubmissions: null })
        .where(eq(user.id, providerSubjectId));

      const communications = yield* deploy('COMMUNICATIONS');
      expect(yield* refusalOf(communications.gateway.create(enrollment))).toContain(OTHER_ROUTE);
      expect((yield* communications.committedFor(providerSubjectId)).requests).toEqual([]);

      // nothing records what became of its message, so it is not sent again either (#1616)
      expect(yield* refusalOf(direct.gateway.create(enrollment))).toContain(OUTCOME_UNKNOWN);
      expect(yield* direct.sent).toBe(1);
    }).pipe(Effect.scoped),
  );
});

describe('the enrollment continuation sends only on the route its operation started on (#1681)', () => {
  it.live('a Communications operation is not sent directly after a switch, nor resent by an undeclared upgrade', () =>
    Effect.gen(function* communicationsContinuation() {
      const deploy = deployment(randomUUID());
      const communications = yield* deploy('COMMUNICATIONS');
      const enrollment = enrollmentOf(communications.realm.email);
      const { providerSubjectId } = yield* communications.gateway.create(enrollment);
      const committed = yield* communications.committedFor(providerSubjectId);
      const operation = { ownerInvocationId: enrollment.ownerInvocationId };

      for (const [declaration, refusal] of [
        ['DIRECT', 'earlier verification message is unresolved'],
        ['ROUTE_NOT_DECLARED', 'does not send on another e-mail route'],
      ] as const) {
        const switched = yield* deploy(declaration);
        expect(yield* refusalOf(switched.continuation(operation))).toContain(refusal);
        expect(yield* switched.sent).toBe(0);
        expect(yield* switched.committedFor(providerSubjectId)).toEqual(committed);
      }
    }).pipe(Effect.scoped),
  );

  it.live('a direct operation is not moved to Communications, and on DIRECT is not sent twice', () =>
    Effect.gen(function* directContinuation() {
      const deploy = deployment(randomUUID());
      const direct = yield* deploy('DIRECT');
      const enrollment = enrollmentOf(direct.realm.email);
      const { providerSubjectId } = yield* direct.gateway.create(enrollment);
      const operation = { ownerInvocationId: enrollment.ownerInvocationId };

      const communications = yield* deploy('COMMUNICATIONS');
      yield* Effect.flip(communications.continuation(operation));
      const untouched = yield* communications.committedFor(providerSubjectId);
      expect([untouched.issuances, untouched.requests, yield* communications.sent]).toEqual([[], [], 0]);

      // on its own route the earlier message may have left, so the continuation sends no second one (#1616)
      expect(yield* refusalOf(direct.continuation(operation))).toContain('earlier verification message is unresolved');
      expect(yield* direct.sent).toBe(1);
    }).pipe(Effect.scoped),
  );
});

describe('an incomplete adoption stops, and activation sends nothing historical (#1681 AC-D3 AC-D4)', () => {
  it.live('turning COMMUNICATIONS on creates no request or e-mail for the accounts that already exist', () =>
    Effect.gen(function* noBackfill() {
      const deploy = deployment(randomUUID());
      const direct = yield* deploy('DIRECT');
      const enrolled = yield* direct.gateway.create(enrollmentOf(direct.realm.email));
      const ordinary = yield* signUp(direct.realm, `ordinary-${randomUUID()}@example.test`);
      const before = yield* direct.sent;

      const communications = yield* deploy('COMMUNICATIONS');
      for (const subject of [enrolled.providerSubjectId, ordinary]) {
        const committed = yield* communications.committedFor(subject);
        expect([committed.issuances, committed.requests]).toEqual([[], []]);
      }
      expect([yield* communications.sent, yield* direct.sent]).toEqual([0, before]);
    }).pipe(Effect.scoped),
  );

  it.live(
    'a deployment that declares no route stays direct only while Auth holds no request, and refuses a new account after',
    () =>
      Effect.gen(function* undeclared() {
        const deploy = deployment(randomUUID());
        const unaware = yield* deploy('DIRECT_UNLESS_REQUESTED');
        const first = yield* unaware.gateway.create(enrollmentOf(unaware.realm.email));
        expect((yield* unaware.committedFor(first.providerSubjectId)).pin).toBe('DIRECT');
        expect(yield* unaware.sent).toBe(1);

        // another process of the same Tenant commits a request: this one is blocked from then on
        const communications = yield* deploy('COMMUNICATIONS');
        yield* communications.gateway.create(enrollmentOf(communications.realm.email));
        const refused = enrollmentOf(`refused-${randomUUID()}@example.test`);
        yield* Effect.flip(unaware.gateway.create(refused));
        // no account is created without a route it could keep, and nothing is sent
        expect(yield* unaware.realm.accountOf(refused.email)).toEqual([]);
        expect(yield* unaware.sent).toBe(1);
        // the other e-mails of the realm are blocked as well: no provider is asked for a password reset
        yield* Effect.exit(
          Effect.tryPromise(() =>
            unaware.realm.auth.api.requestPasswordReset({
              body: { email: unaware.realm.email, redirectTo: '/fictional-reset' },
            }),
          ),
        );
        expect(yield* unaware.sent).toBe(1);
      }).pipe(Effect.scoped),
  );
});
