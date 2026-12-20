import {
  PortalAuthProtectedReleaseRequestSchema,
  PortalAuthProtectedReleaseResponseSchema,
} from '@app/portal-auth-contracts/portal-auth-protected-release';
import {
  Cause,
  DateTime,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Redacted,
  Ref,
  References,
  Schema,
  Tracer,
} from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { inspect } from 'node:util';

import { ledgerProbeOver } from '../../api/portal-auth/provider/communications-ledger-probe.ts';
import { CommercePortalAuthRecoveryUnavailable } from '../../api/portal-auth/provider/recovery/unavailable.ts';
import { withSafeCause } from '../../api/portal-auth/provider/safe-failure.ts';
import { PortalAuthIssuanceRefSchema } from '../../shared/portal-auth-communications.ts';
import { portalAuthProtectedReleaseAnswer } from '../../src/api/portal-auth-protected-release.read.ts';
import type { PortalAuthCommunicationStoreService } from '../../src/portal-auth/communications/communication-store.ts';
import { PortalAuthIssuanceStateUnavailable } from '../../src/portal-auth/communications/issuance-state-unavailable.ts';
import type { HeldIssuance } from '../../src/portal-auth/communications/issuance.ts';
import {
  CommercePortalAuthProtectedHandoff,
  protectedHandoffLayer,
} from '../../src/portal-auth/communications/protected-handoff.ts';
import type { IssuanceLedgerProbe } from '../../src/portal-auth/communications/protected-handoff.ts';
import { portalAuthCommunicationRequest } from '../../src/portal-auth/communications/request.ts';
import {
  communicationStoreLayers,
  makeCommunicationStoreDouble,
  recordDecided,
} from '../support/portal-auth-communication-store.double.ts';
import type { CommunicationStoreDouble } from '../support/portal-auth-communication-store.double.ts';

/**
 * T3-18: leak canaries on every failure path of Auth's protected release. The issuance carries a marked link, its marker token,
 * a marked ledger token and a marked address; whatever the release answers on an unsealable value, an expired issuance, a
 * refusal, a ledger probe answering other than CURRENT, a store failure (including the content pin), a failing ledger read, a
 * crashing sealer or any other defect carrying them, none of them may appear in a log line, an error (with every cause it
 * keeps, hidden ones too), a span, a stored row or the problem the Read renders. The store is the labelled double; a store failure is built exactly as the PostgreSQL
 * store builds one (`withSafeCause` over a driver error that echoes its parameters). Every value is FICTIONAL.
 */

const ref = Schema.decodeSync(PortalAuthIssuanceRefSchema);
const decodeRequest = Schema.decodeUnknownSync(PortalAuthProtectedReleaseRequestSchema);

const MARKER_TOKEN = 'CANARY-TOKEN-91c2e7';
const LINK = `https://portal.example.test/verify?token=${MARKER_TOKEN}`;
const ADDRESS = 'canary-holder-7f3a@example.test';
const LEDGER_TOKEN = 'CANARY-LEDGER-55ab0d';
const CANARIES = [MARKER_TOKEN, LINK, ADDRESS, LEDGER_TOKEN] as const;

const ISSUED_AT = DateTime.makeUnsafe('2026-11-19T10:00:00.000Z');
const TENANT = '7e000000-0000-4000-8000-000000000001';
const BINDING = { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' };

const held = (name: string): HeldIssuance => ({
  endpoint: Redacted.make(ADDRESS),
  issuance: {
    expiresAt: DateTime.add(ISSUED_AT, { minutes: 15 }),
    flow: 'verify-email',
    issuanceRef: ref(name),
    issuedAt: ISSUED_AT,
    providerSubjectId: 'subject-1',
  },
  ledgerToken: Redacted.make(LEDGER_TOKEN),
  secret: Redacted.make(LINK),
});

/** A driver failure that echoes the statement and every bound parameter, the way PostgreSQL drivers do. */
const echoingDriverFailure = () =>
  withSafeCause(
    new PortalAuthIssuanceStateUnavailable({ flow: 'stored-issuance' }),
    Object.assign(new Error(`insert failed: params [${CANARIES.join(', ')}]`), { parameters: [...CANARIES] }),
  );

/** An error that carries every canary in its message, its own properties and its cause: a crashing library's error. */
const canaryError = () =>
  Object.assign(new Error(`crashed on ${CANARIES.join(' ')}`, { cause: new Error(`inner ${CANARIES.join(' ')}`) }), {
    held: [...CANARIES],
  });

/** A recovery-store read that fails with the material it was asked about, in its reason and its cause. */
const echoingLedgerRead = () =>
  Effect.fail(
    Object.assign(new CommercePortalAuthRecoveryUnavailable({ operation: 'ledger', reason: CANARIES.join(' ') }), {
      cause: canaryError(),
    }),
  );

/** Everything an operator or a stored row could ever see of one run, as text. */
interface Observed {
  readonly logs: string[];
  readonly spans: Tracer.NativeSpan[];
}

/**
 * A value as the most talkative sink prints it: hidden properties too (an error's `cause` and `stack`), nothing cut at a depth or
 * a length. A `Redacted` keeps its value outside its own properties, so even this print never opens one.
 */
const textOf = <Value>(value: Value) =>
  inspect(value, {
    breakLength: Infinity,
    depth: Infinity,
    maxArrayLength: Infinity,
    maxStringLength: Infinity,
    showHidden: true,
  });

const spanText = (span: Tracer.NativeSpan) =>
  textOf({ attributes: span.attributes, events: span.events, name: span.name, status: span.status });

const storedRowsOf = (store: CommunicationStoreDouble) =>
  Effect.all([Ref.get(store.issuances), Ref.get(store.outbox), Ref.get(store.releasedContent)], {
    concurrency: 1,
  }).pipe(Effect.map(textOf));

const expectNoCanary = (where: string, text: string) => {
  for (const canary of CANARIES) {
    expect(`${where}: ${text}`).not.toContain(canary);
  }
};

/**
 * Runs one release over `store` the way the host runs the Read: every span is recorded, and a failure is logged with its whole
 * cause as the host's error log does. Answers the exit and everything observed.
 */
interface Collaborators {
  /** Auth's ledger probe; CURRENT unless a test says otherwise. */
  readonly probe?: IssuanceLedgerProbe;
}

/**
 * Core's outer governed-read HTTP seam (`core-runtime/src/http/governed-read.ts`): a defect is never converted inside Auth
 * (repository rule A4/A6), it reaches this one seam, which logs only a fixed line with the correlation and renders the internal
 * problem. Any other failure is logged here with its whole cause, the most talkative host there could be.
 */
const hostLogOf = (cause: Cause.Cause<unknown>) =>
  Cause.hasDies(cause)
    ? Effect.annotateLogs(Effect.logError('Unexpected governed-read HTTP defect'), { correlationId: 'correlation-1' })
    : Effect.logError('Portal Auth protected release failed', cause);

const observedRelease = (
  store: CommunicationStoreDouble,
  service: PortalAuthCommunicationStoreService,
  binding: typeof BINDING,
  prepare: Effect.Effect<void, unknown, CommercePortalAuthProtectedHandoff>,
  collaborators: Collaborators = {},
) =>
  Effect.gen(function* run() {
    const observed: Observed = { logs: [], spans: [] };
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        observed.spans.push(span);
        return span;
      },
    });
    const logger = Logger.make(({ cause, fiber, message }) => {
      observed.logs.push(textOf({ annotations: fiber.getRef(References.CurrentLogAnnotations), cause, message }));
    });
    const exit = yield* Effect.gen(function* release() {
      const handoff = yield* CommercePortalAuthProtectedHandoff;
      yield* prepare;
      return yield* portalAuthProtectedReleaseAnswer(
        decodeRequest({
          binding,
          flow: 'verify-email',
          issuanceRef: 'pa-canary',
          recipientSubjectId: 'subject-1',
          slot: 'verification_link',
        }),
        { handoff: Option.some(handoff) },
      ).pipe(Effect.tapCause(hostLogOf), Effect.exit);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          protectedHandoffLayer(collaborators.probe ?? (() => Effect.succeed('CURRENT'))).pipe(
            Layer.provide(communicationStoreLayers(service)),
          ),
          Logger.layer([logger]),
        ),
      ),
      Effect.provideService(Tracer.Tracer, tracer),
    );
    return { exit, observed, rows: yield* storedRowsOf(store) };
  });

const holdAndDecide = (store: CommunicationStoreDouble, intentId = BINDING.intentId) =>
  Effect.gen(function* holdAndDecideIssuance() {
    const handoff = yield* CommercePortalAuthProtectedHandoff;
    const value = held('pa-canary');
    const request = yield* portalAuthCommunicationRequest(value.issuance, { tenantId: TENANT });
    yield* handoff.hold(value, { request, supersede: true, tenantId: TENANT });
    yield* recordDecided(store.service, value.issuance.issuanceRef, [intentId]);
  });

/** Auth's own lifecycle event on the canary issuance: it was revoked. */
const revokeCanary = Effect.gen(function* revoke() {
  const handoff = yield* CommercePortalAuthProtectedHandoff;
  yield* handoff.settle({ issuanceRef: ref('pa-canary'), state: 'REVOKED' });
});

/** Asserts the run leaked nothing anywhere, and answers what it answered (the problem it renders, or the refusal). */
const expectNothingLeaked = (outcome: Effect.Success<ReturnType<typeof observedRelease>>) => {
  const { exit, observed, rows } = outcome;
  expect(observed.spans.length).toBeGreaterThan(0);
  for (const line of observed.logs) {
    expectNoCanary('log', line);
  }
  for (const span of observed.spans) {
    expectNoCanary(`span ${span.name}`, spanText(span));
  }
  expectNoCanary('stored rows', rows);
  if (Exit.isFailure(exit)) {
    expect(observed.logs.length).toBeGreaterThan(0);
    expectNoCanary('error', `${Cause.pretty(exit.cause)}\n${textOf(exit.cause)}`);
    for (const failure of exit.cause.reasons) {
      expectNoCanary('error cause chain', textOf(failure));
    }
    // the problem the Read renders is built from the failure's code and reason alone
    const problem = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expectNoCanary('problem body', textOf({ code: problem.code, reason: problem.reason }));
    return { problem: { code: problem.code, reason: problem.reason } };
  }
  const wire = Schema.encodeSync(PortalAuthProtectedReleaseResponseSchema)(exit.value);
  expectNoCanary('response', textOf(wire));
  return { answer: wire };
};

const failingWith = (
  service: PortalAuthCommunicationStoreService,
  key: 'decisionOf' | 'find' | 'pinReleasedContent',
): PortalAuthCommunicationStoreService => ({
  ...service,
  [key]: () => Effect.fail(echoingDriverFailure()),
});

describe('[T3-18] Leak canaries on the Portal Auth protected release failure paths', () => {
  it.effect('an unsealable value is NOT_RESUMABLE and leaks nothing', () =>
    Effect.gen(function* unsealable() {
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      const store = makeCommunicationStoreDouble();
      const tamper = Ref.update(
        store.issuances,
        (all) =>
          new Map(
            [...all].map(([key, stored]) => [
              key,
              { ...stored, sealedValue: stored.sealedValue.pipe(Option.map((sealed) => `${sealed.slice(0, -4)}AAAA`)) },
            ]),
          ),
      );
      const outcome = yield* observedRelease(
        store,
        store.service,
        BINDING,
        holdAndDecide(store).pipe(Effect.andThen(tamper)),
      );
      expect(expectNothingLeaked(outcome)).toStrictEqual({
        answer: { kind: 'REFUSED', reason: 'SOURCE_NOT_RESUMABLE' },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('an expired issuance is refused and leaks nothing', () =>
    Effect.gen(function* expired() {
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      const store = makeCommunicationStoreDouble();
      const outcome = yield* observedRelease(
        store,
        store.service,
        BINDING,
        holdAndDecide(store).pipe(Effect.andThen(TestClock.adjust('16 minutes'))),
      );
      expect(expectNothingLeaked(outcome)).toStrictEqual({ answer: { kind: 'REFUSED', reason: 'SOURCE_EXPIRED' } });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('a refused binding (another intent, another account) leaks nothing', () =>
    Effect.gen(function* refusedBinding() {
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      const store = makeCommunicationStoreDouble();
      const foreignIntent = yield* observedRelease(store, store.service, BINDING, holdAndDecide(store, 'intent-other'));
      expect(expectNothingLeaked(foreignIntent)).toStrictEqual({
        answer: { kind: 'REFUSED', reason: 'SOURCE_STATE_INELIGIBLE' },
      });
      const settledStore = makeCommunicationStoreDouble();
      const revoked = yield* observedRelease(
        settledStore,
        settledStore.service,
        BINDING,
        holdAndDecide(settledStore).pipe(Effect.andThen(revokeCanary)),
      );
      expect(expectNothingLeaked(revoked)).toStrictEqual({ answer: { kind: 'REFUSED', reason: 'SOURCE_REVOKED' } });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(['find', 'decisionOf', 'pinReleasedContent'] as const)(
    "a store failure in '%s' whose driver echoes every parameter is the unavailable problem and leaks nothing",
    (key) =>
      Effect.gen(function* storeFailure() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const store = makeCommunicationStoreDouble();
        const outcome = yield* observedRelease(store, failingWith(store.service, key), BINDING, holdAndDecide(store));
        expect(expectNothingLeaked(outcome)).toStrictEqual({
          problem: { code: 'read_handler_unavailable', reason: 'The Portal Auth protected release is unavailable' },
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(['CONSUMED', 'EXPIRED', 'NOT_RESUMABLE', 'SUPERSEDED'] as const)(
    'a ledger probe answering %s is refused with its own reason and leaks nothing',
    (state) =>
      Effect.gen(function* notCurrent() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const store = makeCommunicationStoreDouble();
        const outcome = yield* observedRelease(store, store.service, BINDING, holdAndDecide(store), {
          probe: () => Effect.succeed(state),
        });
        expect(expectNothingLeaked(outcome)).toStrictEqual({ answer: { kind: 'REFUSED', reason: `SOURCE_${state}` } });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    'a failing ledger read whose driver echoes the ledger token is the unavailable problem and leaks nothing',
    () =>
      Effect.gen(function* probeFailure() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const store = makeCommunicationStoreDouble();
        // the production probe over a recovery store whose every read fails with the material it was asked about
        const probe = ledgerProbeOver({
          readEmailVerificationIssuanceState: echoingLedgerRead,
          readOtpIssuanceState: echoingLedgerRead,
          readPasswordResetIssuanceState: echoingLedgerRead,
        });
        const outcome = yield* observedRelease(store, store.service, BINDING, holdAndDecide(store), { probe });
        expect(expectNothingLeaked(outcome)).toStrictEqual({
          problem: { code: 'read_handler_unavailable', reason: 'The Portal Auth protected release is unavailable' },
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('a sealer whose cipher fails with the canaries is NOT_RESUMABLE and leaks nothing', () =>
    Effect.gen(function* sealerFailure() {
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      const store = makeCommunicationStoreDouble();
      const { subtle } = globalThis.crypto;
      // the platform cipher of the real sealer rejects every opening with an error that carries every canary
      const failingDecrypt = Effect.sync(() => {
        Object.defineProperty(subtle, 'decrypt', { configurable: true, value: () => Promise.reject(canaryError()) });
      });
      const outcome = yield* observedRelease(
        store,
        store.service,
        BINDING,
        holdAndDecide(store).pipe(Effect.andThen(failingDecrypt)),
      ).pipe(Effect.ensuring(Effect.sync(() => Reflect.deleteProperty(subtle, 'decrypt'))));
      expect(expectNothingLeaked(outcome)).toStrictEqual({
        answer: { kind: 'REFUSED', reason: 'SOURCE_NOT_RESUMABLE' },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    'a defect carrying the canaries (the ledger probe dies holding them) reaches the outer seam, which logs and renders none',
    () =>
      Effect.gen(function* defect() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const store = makeCommunicationStoreDouble();
        const { exit, observed, rows } = yield* observedRelease(store, store.service, BINDING, holdAndDecide(store), {
          probe: () => Effect.die(canaryError()),
        });
        // Auth never converts a defect itself: it stays a defect in the Cause until Core's outer seam
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
        expect(observed.logs.length).toBeGreaterThan(0);
        for (const line of observed.logs) {
          expectNoCanary('log', line);
        }
        // what a span exporter sends: the attributes and events of every span, never the in-memory exit
        for (const span of observed.spans) {
          expectNoCanary(
            `span ${span.name}`,
            textOf({ attributes: span.attributes, events: span.events, name: span.name }),
          );
        }
        expectNoCanary('stored rows', rows);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
