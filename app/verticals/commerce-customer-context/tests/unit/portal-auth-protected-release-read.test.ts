import { ReadHandlerUnavailable } from '@app/core-runtime';
import {
  PortalAuthProtectedReleaseRequestSchema,
  PortalAuthProtectedReleaseResponseSchema,
} from '@app/portal-auth-contracts/portal-auth-protected-release';
import { DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { PortalAuthIssuanceRefSchema, portalAuthOwnerRenderedSlotOf } from '../../shared/portal-auth-communications.ts';
import type { PortalAuthEmailFlow } from '../../shared/portal-auth-communications.ts';
import { portalAuthProtectedReleaseAnswer } from '../../src/api/portal-auth-protected-release.read.ts';
import { PortalAuthIssuanceStateUnavailable } from '../../src/portal-auth/communications/issuance-state-unavailable.ts';
import type { HeldIssuance } from '../../src/portal-auth/communications/issuance.ts';
import {
  CommercePortalAuthProtectedHandoff,
  protectedHandoffLayer,
} from '../../src/portal-auth/communications/protected-handoff.ts';
import type {
  IssuanceLedgerProbe,
  ProtectedHandoffService,
} from '../../src/portal-auth/communications/protected-handoff.ts';
import { portalAuthCommunicationRequest } from '../../src/portal-auth/communications/request.ts';
import {
  communicationStoreLayers,
  makeCommunicationStoreDouble,
} from '../support/portal-auth-communication-store.double.ts';

/**
 * #1632, #1633: the protected release of one attempt through the published contract. Auth checks its own lifecycle and binding
 * again and releases the ORIGINAL address with the one value of the flow's own slot, or refuses with a closed reason; an Auth
 * that cannot answer is the typed unavailable, never a refusal. The store is the labelled in-memory double; PostgreSQL is the
 * integration suite's, and who may call the Read is `communications-owner-reads-admission.test.ts`. Every value is FICTIONAL.
 */

const ref = Schema.decodeSync(PortalAuthIssuanceRefSchema);
const ADDRESS = 'holder@example.test';
const ISSUED_AT = DateTime.makeUnsafe('2026-11-19T10:00:00.000Z');
const TENANT = '7e000000-0000-4000-8000-000000000001';
const BINDING = { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' };

const FLOWS = [
  ['verify-email', 'verification_link', 'https://portal.example.test/verify?token=fictional-v'],
  ['reset-password', 'reset_link', 'https://portal.example.test/reset/fictional-r'],
  ['otp', 'otp_code', '482913'],
] as const;

const secretOf = (flow: PortalAuthEmailFlow) => FLOWS.find(([candidate]) => candidate === flow)?.[2] ?? '';

const held = (flow: PortalAuthEmailFlow, name: string, subject = 'subject-1'): HeldIssuance => ({
  endpoint: Redacted.make(ADDRESS),
  issuance: {
    expiresAt: DateTime.add(ISSUED_AT, { minutes: 15 }),
    flow,
    issuanceRef: ref(name),
    issuedAt: ISSUED_AT,
    providerSubjectId: subject,
  },
  ledgerToken: Redacted.make('fictional-ledger-token'),
  secret: Redacted.make(secretOf(flow)),
});

type ProbedState = Effect.Success<ReturnType<IssuanceLedgerProbe>>;
const probing = (state: ProbedState) => state;
const offered = { unreadable: false, value: probing('CURRENT') };
const probe: IssuanceLedgerProbe = (entry) =>
  offered.unreadable
    ? Effect.fail(new PortalAuthIssuanceStateUnavailable({ flow: entry.issuance.flow }))
    : Effect.succeed(offered.value);

const withHandoff = Effect.suspend(() => {
  offered.unreadable = false;
  offered.value = probing('CURRENT');
  return Effect.gen(function* handoff() {
    return yield* CommercePortalAuthProtectedHandoff;
  }).pipe(
    Effect.provide(
      protectedHandoffLayer(probe).pipe(
        Layer.provide(communicationStoreLayers(makeCommunicationStoreDouble().service)),
      ),
    ),
  );
});

const holding = (handoff: ProtectedHandoffService, value: HeldIssuance) =>
  portalAuthCommunicationRequest(value.issuance, { tenantId: TENANT }).pipe(
    Effect.flatMap((request) => handoff.hold(value, { request, supersede: true, tenantId: TENANT })),
  );

const decodeRequest = Schema.decodeUnknownSync(PortalAuthProtectedReleaseRequestSchema, { onExcessProperty: 'error' });

const releaseOf = (
  handoff: ProtectedHandoffService,
  overrides: {
    readonly flow?: PortalAuthEmailFlow;
    readonly issuanceRef: string;
    readonly recipientSubjectId?: string;
    readonly slot?: string;
  },
) => {
  const flow = overrides.flow ?? 'verify-email';
  return portalAuthProtectedReleaseAnswer(
    decodeRequest({
      binding: BINDING,
      flow,
      issuanceRef: overrides.issuanceRef,
      recipientSubjectId: overrides.recipientSubjectId ?? 'subject-1',
      slot: overrides.slot ?? portalAuthOwnerRenderedSlotOf(flow),
    }),
    { handoff: Option.some(handoff) },
  );
};

const refused = (reason: string) => ({ kind: 'REFUSED', reason });

describe('The Portal Auth protected release Read (#1632, #1633)', () => {
  it.effect.each(FLOWS)(
    'releases for %s the original address and only its own %s, echoing the attempt it was asked for',
    ([flow, slot, secret]) =>
      Effect.gen(function* released() {
        const handoff = yield* withHandoff;
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        yield* holding(handoff, held(flow, `pa-${flow}`));
        const answer = yield* releaseOf(handoff, { flow, issuanceRef: `pa-${flow}` });
        // the published schema is the wire: the values cross it exactly and are protected again on arrival
        const wire = yield* Schema.encodeEffect(PortalAuthProtectedReleaseResponseSchema)(answer);
        expect(wire).toStrictEqual({
          binding: BINDING,
          endpoint: ADDRESS,
          issuanceRef: `pa-${flow}`,
          kind: 'RELEASED',
          recipientSubjectId: 'subject-1',
          slot,
          value: secret,
        });
        const arrived = yield* Schema.decodeUnknownEffect(PortalAuthProtectedReleaseResponseSchema)(wire);
        for (const printed of [JSON.stringify(arrived), JSON.stringify(answer)]) {
          expect(printed).not.toContain(ADDRESS);
          expect(printed).not.toContain(secret);
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("refuses another flow's slot and another flow's issuance (#1633 'completion requests another slot')", () =>
    Effect.gen(function* otherSlot() {
      const handoff = yield* withHandoff;
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      yield* holding(handoff, held('verify-email', 'pa-s'));
      const ineligible = refused('SOURCE_STATE_INELIGIBLE');
      expect(yield* releaseOf(handoff, { issuanceRef: 'pa-s', slot: 'reset_link' })).toStrictEqual(ineligible);
      expect(yield* releaseOf(handoff, { flow: 'reset-password', issuanceRef: 'pa-s' })).toStrictEqual(ineligible);
      expect(yield* releaseOf(handoff, { issuanceRef: 'pa-s', recipientSubjectId: 'subject-2' })).toStrictEqual(
        ineligible,
      );
      // the request cannot name a slot Auth owns none of
      expect(() =>
        decodeRequest({
          binding: BINDING,
          flow: 'otp',
          issuanceRef: 'pa-s',
          recipientSubjectId: 'subject-1',
          slot: 'api_key',
        }),
      ).toThrow();
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('checks the lifecycle again at release and refuses every ended issuance with its own reason', () =>
    Effect.gen(function* lifecycle() {
      const handoff = yield* withHandoff;
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      yield* holding(handoff, held('verify-email', 'pa-l'));
      // it was releasable a moment ago: no earlier answer is remembered
      expect(yield* releaseOf(handoff, { issuanceRef: 'pa-l' })).toMatchObject({ kind: 'RELEASED' });
      for (const [probed, reason] of [
        ['CONSUMED', 'SOURCE_CONSUMED'],
        ['EXPIRED', 'SOURCE_EXPIRED'],
        ['NOT_RESUMABLE', 'SOURCE_NOT_RESUMABLE'],
        ['SUPERSEDED', 'SOURCE_SUPERSEDED'],
      ] as const) {
        offered.value = probed;
        expect(yield* releaseOf(handoff, { issuanceRef: 'pa-l' })).toStrictEqual(refused(reason));
      }
      offered.value = probing('CURRENT');
      yield* handoff.settle({ issuanceRef: ref('pa-l'), state: 'REVOKED' });
      expect(yield* releaseOf(handoff, { issuanceRef: 'pa-l' })).toStrictEqual(refused('SOURCE_REVOKED'));
      // a newer link replaced the original: the old one is superseded and nothing new is released for it
      yield* holding(handoff, held('otp', 'pa-old'));
      yield* holding(handoff, held('otp', 'pa-new'));
      expect(yield* releaseOf(handoff, { flow: 'otp', issuanceRef: 'pa-old' })).toStrictEqual(
        refused('SOURCE_SUPERSEDED'),
      );
      expect(yield* releaseOf(handoff, { issuanceRef: 'pa-unknown' })).toStrictEqual(refused('SOURCE_NOT_RESUMABLE'));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('an Auth that cannot answer is unavailable, never a refusal, and releases nothing', () =>
    Effect.gen(function* unreadable() {
      const handoff = yield* withHandoff;
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      yield* holding(handoff, held('verify-email', 'pa-u'));
      offered.unreadable = true;
      const failure = yield* Effect.flip(releaseOf(handoff, { issuanceRef: 'pa-u' }));
      expect(Schema.is(Schema.instanceOf(ReadHandlerUnavailable))(failure)).toBe(true);
      const none = yield* Effect.flip(
        portalAuthProtectedReleaseAnswer(
          decodeRequest({
            binding: BINDING,
            flow: 'verify-email',
            issuanceRef: 'pa-u',
            recipientSubjectId: 'subject-1',
            slot: 'verification_link',
          }),
          { handoff: Option.none() },
        ),
      );
      expect(Schema.is(Schema.instanceOf(ReadHandlerUnavailable))(none)).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
