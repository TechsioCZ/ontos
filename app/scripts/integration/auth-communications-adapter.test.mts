import { randomUUID } from 'node:crypto';

import {
  EnrollmentActionInvocationIdSchema,
  EnrollmentAttemptIdSchema,
  EnrollmentTenantIdSchema,
  PortalAuthIssuanceRefSchema,
  user,
} from '@app/commerce-customer-context/testing/portal-auth-communications';
import type { PortalAuthEmailFlow } from '@app/commerce-customer-context/testing/portal-auth-communications';
import { eq } from 'drizzle-orm';
import { Effect, Option, Redacted, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';
import { HttpClientError } from 'effect/http';

import {
  providerAnswering,
  resendAdapter,
  senderOf,
  sentText,
  variablesOf,
} from '../../verticals/communications/tests/support/resend-adapter-world.ts';
import type { ProviderSide } from '../../verticals/communications/tests/support/resend-adapter-world.ts';
import {
  captureLogs,
  expectNoSecretAnywhere,
  historyReads,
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
 * provider run exists, and no production path to a send exists yet.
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

/**
 * One real issuance of a flow, committed with its request and relayed once. `replayOwner` runs the owner operation that
 * issued it again (only enrollment has one: another reset or code request is a NEW issuance Auth itself decides on).
 * `stillOpen` reads Auth's own state: whether the account operation the message serves is still not done.
 */
const issue = {
  otp: Effect.fn('AuthAdapterE2E.otp')(function* otp(world: AuthWorld) {
    const realm = yield* makeOtpRealm(world);
    const challenge = yield* realm.pendingChallenge;
    const before = world.submissions.length;
    yield* Effect.promise(
      async () => await realm.auth.api.sendTwoFactorOTP({ body: { trustDevice: false }, headers: challenge.headers }),
    );
    // the provider may run the code callback in the background: relay until its committed request has been submitted
    for (let attempt = 0; attempt < POLL_LIMIT && world.submissions.length === before; attempt += 1) {
      yield* realm.realm.relay;
      if (world.submissions.length === before) {
        yield* Effect.sleep(POLL_MS);
      }
    }
    return {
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
    yield* Effect.promise(
      async () =>
        await realm.auth.api.requestPasswordReset({ body: { email: realm.email }, headers: headersOf(realm.ip) }),
    );
    yield* realm.relay;
    return {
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
          `ontos-attempt-${sent?.attemptId ?? ''}`,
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
      Effect.gen(function* accepted() {
        const { intentId, owner, secret, world } = yield* issued(flow);
        const adapter = resendAdapter(accepting());
        const handoff = { layer: adapter.deployed(variablesOf(senderOf(world.tenantId))) };
        const { lines, result } = yield* captureLogs(world.step(handoff, intentId));
        expect(result.kind).toBe('HANDED_OFF');

        const [attempt, ...moreAttempts] = yield* world.attemptRows;
        expect([attempt?.state, moreAttempts.length]).toEqual(['ACCEPTED', 0]);
        expect(adapter.requests.map(({ headers, method }) => [method, headers['idempotency-key']])).toEqual([
          ['POST', `ontos-attempt-${attempt?.attemptId ?? ''}`],
        ]);
        const body = sentOf(adapter);
        expect([body.to, body.from]).toEqual([[owner.email], 'no-reply@x.example.test']);
        // the pinned Czech revision of this flow, with Auth's own slot filled and none left open
        expect(body.subject).toBe(`${FICTIONAL_COPY} cs ${flow}`);
        for (const content of [body.text, body.html ?? body.text]) {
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

        // the secret, its link, the address, the password and the provider keys are in no row, history, request or log
        const link = /https?:\/\/\S+/u.exec(body.text)?.[0];
        if (flow !== 'otp') {
          assert.isDefined(link, 'the link flows send a link');
          expect(Option.getOrUndefined(tokenFromLink(link))).toBe(secret);
        }
        const found = yield* expectNoSecretAnywhere(
          world,
          [
            secret,
            ...(link === undefined ? [] : [link]),
            owner.email,
            PASSWORD,
            're_fictional_x',
            'fictional-digest-key-of-at-least-32-bytes',
          ],
          lines,
        );
        expect(found).toStrictEqual([]);
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );

  it.live.each(FLOWS)(
    '%s: a lost provider answer stays unknown through redelivery and replay, with one request and no new issuance',
    (flow) =>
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
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );

  it.live.each(FLOWS)(
    '%s: an issuance Auth revokes after a positive assessment reaches no provider and is not replaced',
    (flow) =>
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
        expect((yield* (yield* historyReads(world)).list()).items[0]?.headline.reasonCodes).toEqual(['SOURCE_REVOKED']);
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );

  it.live.each(FLOWS)(
    '%s: a secret the account owner already used reaches no provider, as Auth itself reads it',
    (flow) =>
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
        expect((yield* (yield* historyReads(world)).list()).items[0]?.headline.reasonCodes[0]).toBe('SOURCE_CONSUMED');
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );
});
