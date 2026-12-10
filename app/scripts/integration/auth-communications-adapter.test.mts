import { randomUUID } from 'node:crypto';

import {
  EnrollmentActionInvocationIdSchema,
  EnrollmentAttemptIdSchema,
  EnrollmentTenantIdSchema,
  PortalAuthIssuanceRefSchema,
  portalAuthOwnerRenderedSlotOf,
  user,
} from '@app/commerce-customer-context/testing/portal-auth-communications';
import type { PortalAuthEmailFlow } from '@app/commerce-customer-context/testing/portal-auth-communications';
import { makeRuntimeDatabase } from '@app/communications/testing/source-owner-world';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Exit, Option, Redacted, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';
import { HttpClientError } from 'effect/http';

import {
  DeliveryAttemptIdSchema,
  MessageIntentIdSchema,
} from '../../verticals/communications/shared/communication-intake.ts';
import { deliveryAttemptBindings } from '../../verticals/communications/src/database/schema.ts';
import { ingestProviderObservation } from '../../verticals/communications/src/history/provider-observations.ts';
import { diagnostics, leaksIn } from '../../verticals/communications/tests/support/diagnostics.ts';
import { step22Double } from '../../verticals/communications/tests/support/step22-observation-double.ts';
import {
  providerAnswering,
  resendAdapter,
  senderOf,
  sentText,
  variablesOf,
} from '../../verticals/communications/tests/support/resend-adapter-world.ts';
import type { ProviderSide } from '../../verticals/communications/tests/support/resend-adapter-world.ts';
import {
  expectNoSecretAnywhere,
  historyReads,
  occursIn,
  tokenFromLink,
} from './support/auth-communications-checks.spec.mts';
import {
  PASSWORD,
  REPLACEMENT_PASSWORD,
  headersOf,
  makeEnrollmentGateway,
  makeOtpRealm,
  makePostgresRealm,
  signUp,
} from './support/auth-communications-realms.spec.mts';
import {
  FICTIONAL_COPY,
  authWorld,
  decisionIdOf,
  issuanceRefOf,
  pendingIntentsOf,
  worldServices,
} from './support/auth-communications-world.spec.mts';
import type { AuthWorld } from './support/auth-communications-world.spec.mts';

/**
 * [#1619, #1618, #1678] The composed owner path of each Portal Auth e-mail to the provider: the REAL Auth issuance and its
 * stored ledger, the REAL Communications decision, persistence, history and pre-handoff step over the PRODUCTION owner ports
 * and release adapter (in-process transports to Auth's and Privacy's published Read bodies), and the REAL Messaging Adapter
 * composed from deployment variables (the factory the production worker composes).
 *
 * providerMode: CONTROLLED_DOUBLE. LABELLED DOUBLES: the provider's HTTP side (it counts what reaches it), every key and
 * sender, the copy and the Privacy policies (FICTIONAL). A double is never delivery, inbox or provider evidence; no live
 * provider run exists, and no production path to a send exists yet. The enrollment replay also reads the Communications
 * outcome through a TEST transport (`outcomeFeedOfWorld`): the production Auth API has none (its Read is unavailable, see
 * `auth-communications-route.test.mts`), so there a replay fails instead of converging; it sends nothing in both.
 */
const SentSchema = Schema.fromJsonString(
  Schema.Struct({
    from: Schema.String,
    html: Schema.optionalKey(Schema.String),
    subject: Schema.String,
    text: Schema.String,
    to: Schema.Array(Schema.String),
  }),
);
const sentOf = (adapter: ReturnType<typeof resendAdapter>) => {
  const [request] = adapter.requests;
  return Schema.decodeUnknownSync(SentSchema)(request === undefined ? '' : sentText(request));
};

const decodeInvocation = Schema.decodeSync(EnrollmentActionInvocationIdSchema);
const decodeAttempt = Schema.decodeSync(EnrollmentAttemptIdSchema);
const decodeTenant = Schema.decodeSync(EnrollmentTenantIdSchema);
const POLL_MS = 25;
const POLL_LIMIT = 200;

const accepting = () => providerAnswering(200, { id: 'provider-message-1' });

/** The provider received the request and the answer never came back: Ontos cannot know whether it was accepted. */
const answerLost: ProviderSide = (request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ cause: 'connection reset', request }),
    }),
  );

const SHORT_SECRET_LENGTH = 12;
const CONTROL = 'capture-control';
/** Spans of the real flow, from Auth's issuance to the handoff step, that a sink must have seen. */
const FLOW_SPANS = [
  'CommercePortalAuthCommunicationsEmail.issue',
  'PortalAuthCommunicationRelay.relayRow',
  'Communications.processIntentHandoff',
] as const;
const ALWAYS_PROTECTED = [
  PASSWORD,
  REPLACEMENT_PASSWORD,
  're_fictional_x',
  'fictional-digest-key-of-at-least-32-bytes',
];

/**
 * Runs a whole flow, issuance included, under a sink for every log level, console and stream write and span, and proves
 * that none of them holds what `run` returns as protected, nor a password or a provider key. Controls first, so that an
 * empty capture cannot pass: a line logged and one printed inside the run, and the flow's own spans. A successful
 * submission logs no line of its own. A short code is looked for as a whole word; the longer texts in any encoding.
 */
const sayingNothingProtected = <Failure, Requirements>(run: Effect.Effect<readonly string[], Failure, Requirements>) =>
  Effect.gen(function* observed() {
    const sink = diagnostics();
    const returned = yield* sink.capture(
      Effect.logInfo(CONTROL).pipe(
        Effect.andThen(
          Effect.sync(() => {
            console.info(CONTROL);
          }),
        ),
        Effect.andThen(run),
      ),
    );
    expect([sink.logs, sink.output].map((lines) => lines.some((line) => line.includes(CONTROL)))).toEqual([true, true]);
    expect(FLOW_SPANS.filter((name) => !sink.spans.some((span) => span.startsWith(`${name} `)))).toEqual([]);
    const said = [...sink.logs, ...sink.output, ...sink.spans];
    const protectedTexts = [...returned, ...ALWAYS_PROTECTED];
    expect(protectedTexts.every((text) => text.length > 0)).toBe(true);
    expect([
      ...leaksIn(
        protectedTexts.filter((text) => text.length >= SHORT_SECRET_LENGTH),
        said,
      ),
      ...protectedTexts
        .filter((text) => text.length < SHORT_SECRET_LENGTH)
        .flatMap((code) => said.filter((line) => occursIn(code, line))),
    ]).toStrictEqual([]);
    return sink;
  });

/** Auth asks its provider for a code, which may run the callback in the background: relay until its request is submitted. */
const sendCode = Effect.fn('AuthAdapterE2E.sendCode')(function* send(
  world: AuthWorld,
  realm: Effect.Success<ReturnType<typeof makeOtpRealm>>,
  headers: Headers,
) {
  const before = world.submissions.length;
  yield* Effect.promise(async () => await realm.auth.api.sendTwoFactorOTP({ body: { trustDevice: false }, headers }));
  for (let attempt = 0; attempt < POLL_LIMIT && world.submissions.length === before; attempt += 1) {
    yield* realm.realm.relay;
    if (world.submissions.length === before) {
      yield* Effect.sleep(POLL_MS);
    }
  }
});

/**
 * One real issuance of a flow, committed with its request and relayed once. `replayOwner` runs the owner operation that
 * issued it again (only enrollment has one: another reset or code request is a NEW issuance Auth itself decides on).
 * `askAgain` is the account owner asking Auth for a new message.
 * `stillOpen` reads Auth's own state: whether the account operation the message serves is still not done.
 */
const issue = {
  otp: Effect.fn('AuthAdapterE2E.otp')(function* otp(world: AuthWorld) {
    const realm = yield* makeOtpRealm(world);
    const challenge = yield* realm.pendingChallenge;
    yield* sendCode(world, realm, challenge.headers);
    return {
      askAgain: sendCode(world, realm, challenge.headers),
      email: realm.email,
      issued: () => realm.issued,
      replayOwner: Effect.void,
      /** The account owner uses the secret through Auth itself. */
      spend: Effect.promise(
        async () =>
          await realm.auth.api.verifyTwoFactorOTP({
            body: { code: realm.issued[0] ?? '' },
            headers: challenge.headers,
          }),
      ).pipe(Effect.asVoid),
      stillOpen: realm.authenticatedSessionCount.pipe(Effect.map((sessions) => sessions === 0)),
    };
  }),
  'reset-password': Effect.fn('AuthAdapterE2E.reset')(function* reset(world: AuthWorld) {
    const realm = yield* makePostgresRealm(world, 'reset');
    yield* signUp(realm);
    const requestReset = Effect.promise(
      async () =>
        await realm.auth.api.requestPasswordReset({ body: { email: realm.email }, headers: headersOf(realm.ip) }),
    ).pipe(Effect.andThen(realm.relay), Effect.asVoid);
    yield* requestReset;
    return {
      askAgain: requestReset,
      email: realm.email,
      issued: () => realm.issued.reset,
      replayOwner: Effect.void,
      spend: realm.recovery
        .resetPassword({
          newPassword: Redacted.make(REPLACEMENT_PASSWORD),
          token: Redacted.make(realm.issued.reset[0] ?? ''),
        })
        .pipe(Effect.asVoid),
      stillOpen: realm.store
        .peekPasswordResetLedger({ token: Redacted.make(realm.issued.reset[0] ?? '') })
        .pipe(Effect.map(Option.isSome)),
    };
  }),
  'verify-email': Effect.fn('AuthAdapterE2E.verify')(function* verify(world: AuthWorld) {
    const realm = yield* makePostgresRealm(world, 'verify');
    const gateway = yield* makeEnrollmentGateway(world, realm, { withReplay: true });
    const enrollment = {
      email: realm.email,
      enrollmentAttemptId: decodeAttempt(randomUUID()),
      name: 'Composed adapter fixture',
      ownerInvocationId: decodeInvocation(randomUUID()),
      password: Redacted.make(PASSWORD),
      tenantId: decodeTenant(randomUUID()),
    };
    const create = gateway.create(enrollment).pipe(Effect.tap(() => realm.relay));
    yield* create;
    return {
      askAgain: Effect.promise(
        async () =>
          await realm.auth.api.sendVerificationEmail({ body: { email: realm.email }, headers: headersOf(realm.ip) }),
      ).pipe(Effect.andThen(realm.relay), Effect.asVoid),
      email: realm.email,
      issued: () => realm.issued.verification,
      replayOwner: Effect.asVoid(create),
      spend: Effect.suspend(() =>
        realm.recovery.verifyEmail({ token: Redacted.make(realm.issued.verification[0] ?? '') }),
      ).pipe(Effect.asVoid),
      stillOpen: realm.database.executor
        .select({ verified: user.emailVerified })
        .from(user)
        .where(eq(user.email, realm.email))
        .pipe(Effect.map((rows) => rows.length === 1 && rows[0]?.verified === false)),
    };
  }),
} as const;

/** A world with one pending intent of one flow, and what Auth issued for it. */
const issued = Effect.fn('AuthAdapterE2E.issued')(function* decided(flow: PortalAuthEmailFlow) {
  const world = yield* authWorld({ mode: 'B' });
  const owner = yield* issue[flow](world);
  const [intentId, ...others] = pendingIntentsOf(world);
  assert.isDefined(intentId, `the ${flow} issuance decided no pending intent`);
  expect(others).toHaveLength(0);
  const [secret] = owner.issued();
  assert(secret !== undefined && secret.length > 0, `Auth issued no ${flow} secret`);
  return { intentId, owner, secret, world };
});

const FLOWS = ['verify-email', 'reset-password', 'otp'] as const;

const AcceptedEvidenceSchema = Schema.Struct({ providerRef: Schema.String });

/**
 * The provider's own event that THIS message was delivered (#1598 GOLD H.2, #1612 GOLD I), for the one accepted attempt of the
 * world, recorded the way the provider-evidence path records it: under the provider account the attempt was bound to and the
 * provider reference its acceptance stored. The event's shape is the labelled step 22 double; the ingestion and the history
 * are Communications' REAL ones over the world's database. Answers what Communications answered.
 */
const deliveredEvent = Effect.fn('AuthAdapterE2E.delivered')(function* delivered(
  world: AuthWorld,
  intentId: string,
  observedAt: DateTime.Utc,
) {
  const [attempt, ...others] = yield* world.attemptRows;
  assert(attempt !== undefined && others.length === 0, 'exactly one attempt was made');
  const database = yield* makeRuntimeDatabase();
  const [binding] = yield* database.inTenant(world.tenantId, (transaction) =>
    transaction
      .select({ providerKey: deliveryAttemptBindings.providerKey })
      .from(deliveryAttemptBindings)
      .where(
        and(eq(deliveryAttemptBindings.intentId, intentId), eq(deliveryAttemptBindings.attemptId, attempt.attemptId)),
      ),
  );
  assert.isDefined(binding, 'the accepted attempt was bound to a provider account');
  const event = step22Double.delivered(
    {
      attemptId: DeliveryAttemptIdSchema.make(attempt.attemptId),
      intentId: MessageIntentIdSchema.make(attempt.intentId),
      tenantId: world.tenantId,
    },
    {
      key: `evt-delivered-${attempt.attemptId}`,
      observedAt,
      providerKey: binding.providerKey,
      providerRef: Schema.decodeUnknownSync(AcceptedEvidenceSchema)(attempt.evidence).providerRef,
    },
  );
  return yield* database
    .inTenant(world.tenantId, (transaction) => ingestProviderObservation(transaction, event))
    .pipe(Effect.provide(NodeCrypto.layer));
});

describe('A Portal Auth message through the composed Messaging Adapter (#1619)', () => {
  it.live(
    'ends in exactly one provider request with a configured sender, and in none without configuration',
    () =>
      Effect.gen(function* composed() {
        const world = yield* authWorld({ mode: 'B' });
        const realm = yield* makePostgresRealm(world, 'adapter');
        yield* signUp(realm);
        const requestReset = Effect.promise(
          async () =>
            await realm.auth.api.requestPasswordReset({ body: { email: realm.email }, headers: headersOf(realm.ip) }),
        );
        const adapter = resendAdapter(accepting());
        const unconfigured = adapter.deployed({});
        const configured = adapter.deployed(variablesOf(senderOf(world.tenantId)));

        yield* requestReset;
        yield* realm.relay;
        const [withoutAdapter = ''] = pendingIntentsOf(world);
        yield* world.step({ layer: unconfigured }, withoutAdapter);
        expect(adapter.requests).toHaveLength(0);

        yield* requestReset;
        yield* realm.relay;
        const intentId = pendingIntentsOf(world).at(-1) ?? '';
        expect(intentId).not.toBe(withoutAdapter);
        expect((yield* world.step({ layer: configured }, intentId)).kind).toBe('HANDED_OFF');
        // a redelivery of the same step calls nothing again
        yield* world.step({ layer: configured }, intentId);
        expect(adapter.requests).toHaveLength(1);

        const attempts = yield* world.attemptRows;
        const attemptOf = (intent: string) => attempts.filter((attempt) => attempt.intentId === intent);
        expect(attemptOf(withoutAdapter).map(({ evidence, state }) => [state, evidence])).toEqual([
          ['NOT_ATTEMPTED', expect.objectContaining({ reason: 'NO_ADAPTER_CONFIGURED' })],
        ]);
        const [sent] = attemptOf(intentId);
        expect(attemptOf(intentId).map(({ state }) => state)).toEqual(['ACCEPTED']);

        // the one request carries the original address, the released link and the attempt's own idempotency key
        const [request] = adapter.requests;
        expect([request?.method, request?.headers['idempotency-key']]).toEqual([
          'POST',
          `ontos-production-attempt-${sent?.attemptId ?? ''}`,
        ]);
        const body = sentOf(adapter);
        expect([body.to, body.from]).toEqual([[realm.email], 'no-reply@x.example.test']);
        expect(body.text).toContain('reset-password');
        // neither the address nor the link is stored by Communications
        const stored = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(yield* world.everyStoredRow);
        expect(stored).not.toContain(realm.email);
        expect(world.releaseAsked).toHaveLength(2);
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );
});

describe('each Portal Auth e-mail, from its real issuance to the provider edge (#1678)', () => {
  it.live.each(FLOWS)(
    '%s: one request with the original address and secret, acceptance only, and a replay sends and issues nothing',
    (flow) =>
      sayingNothingProtected(
        Effect.gen(function* accepted() {
          const { intentId, owner, secret, world } = yield* issued(flow);
          const adapter = resendAdapter(accepting());
          const handoff = { layer: adapter.deployed(variablesOf(senderOf(world.tenantId))) };
          expect((yield* world.step(handoff, intentId)).kind).toBe('HANDED_OFF');

          const [attempt, ...moreAttempts] = yield* world.attemptRows;
          expect([attempt?.state, moreAttempts.length]).toEqual(['ACCEPTED', 0]);
          expect(adapter.requests.map(({ headers, method }) => [method, headers['idempotency-key']])).toEqual([
            ['POST', `ontos-production-attempt-${attempt?.attemptId ?? ''}`],
          ]);
          const body = sentOf(adapter);
          expect([body.to, body.from]).toEqual([[owner.email], 'no-reply@x.example.test']);
          // the pinned Czech revision of this flow, with Auth's own slot filled and none left open, in both parts
          expect(body.subject).toBe(`${FICTIONAL_COPY} cs ${flow}`);
          assert.isDefined(body.html, 'the message goes out with its HTML part');
          for (const content of [body.text, body.html]) {
            expect(content).toContain(secret);
            expect(content).not.toContain('{{');
          }
          expect(body.subject).not.toContain(secret);
          expect(world.releaseAsked).toHaveLength(1);

          // acceptance is a transport fact: not delivery, and Auth's own operation is still not done
          const reads = yield* historyReads(world);
          const page = yield* reads.list();
          expect(page.items).toHaveLength(1);
          expect(page.items[0]).toMatchObject({
            headline: { deliveryProven: false, providerAccepted: true, status: 'PROVIDER_ACCEPTED' },
            template: { language: 'cs', mode: 'B', revisionNumber: 1 },
          });
          expect(yield* owner.stillOpen).toBe(true);
          expect(yield* world.handoff.currentness(issuanceRefOf(world))).toBe('CURRENT');

          // the same request, the same owner operation and the same work again: one decision, one issuance, one request
          const [entry] = world.submissions;
          assert(entry !== undefined);
          expect(yield* world.submitter.submit(entry.request)).toMatchObject({
            decisionId: decisionIdOf(entry.submission),
            replayed: true,
          });
          yield* owner.replayOwner;
          yield* world.step(handoff, intentId);
          expect(adapter.requests).toHaveLength(1);
          expect(owner.issued()).toEqual([secret]);
          expect(yield* world.attemptRows).toHaveLength(1);
          expect(yield* world.intentRows).toHaveLength(1);

          // the secret, its link, the address, the password and the provider keys are in no row, history or request
          const link = /https?:\/\/\S+/u.exec(body.text)?.[0];
          if (flow !== 'otp') {
            assert.isDefined(link, 'the link flows send a link');
            expect(Option.getOrUndefined(tokenFromLink(link))).toBe(secret);
          }
          const kept = [secret, ...(link === undefined ? [] : [link]), owner.email];
          expect(yield* expectNoSecretAnywhere(world, [...kept, ...ALWAYS_PROTECTED])).toStrictEqual([]);
          return kept;
        }),
      ).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );

  it.live.each(FLOWS)(
    '%s: a lost provider answer stays unknown through redelivery and replay, with one request and no new issuance',
    (flow) =>
      sayingNothingProtected(
        Effect.gen(function* lost() {
          const { intentId, owner, secret, world } = yield* issued(flow);
          const adapter = resendAdapter(answerLost);
          const variables = variablesOf(senderOf(world.tenantId));
          // each delivery builds the adapter anew, as a restarted worker does
          expect((yield* world.step({ layer: adapter.deployed(variables) }, intentId)).kind).toBe('HANDED_OFF');
          // the same committed request again, and for enrollment the same owner operation again
          const [entry] = world.submissions;
          assert(entry !== undefined);
          expect(yield* world.submitter.submit(entry.request)).toMatchObject({ replayed: true });
          yield* owner.replayOwner;
          yield* world.restartAuth;
          yield* world.step({ layer: adapter.deployed(variables) }, intentId);
          yield* world.step({ layer: adapter.deployed(variables) }, intentId);

          expect(adapter.requests).toHaveLength(1);
          expect(owner.issued()).toEqual([secret]);
          expect((yield* world.attemptRows).map(({ evidence, state }) => [state, evidence])).toEqual([
            ['INDETERMINATE', expect.objectContaining({ kind: 'INDETERMINATE', reason: 'transport' })],
          ]);
          expect((yield* (yield* historyReads(world)).list()).items.map(({ headline }) => headline)).toEqual([
            expect.objectContaining({ attention: 'UNKNOWN', deliveryProven: false, providerAccepted: false }),
          ]);
          expect(yield* owner.stillOpen).toBe(true);
          return [secret, owner.email];
        }),
      ).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );

  it.live.each(FLOWS)(
    '%s: after a provider refusal nothing is resent; only the account owner asking Auth again brings a new message',
    (flow) =>
      sayingNothingProtected(
        Effect.gen(function* refused() {
          const { intentId, owner, secret, world } = yield* issued(flow);
          const refusing = resendAdapter(providerAnswering(403, { name: 'invalid_api_key' }));
          const variables = variablesOf(senderOf(world.tenantId));
          expect((yield* world.step({ layer: refusing.deployed(variables) }, intentId)).kind).toBe('HANDED_OFF');
          yield* world.step({ layer: refusing.deployed(variables) }, intentId);

          // the same enrollment again issues nothing and says that no message will leave
          const replayed = yield* Effect.exit(owner.replayOwner);
          expect(Exit.isFailure(replayed)).toBe(flow === 'verify-email');
          expect(refusing.requests).toHaveLength(1);
          expect(owner.issued()).toEqual([secret]);
          expect(world.submissions).toHaveLength(1);

          // Auth's own request again is a NEW issuance, request and intent; the refused one stays as it was
          yield* owner.askAgain;
          expect(owner.issued()).toHaveLength(2);
          expect(new Set(world.submissions.map(({ request }) => request.occurrence.occurrenceId)).size).toBe(2);
          const next = pendingIntentsOf(world).at(-1) ?? '';
          expect(next).not.toBe(intentId);
          const repaired = resendAdapter(accepting());
          const handoff = { layer: repaired.deployed(variables) };
          expect((yield* world.step(handoff, next)).kind).toBe('HANDED_OFF');
          yield* world.step(handoff, intentId);
          expect(repaired.requests).toHaveLength(1);
          const body = sentOf(repaired);
          expect(body.to).toEqual([owner.email]);
          expect(body.text).toContain(owner.issued()[1] ?? 'no-second-secret');
          expect(
            (yield* world.attemptRows)
              .map((attempt) => [attempt.intentId === intentId, attempt.state])
              .toSorted((left, right) => String(left).localeCompare(String(right))),
          ).toEqual([
            [false, 'ACCEPTED'],
            [true, 'REJECTED'],
          ]);
          return [...owner.issued(), owner.email];
        }),
      ).pipe(
        // the refusal is the one line of this flow's own: the scan above read real log lines, not only the control
        Effect.tap((sink) =>
          Effect.sync(() => {
            expect(sink.logs.filter((line) => line.includes('PROVIDER_SUBMISSION_REFUSED'))).toHaveLength(1);
          }),
        ),
        Effect.scoped,
        Effect.provide(worldServices),
      ),
    300_000,
  );

  it.live.each(FLOWS)(
    '%s: an issuance Auth revokes after a positive assessment reaches no provider and is not replaced',
    (flow) =>
      sayingNothingProtected(
        Effect.gen(function* revoked() {
          const { intentId, owner, secret, world } = yield* issued(flow);
          const adapter = resendAdapter(accepting());
          const handoff = { layer: adapter.deployed(variablesOf(senderOf(world.tenantId))) };
          const issuanceRef = PortalAuthIssuanceRefSchema.make(issuanceRefOf(world));
          world.beforeRelease.current = world.handoff.settle({ issuanceRef, state: 'REVOKED' }).pipe(Effect.orDie);

          expect((yield* world.step(handoff, intentId)).kind).toBe('STOPPED');
          expect(world.releaseAsked).toHaveLength(1);
          expect(adapter.requests).toHaveLength(0);
          expect(yield* world.attemptRows).toHaveLength(0);
          expect(owner.issued()).toEqual([secret]);
          // Auth's own reason, not a provider refusal
          expect((yield* (yield* historyReads(world)).list()).items[0]?.headline.reasonCodes).toEqual([
            'SOURCE_REVOKED',
          ]);
          return [secret, owner.email];
        }),
      ).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );

  it.live.each(FLOWS)(
    '%s: a secret the account owner already used reaches no provider, as Auth itself reads it',
    (flow) =>
      sayingNothingProtected(
        Effect.gen(function* spent() {
          const { intentId, owner, secret, world } = yield* issued(flow);
          const adapter = resendAdapter(accepting());
          yield* owner.spend;

          expect(
            (yield* world.step({ layer: adapter.deployed(variablesOf(senderOf(world.tenantId))) }, intentId)).kind,
          ).toBe('STOPPED');
          expect(adapter.requests).toHaveLength(0);
          expect(yield* world.attemptRows).toHaveLength(0);
          expect(owner.issued()).toEqual([secret]);
          expect((yield* (yield* historyReads(world)).list()).items[0]?.headline.reasonCodes[0]).toBe(
            'SOURCE_CONSUMED',
          );
          return [secret, owner.email];
        }),
      ).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );

  it.live.each(FLOWS)(
    '%s: an issuance Auth can no longer resume reaches no provider and is not replaced',
    (flow) =>
      sayingNothingProtected(
        Effect.gen(function* notResumable() {
          const { intentId, owner, secret, world } = yield* issued(flow);
          const adapter = resendAdapter(accepting());
          // Auth cleared the protected value, and a restarted process finds nothing to resume either
          yield* world.handoff.forget(PortalAuthIssuanceRefSchema.make(issuanceRefOf(world)));
          yield* world.restartAuth;

          expect(
            (yield* world.step({ layer: adapter.deployed(variablesOf(senderOf(world.tenantId))) }, intentId)).kind,
          ).toBe('STOPPED');
          expect(adapter.requests).toHaveLength(0);
          expect(yield* world.attemptRows).toHaveLength(0);
          expect(owner.issued()).toEqual([secret]);
          expect((yield* (yield* historyReads(world)).list()).items[0]?.headline.reasonCodes[0]).toBe(
            'SOURCE_NOT_RESUMABLE',
          );
          return [secret, owner.email];
        }),
      ).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );
});

describe('qualified delivery of each Portal Auth e-mail while the Auth operation is still open (T3-42, #1678)', () => {
  it.live.each(FLOWS)(
    "%s: the provider's delivered event makes the history DELIVERED and leaves Auth's operation open and its issuance usable",
    (flow) =>
      sayingNothingProtected(
        Effect.gen(function* deliveredWhileOpen() {
          const { intentId, owner, secret, world } = yield* issued(flow);
          const adapter = resendAdapter(accepting());
          const handoff = { layer: adapter.deployed(variablesOf(senderOf(world.tenantId))) };
          expect((yield* world.step(handoff, intentId)).kind).toBe('HANDED_OFF');
          expect((yield* world.attemptRows).map(({ state }) => state)).toEqual(['ACCEPTED']);
          // the account operation the message serves is not done when the delivery event arrives
          expect(yield* owner.stillOpen).toBe(true);

          const observedAt = yield* DateTime.now;
          expect(yield* deliveredEvent(world, intentId, observedAt)).toBe('RECORDED');

          // the history now proves delivery of THIS message, on top of the acceptance that stays recorded
          const reads = yield* historyReads(world);
          const page = yield* reads.list();
          expect(page.items.map(({ headline }) => headline)).toEqual([
            expect.objectContaining({ deliveryProven: true, providerAccepted: true, status: 'DELIVERED' }),
          ]);
          expect((yield* reads.detail(intentId)).message.headline).toMatchObject({
            deliveryProven: true,
            providerAccepted: true,
            status: 'DELIVERED',
          });
          // delivery is a fact about the message, never about Auth's operation: it is still open, its issuance still
          // usable, nothing was issued or sent again, and only the account owner using the secret ends it
          expect(yield* owner.stillOpen).toBe(true);
          expect(yield* world.handoff.currentness(issuanceRefOf(world))).toBe('CURRENT');
          expect(owner.issued()).toEqual([secret]);
          expect(adapter.requests).toHaveLength(1);
          expect(world.submissions).toHaveLength(1);
          expect(yield* world.attemptRows).toHaveLength(1);
          // the same event again is one observation, with no second effect
          expect(yield* deliveredEvent(world, intentId, observedAt)).toBe('DUPLICATE');
          expect((yield* reads.list()).items).toHaveLength(1);
          return [secret, owner.email];
        }),
      ).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );
});

/** Another account, which owns no issuance of the world. */
const FOREIGN_SUBJECT = 'foreign-account';

/** The composed adapter of the world's own sender over an accepting provider double. */
const configuredFor = (world: AuthWorld) => {
  const adapter = resendAdapter(accepting());
  return { adapter, handoff: { layer: adapter.deployed(variablesOf(senderOf(world.tenantId))) } };
};

describe('negative and recovery rows of each Portal Auth e-mail up to the provider edge (#1789)', () => {
  it.live.each(FLOWS)(
    '%s: without a configured adapter the attempt is NOT_ATTEMPTED, neither a Privacy refusal nor a send',
    (flow) =>
      Effect.gen(function* unconfigured() {
        const { intentId, owner, world } = yield* issued(flow);
        const adapter = resendAdapter(accepting());
        // the delivery completes: nothing automatic follows a deployment without an adapter
        expect(yield* world.step({ layer: adapter.deployed({}) }, intentId)).toMatchObject({
          followUp: 'NONE',
          kind: 'HANDED_OFF',
        });
        // a repeated delivery records another proven non-submission, as accepted for every such delivery (#1634)
        yield* world.step({ layer: adapter.deployed({}) }, intentId);

        expect(adapter.requests).toHaveLength(0);
        const notConfigured = ['NOT_ATTEMPTED', expect.objectContaining({ reason: 'NO_ADAPTER_CONFIGURED' })];
        expect((yield* world.attemptRows).map(({ evidence, state }) => [state, evidence])).toEqual([
          notConfigured,
          notConfigured,
        ]);
        const reads = yield* historyReads(world);
        const [item] = (yield* reads.list()).items;
        expect(item?.headline).toMatchObject({ deliveryProven: false, providerAccepted: false });
        expect(JSON.stringify(item)).not.toContain('PRIVACY');
        expect(yield* owner.stillOpen).toBe(true);
        expect(yield* world.handoff.currentness(issuanceRefOf(world))).toBe('CURRENT');
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );

  it.live.each(FLOWS.flatMap((flow) => (['source', 'privacy'] as const).map((change) => [flow, change] as const)))(
    '%s: a %s change after the content was released stops at the final gate, with the original Auth commit unchanged',
    ([flow, change]) =>
      Effect.gen(function* lateChange() {
        const { intentId, owner, secret, world } = yield* issued(flow);
        const { adapter, handoff } = configuredFor(world);
        const issuanceRef = issuanceRefOf(world);
        const authAskedAtRelease = { count: 0 };
        world.afterRelease.current = Effect.suspend(() => {
          authAskedAtRelease.count = world.authAsked.length;
          return change === 'source'
            ? world.handoff.settle({ issuanceRef, state: 'REVOKED' }).pipe(Effect.orDie)
            : world.withdrawBindings.pipe(Effect.orDie);
        });

        yield* world.step(handoff, intentId);

        expect(world.releaseAsked).toHaveLength(1);
        // the final reading asks Auth again after the release, not only Communications' own state
        expect(world.authAsked.length).toBeGreaterThan(authAskedAtRelease.count);
        expect(adapter.requests).toHaveLength(0);
        expect((yield* world.attemptRows).map(({ evidence, state }) => [state, evidence])).toEqual([
          ['NOT_ATTEMPTED', expect.objectContaining({ reason: 'CALL_NOT_AUTHORIZED', refusal: 'CURRENT_GATE' })],
        ]);
        // the redelivered evaluation records the owner's own stop, and still nothing is called
        world.afterRelease.current = Effect.void;
        const stopped = yield* world.step(handoff, intentId);
        assert(stopped.kind === 'STOPPED');
        expect(JSON.stringify(stopped.reasons)).toContain(
          change === 'source' ? 'SOURCE_REVOKED' : 'PRIVACY_NOT_ALLOWED',
        );
        expect(adapter.requests).toHaveLength(0);
        // Auth's own state: the account operation stays open and only a source change moved the issuance
        expect(yield* owner.stillOpen).toBe(true);
        expect(yield* world.handoff.currentness(issuanceRef)).toBe(change === 'source' ? 'REVOKED' : 'CURRENT');
        expect(owner.issued()).toEqual([secret]);
        expect(world.submissions).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );

  it.live.each(FLOWS)(
    '%s: a lost intake answer replays onto the same decision, changed content conflicts, and one request goes out',
    (flow) =>
      Effect.gen(function* lostIntakeAnswer() {
        const world = yield* authWorld({ mode: 'B' });
        world.lostAnswerSubject.current = true;
        const owner = yield* issue[flow](world);
        world.lostAnswerSubject.current = false;
        yield* world.relay;

        const [first] = world.submissions;
        assert.isDefined(first, 'the intake decided before its answer was lost');
        expect(world.submissions.map(({ submission }) => [submission.requestId, decisionIdOf(submission)])).toEqual(
          world.submissions.map(() => [first.submission.requestId, decisionIdOf(first.submission)]),
        );
        expect(world.submissions.length).toBeGreaterThan(1);
        expect(owner.issued()).toHaveLength(1);
        const changed = yield* world.submitter.submit({
          ...first.request,
          occurrence: { ...first.request.occurrence, validUntil: '2099-01-01T00:00:00.000Z' },
        });
        expect(changed.outcome).toBe('CONFLICT');

        const intents = yield* world.intentRows;
        expect(intents).toHaveLength(1);
        const { adapter, handoff } = configuredFor(world);
        expect((yield* world.step(handoff, intents[0]?.intentId ?? '')).kind).toBe('HANDED_OFF');
        yield* world.step(handoff, intents[0]?.intentId ?? '');
        expect(adapter.requests).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );

  it.live.each(FLOWS)(
    '%s: another Tenant, Legal Entity, account or flow reaches nothing of this issuance',
    (flow) =>
      Effect.gen(function* foreignScope() {
        const { intentId, world } = yield* issued(flow);
        const issuanceRef = issuanceRefOf(world);
        const other = yield* authWorld({ mode: 'B' });
        const foreignTenant = configuredFor(other);
        expect((yield* other.step(foreignTenant.handoff, intentId)).kind).toBe('SKIPPED');
        expect(foreignTenant.adapter.requests).toHaveLength(0);
        expect(other.releaseAsked).toHaveLength(0);
        const foreignReads = yield* historyReads(other);
        expect((yield* foreignReads.list()).items).toEqual([]);
        const hidden = foreignReads.detail(intentId).pipe(
          Effect.as(false),
          Effect.catchTag('ReadHandlerNotFound', () => Effect.succeed(true)),
        );
        expect(yield* hidden).toBe(true);

        const [first] = world.submissions;
        assert.isDefined(first);
        // the original contact is bound to no Legal Entity: claiming one is decided on its own and never sends
        const claimed = yield* world.submitter.submit({
          ...first.request,
          scope: { ...first.request.scope, legalEntityId: randomUUID() },
        });
        assert(claimed.outcome === 'DECIDED' && claimed.decision.kind === 'MESSAGE_INTENTS');
        expect(claimed.decision.intents.map(({ reason, status }) => [status, reason])).toEqual([
          ['SUPPRESSED', 'RECIPIENT_NOT_ELIGIBLE'],
        ]);
        const claimedLegalEntity = configuredFor(world);
        yield* world.step(claimedLegalEntity.handoff, claimed.decision.intents[0]?.intentId ?? '');
        expect(claimedLegalEntity.adapter.requests).toHaveLength(0);
        expect(world.releaseAsked).toHaveLength(0);

        const releasing = (recipientSubjectId: string, asked: PortalAuthEmailFlow) =>
          Effect.flip(
            world.handoff.release({
              flow: asked,
              issuanceRef,
              recipientSubjectId,
              slot: portalAuthOwnerRenderedSlotOf(asked),
            }),
          );
        expect(yield* releasing(FOREIGN_SUBJECT, flow)).toMatchObject({ reason: 'FOREIGN_RECIPIENT' });
        const subject = world.authAsked.find(
          ({ recipientSubjectId }) => recipientSubjectId !== undefined,
        )?.recipientSubjectId;
        const otherFlow = FLOWS.find((candidate) => candidate !== flow);
        assert(subject !== undefined && otherFlow !== undefined);
        expect(yield* releasing(subject, otherFlow)).toMatchObject({ reason: 'SLOT_NOT_DECLARED' });
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );
});
