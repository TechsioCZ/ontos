import { DateTime, Effect, Option, Redacted, Ref, Schema, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { PortalAuthIssuanceRefSchema } from '../../shared/portal-auth-communications.ts';
import type { PortalAuthEmailFlow } from '../../shared/portal-auth-communications.ts';
import { PortalAuthIssuanceStateUnavailable } from '../../src/portal-auth/communications/issuance-state-unavailable.ts';
import { OwnerSlotStop } from '../../src/portal-auth/communications/owner-slot-stop.ts';
import type { HeldIssuance } from '../../src/portal-auth/communications/issuance.ts';
import { issuanceSourceVerdictOf, maskedAddressOf } from '../../src/portal-auth/communications/owner-facts.ts';
import {
  CommercePortalAuthProtectedHandoff,
  protectedHandoffLayer,
} from '../../src/portal-auth/communications/protected-handoff.ts';
import type {
  IssuanceLedgerProbe,
  ProtectedHandoffService,
} from '../../src/portal-auth/communications/protected-handoff.ts';
import type { PortalAuthCommunicationStoreService } from '../../src/portal-auth/communications/communication-store.ts';
import { portalAuthCommunicationRequest } from '../../src/portal-auth/communications/request.ts';
import {
  communicationStoreLayers,
  makeCommunicationStoreDouble,
} from '../support/portal-auth-communication-store.double.ts';

/**
 * #1406 ADR-0022 and AC-06 (D2), #1632, #1633: the protected handoff holds an issuance in Auth's own store, sealed, so every
 * Auth process answers alike; it answers only Auth's own Current lifecycle, releases only to the issuance's own account and
 * only the slot its flow owns, and never reproduces, reissues or extends anything. The store here is the labelled in-memory double; PostgreSQL is proven by the integration suite. Every
 * value below is FICTIONAL.
 */

const ref = Schema.decodeSync(PortalAuthIssuanceRefSchema);
const SECRET = 'https://portal.example.test/api/portal-auth/verify-email?token=fictional-token';
const ADDRESS = 'holder@example.test';
const ISSUED_AT = DateTime.makeUnsafe('2026-11-19T10:00:00.000Z');

const held = (
  flow: PortalAuthEmailFlow,
  name: string,
  overrides: { readonly lifetimeMinutes?: number; readonly subject?: string } = {},
): HeldIssuance => ({
  endpoint: Redacted.make(ADDRESS),
  issuance: {
    expiresAt: DateTime.add(ISSUED_AT, { minutes: overrides.lifetimeMinutes ?? 15 }),
    flow,
    issuanceRef: ref(name),
    issuedAt: ISSUED_AT,
    providerSubjectId: overrides.subject ?? 'subject-1',
  },
  ledgerToken: Redacted.make('fictional-ledger-token'),
  secret: Redacted.make(SECRET),
});

type ProbedState = Effect.Success<ReturnType<IssuanceLedgerProbe>>;
const probed = (state: ProbedState) => state;
const current: IssuanceLedgerProbe = () => Effect.succeed('CURRENT');
const handoffOver = (store: PortalAuthCommunicationStoreService, probe: IssuanceLedgerProbe = current) =>
  Effect.gen(function* handoff() {
    return yield* CommercePortalAuthProtectedHandoff;
  }).pipe(Effect.provide(protectedHandoffLayer(probe).pipe(Layer.provide(communicationStoreLayers(store)))));
const withHandoff = (probe: IssuanceLedgerProbe = current) =>
  Effect.suspend(() => handoffOver(makeCommunicationStoreDouble().service, probe));
/** A release asked by the account the issuance was made for. */
const releasing = (
  handoff: ProtectedHandoffService,
  flow: PortalAuthEmailFlow,
  issuanceRef: ReturnType<typeof ref>,
  slot: string,
  recipientSubjectId = 'subject-1',
) => handoff.release({ flow, issuanceRef, recipientSubjectId, slot });
const TENANT = '7e000000-0000-4000-8000-000000000001';
/** Holds an issuance the way the delivery does: together with its Communication Request. */
const holding = (handoff: ProtectedHandoffService, value: HeldIssuance, supersede: boolean) =>
  portalAuthCommunicationRequest(value.issuance, { tenantId: TENANT }).pipe(
    Effect.flatMap((request) => handoff.hold(value, { request, supersede, tenantId: TENANT })),
  );

describe('The protected Auth handoff (#1406, ADR-0022)', () => {
  it.effect(
    "answers CURRENT only for a held, unexpired issuance that Auth's ledger still offers, and reveals only its own slot",
    () =>
      Effect.gen(function* currentIssuance() {
        const handoff = yield* withHandoff();
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        yield* holding(handoff, held('verify-email', 'pa-1'), true);
        expect(yield* handoff.currentness(ref('pa-1'))).toBe('CURRENT');
        const released = yield* releasing(handoff, 'verify-email', ref('pa-1'), 'verification_link');
        expect(Redacted.value(released.secret)).toBe(SECRET);
        expect(Redacted.value(released.endpoint)).toBe(ADDRESS);
        // both print as redacted wherever they are logged or serialized
        expect(JSON.stringify(released)).not.toContain(SECRET);
        expect(JSON.stringify(released)).not.toContain(ADDRESS);
        expect(JSON.stringify(held('verify-email', 'pa-1'))).not.toContain(SECRET);
        expect(JSON.stringify(held('verify-email', 'pa-1'))).not.toContain(ADDRESS);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "refuses another flow's slot, a slot no flow declared and the issuance of another flow, releasing nothing",
    () =>
      Effect.gen(function* wrongSlot() {
        const handoff = yield* withHandoff();
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        yield* holding(handoff, held('otp', 'pa-otp'), true);
        for (const slot of ['verification_link', 'reset_link', 'anything_else']) {
          const stop = yield* Effect.flip(releasing(handoff, 'otp', ref('pa-otp'), slot));
          expect(Schema.is(OwnerSlotStop)(stop)).toBe(true);
          expect(stop).toMatchObject({ reason: 'SLOT_NOT_DECLARED' });
        }
        // the flow and slot agree with each other, but the issuance is another flow's
        const otherFlow = yield* Effect.flip(releasing(handoff, 'reset-password', ref('pa-otp'), 'reset_link'));
        expect(otherFlow).toMatchObject({ reason: 'SLOT_NOT_DECLARED' });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('releases nothing to another account, and tells it nothing about the state of that issuance (#1632)', () =>
    Effect.gen(function* foreignAccount() {
      const handoff = yield* withHandoff();
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      yield* holding(handoff, held('verify-email', 'pa-f'), true);
      const foreign = Effect.flip(releasing(handoff, 'verify-email', ref('pa-f'), 'verification_link', 'subject-2'));
      expect(yield* foreign).toMatchObject({ reason: 'FOREIGN_RECIPIENT' });
      // a spent issuance answers another account exactly as a Current one does
      yield* handoff.settle({ issuanceRef: ref('pa-f'), state: 'CONSUMED' });
      expect(yield* foreign).toMatchObject({ reason: 'FOREIGN_RECIPIENT' });
      expect(yield* Effect.flip(releasing(handoff, 'verify-email', ref('pa-f'), 'verification_link'))).toMatchObject({
        reason: 'CONSUMED',
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('a release changes nothing of the issuance: no new value, no extended lifetime (#1633)', () =>
    Effect.gen(function* unchanged() {
      const store = makeCommunicationStoreDouble();
      const handoff = yield* handoffOver(store.service);
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      yield* holding(handoff, held('otp', 'pa-u'), true);
      const before = (yield* Ref.get(store.issuances)).get('pa-u');
      yield* TestClock.adjust('14 minutes');
      const first = yield* releasing(handoff, 'otp', ref('pa-u'), 'otp_code');
      const second = yield* releasing(handoff, 'otp', ref('pa-u'), 'otp_code');
      expect(Redacted.value(second.secret)).toBe(Redacted.value(first.secret));
      expect((yield* Ref.get(store.issuances)).get('pa-u')).toStrictEqual(before);
      yield* TestClock.adjust('1 minute');
      expect(yield* Effect.flip(releasing(handoff, 'otp', ref('pa-u'), 'otp_code'))).toMatchObject({
        reason: 'EXPIRED',
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    'stops, truthfully, on expiry and on a spent or revoked issuance, in every Auth process, and never reproduces the secret',
    () =>
      Effect.gen(function* stops() {
        const store = makeCommunicationStoreDouble();
        const handoff = yield* handoffOver(store.service);
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        yield* holding(handoff, held('reset-password', 'pa-r1'), false);
        yield* holding(handoff, held('reset-password', 'pa-r2'), false);
        // every unexpired reset link stays valid: a new one does not revoke the older one
        expect(yield* handoff.currentness(ref('pa-r1'))).toBe('CURRENT');
        yield* handoff.settle({ issuanceRef: ref('pa-r1'), state: 'CONSUMED' });
        yield* handoff.settle({ issuanceRef: ref('pa-r2'), state: 'REVOKED' });
        expect(yield* handoff.currentness(ref('pa-r1'))).toBe('CONSUMED');
        expect(yield* handoff.currentness(ref('pa-r2'))).toBe('REVOKED');
        // a settled issuance never becomes usable again
        yield* handoff.settle({ issuanceRef: ref('pa-r1'), state: 'REVOKED' });
        expect(yield* handoff.currentness(ref('pa-r1'))).toBe('CONSUMED');
        for (const issuanceRef of [ref('pa-r1'), ref('pa-r2')]) {
          const stop = yield* Effect.flip(releasing(handoff, 'reset-password', issuanceRef, 'reset_link'));
          expect(Schema.is(OwnerSlotStop)(stop)).toBe(true);
        }

        yield* holding(handoff, held('reset-password', 'pa-r3'), false);
        // D2: another Auth process (or this one restarted) over the same store answers exactly alike
        const restarted = yield* handoffOver(store.service);
        expect(yield* restarted.currentness(ref('pa-r3'))).toBe('CURRENT');
        const reopened = yield* releasing(restarted, 'reset-password', ref('pa-r3'), 'reset_link');
        expect(Redacted.value(reopened.secret)).toBe(SECRET);
        // the store never holds the secret or the address in the clear
        const stored = Option.getOrThrow((yield* Ref.get(store.issuances)).get('pa-r3')?.sealedValue ?? Option.none());
        expect(stored).not.toContain(SECRET);
        expect(stored).not.toContain(ADDRESS);
        yield* TestClock.adjust('16 minutes');
        expect(yield* handoff.currentness(ref('pa-r3'))).toBe('EXPIRED');
        expect(yield* restarted.currentness(ref('pa-r3'))).toBe('EXPIRED');

        // a cleared protected value (decided not to be sent) or an unknown issuance is a truthful stop, never reproduced
        yield* holding(handoff, held('reset-password', 'pa-r4', { lifetimeMinutes: 60 }), false);
        yield* restarted.forget(ref('pa-r4'));
        for (const issuanceRef of [ref('pa-r4'), ref('pa-unknown')]) {
          expect(yield* handoff.currentness(issuanceRef)).toBe('NOT_RESUMABLE');
          expect(yield* Effect.flip(releasing(handoff, 'reset-password', issuanceRef, 'reset_link'))).toMatchObject({
            reason: 'NOT_RESUMABLE',
          });
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    'a new verification link or code supersedes the earlier one of the same subject and flow, and no other',
    () =>
      Effect.gen(function* supersede() {
        const handoff = yield* withHandoff();
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        yield* holding(handoff, held('otp', 'pa-a'), true);
        yield* holding(handoff, held('otp', 'pa-b', { subject: 'subject-2' }), true);
        yield* holding(handoff, held('otp', 'pa-c'), true);
        expect(yield* handoff.currentness(ref('pa-a'))).toBe('SUPERSEDED');
        expect(yield* handoff.currentness(ref('pa-b'))).toBe('CURRENT');
        expect(yield* handoff.currentness(ref('pa-c'))).toBe('CURRENT');
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "reads Auth's own ledger: each real end the ledger proves is its own state, an unreadable ledger is uncertainty",
    () =>
      Effect.gen(function* ledger() {
        const offered = { unreadable: false, value: probed('CURRENT') };
        const handoff = yield* withHandoff((entry) =>
          offered.unreadable
            ? Effect.fail(new PortalAuthIssuanceStateUnavailable({ flow: entry.issuance.flow }))
            : Effect.succeed(offered.value),
        );
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        yield* holding(handoff, held('verify-email', 'pa-l'), true);
        expect(yield* handoff.currentness(ref('pa-l'))).toBe('CURRENT');
        for (const state of ['CONSUMED', 'EXPIRED', 'NOT_RESUMABLE', 'SUPERSEDED'] as const) {
          offered.value = state;
          expect(yield* handoff.currentness(ref('pa-l'))).toBe(state);
        }
        offered.unreadable = true;
        expect(
          Schema.is(PortalAuthIssuanceStateUnavailable)(yield* Effect.flip(handoff.currentness(ref('pa-l')))),
        ).toBe(true);
        // only Auth's own settlement is a revocation; the ledger never reports one
        expect(issuanceSourceVerdictOf('REVOKED')).toStrictEqual({ kind: 'STOPPED', reason: 'SOURCE_REVOKED' });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('owner reservations are single use and keyed by flow and subject', () =>
    Effect.gen(function* reservations() {
      const handoff = yield* withHandoff();
      yield* handoff.reserve({
        flow: 'verify-email',
        providerSubjectId: 'subject-1',
        reservation: { enrollmentOwnerInvocationId: 'enrollment-1', issuanceRef: ref('pae-1') },
      });
      expect(Option.isNone(yield* handoff.takeReservation('otp', 'subject-1'))).toBe(true);
      expect(Option.isNone(yield* handoff.takeReservation('verify-email', 'subject-2'))).toBe(true);
      expect(Option.getOrThrow(yield* handoff.takeReservation('verify-email', 'subject-1')).issuanceRef).toBe('pae-1');
      expect(Option.isNone(yield* handoff.takeReservation('verify-email', 'subject-1'))).toBe(true);
    }),
  );
});

describe("Auth's owner facts (#1406)", () => {
  it.effect('one assessment reads the facts, state and ORIGINAL address together, the address only while Current', () =>
    Effect.gen(function* originalAddress() {
      const handoff = yield* withHandoff();
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      yield* holding(handoff, held('reset-password', 'pa-e1'), false);
      const own = yield* handoff.assess(ref('pa-e1'));
      expect(own.state).toBe('CURRENT');
      expect(Redacted.value(Option.getOrThrow(own.endpoint))).toBe(ADDRESS);
      expect(Option.getOrThrow(own.issuance).providerSubjectId).toBe('subject-1');
      const unknown = yield* handoff.assess(ref('unknown'));
      expect(Option.isNone(unknown.issuance)).toBe(true);
      expect(Option.isNone(unknown.endpoint)).toBe(true);
      yield* handoff.settle({ issuanceRef: ref('pa-e1'), state: 'REVOKED' });
      const revoked = yield* handoff.assess(ref('pa-e1'));
      expect(revoked.state).toBe('REVOKED');
      expect(Option.isNone(revoked.endpoint)).toBe(true);
      expect(Option.isSome(revoked.issuance)).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it('the stored mask hides the address: it is never the whole address and keeps only the domain', () => {
    const mask = maskedAddressOf(Redacted.make(ADDRESS));
    expect(mask).toBe('h***@example.test');
    expect(mask).not.toBe(ADDRESS);
  });
});
