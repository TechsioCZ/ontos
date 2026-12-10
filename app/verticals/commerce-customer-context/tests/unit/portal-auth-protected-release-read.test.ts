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
import { CommercePortalAuthCommunicationRequestSubmitter } from '../../src/portal-auth/communications/communication-request-submitter.ts';
import {
  CommercePortalAuthCommunicationDecisionReporter,
  communicationDecisionReporterLayer,
} from '../../src/portal-auth/communications/decision-report.ts';
import { relayCommunicationRequests } from '../../src/portal-auth/communications/request-relay.ts';
import { portalAuthCommunicationRequest } from '../../src/portal-auth/communications/request.ts';
import {
  communicationStoreLayers,
  makeCommunicationStoreDouble,
  recordDecided,
} from '../support/portal-auth-communication-store.double.ts';
import type { PortalAuthCommunicationStoreService } from '../../src/portal-auth/communications/communication-store.ts';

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

/** The store the current test's handoff runs over: the test records Communications' decision in it. */
const current = { store: makeCommunicationStoreDouble().service } satisfies {
  store: PortalAuthCommunicationStoreService;
};

const withHandoff = Effect.suspend(() => {
  offered.unreadable = false;
  offered.value = probing('CURRENT');
  current.store = makeCommunicationStoreDouble().service;
  return Effect.gen(function* handoff() {
    return yield* CommercePortalAuthProtectedHandoff;
  }).pipe(Effect.provide(protectedHandoffLayer(probe).pipe(Layer.provide(communicationStoreLayers(current.store)))));
});

/** Holds the issuance with its request, without any decision of Communications recorded yet. */
const holdingUndecided = (handoff: ProtectedHandoffService, value: HeldIssuance) =>
  portalAuthCommunicationRequest(value.issuance, { tenantId: TENANT }).pipe(
    Effect.flatMap((request) => handoff.hold(value, { request, supersede: true, tenantId: TENANT })),
  );

/** Holds the issuance and records that Communications decided its request with `intentId` pending handoff. */
const holding = (handoff: ProtectedHandoffService, value: HeldIssuance, intentId = BINDING.intentId) =>
  holdingUndecided(handoff, value).pipe(
    Effect.andThen(recordDecided(current.store, value.issuance.issuanceRef, [intentId])),
  );

const decodeRequest = Schema.decodeUnknownSync(PortalAuthProtectedReleaseRequestSchema, { onExcessProperty: 'error' });

const releaseOf = (
  handoff: ProtectedHandoffService,
  overrides: {
    readonly binding?: Partial<typeof BINDING>;
    readonly flow?: PortalAuthEmailFlow;
    readonly issuanceRef: string;
    readonly recipientSubjectId?: string;
    readonly slot?: string;
  },
) => {
  const flow = overrides.flow ?? 'verify-email';
  return portalAuthProtectedReleaseAnswer(
    decodeRequest({
      binding: { ...BINDING, ...overrides.binding },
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

  it.effect(
    "[T3-17] refuses an attempt of a foreign intent (one Communications never decided for this issuance's request) and other content than the intent's first release served",
    () =>
      Effect.gen(function* binding() {
        const handoff = yield* withHandoff;
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        yield* holding(handoff, held('verify-email', 'pa-b'), 'intent-A');
        const ineligible = refused('SOURCE_STATE_INELIGIBLE');
        // Auth binds the intent and the content only; which attempt of a decided intent asks is Communications' own to bind
        // (Auth records no attempt). An attempt of an intent Communications never decided for this request gets nothing.
        expect(
          yield* releaseOf(handoff, { binding: { attemptId: 'attempt-B', intentId: 'intent-B' }, issuanceRef: 'pa-b' }),
        ).toStrictEqual(ineligible);
        // the decided intent is released, and its answer echoes exactly that binding
        const first = { attemptId: 'attempt-A1', intentId: 'intent-A', templateContentDigest: 'digest-A' };
        expect(yield* releaseOf(handoff, { binding: first, issuanceRef: 'pa-b' })).toMatchObject({
          binding: first,
          kind: 'RELEASED',
        });
        // a retried attempt of the same intent into the same content is released again
        const retried = { ...first, attemptId: 'attempt-A2' };
        expect(yield* releaseOf(handoff, { binding: retried, issuanceRef: 'pa-b' })).toMatchObject({
          binding: retried,
          kind: 'RELEASED',
        });
        // other content than the first release served is refused: the value never fills a different template
        expect(
          yield* releaseOf(handoff, {
            binding: { ...first, templateContentDigest: 'digest-other' },
            issuanceRef: 'pa-b',
          }),
        ).toStrictEqual(ineligible);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    '[T3-17] a decision that leaves no message serves no intent, and an undecided request is unavailable, never released',
    () =>
      Effect.gen(function* undecided() {
        const handoff = yield* withHandoff;
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        yield* holdingUndecided(handoff, held('verify-email', 'pa-w'));
        const failure = yield* Effect.flip(releaseOf(handoff, { issuanceRef: 'pa-w' }));
        expect(Schema.is(Schema.instanceOf(ReadHandlerUnavailable))(failure)).toBe(true);
        yield* holdingUndecided(handoff, held('reset-password', 'pa-n'));
        yield* recordDecided(current.store, ref('pa-n'), []);
        expect(yield* releaseOf(handoff, { flow: 'reset-password', issuanceRef: 'pa-n' })).toStrictEqual(
          refused('SOURCE_STATE_INELIGIBLE'),
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    '[T3-17] pins the content per intent: two decided intents of one request each serve their own template content',
    () =>
      Effect.gen(function* perIntent() {
        const handoff = yield* withHandoff;
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        yield* holdingUndecided(handoff, held('verify-email', 'pa-2'));
        yield* recordDecided(current.store, ref('pa-2'), ['intent-A', 'intent-B']);
        const ofIntent = (intentId: string, templateContentDigest: string) =>
          releaseOf(handoff, {
            binding: { attemptId: `attempt-${intentId}`, intentId, templateContentDigest },
            issuanceRef: 'pa-2',
          });
        expect(yield* ofIntent('intent-A', 'digest-A')).toMatchObject({ kind: 'RELEASED' });
        // the second intent has a template of its own: it is not refused as a stop for the first intent's content
        expect(yield* ofIntent('intent-B', 'digest-B')).toMatchObject({ kind: 'RELEASED' });
        expect(yield* ofIntent('intent-B', 'digest-B')).toMatchObject({ kind: 'RELEASED' });
        // each intent still keeps its own first content
        expect(yield* ofIntent('intent-A', 'digest-B')).toStrictEqual(refused('SOURCE_STATE_INELIGIBLE'));
        expect(yield* ofIntent('intent-B', 'digest-A')).toStrictEqual(refused('SOURCE_STATE_INELIGIBLE'));
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    '[T3-17] a request the production relay only RELAYED is unavailable, and is released once its decision is reported',
    () =>
      Effect.gen(function* relayed() {
        const handoff = yield* withHandoff;
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const value = held('verify-email', 'pa-r');
        const request = yield* portalAuthCommunicationRequest(value.issuance, { tenantId: TENANT });
        yield* handoff.hold(value, { request, supersede: true, tenantId: TENANT });
        // the production transport only queues the request for the source worker: the row ends RELAYED, not decided
        const tick = yield* relayCommunicationRequests({
          leaseMillis: 60_000,
          leaseOwner: 'relay-test',
          limit: 10,
          maxRetryMillis: 60_000,
          retryMillis: 1000,
          tenantId: TENANT,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              communicationStoreLayers(current.store),
              Layer.succeed(CommercePortalAuthCommunicationRequestSubmitter, {
                submit: () => Effect.succeed({ outcome: 'RELAYED' as const }),
              }),
            ),
          ),
        );
        expect(tick.relayed).toBe(1);
        expect(Option.getOrUndefined(yield* current.store.decisionOf(ref('pa-r')))).toBe('{"outcome":"RELAYED"}');
        const failure = yield* Effect.flip(releaseOf(handoff, { issuanceRef: 'pa-r' }));
        expect(Schema.is(Schema.instanceOf(ReadHandlerUnavailable))(failure)).toBe(true);
        // the source worker reports Communications' decision: the same release is now served
        const reporter = yield* CommercePortalAuthCommunicationDecisionReporter.pipe(
          Effect.provide(
            communicationDecisionReporterLayer.pipe(Layer.provide(communicationStoreLayers(current.store))),
          ),
        );
        yield* reporter.decided(request, {
          decision: {
            intents: [{ intentId: BINDING.intentId, status: 'PENDING_HANDOFF' }],
            kind: 'MESSAGE_INTENTS',
          },
          decisionId: 'decision-r',
          outcome: 'DECIDED',
          replayed: false,
          requestId: 'request-r',
        });
        expect(yield* releaseOf(handoff, { issuanceRef: 'pa-r' })).toMatchObject({
          binding: BINDING,
          kind: 'RELEASED',
        });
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
