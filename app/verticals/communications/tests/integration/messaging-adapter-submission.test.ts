import { PROVIDER_SENDERS_VARIABLE } from '@app/messaging-adapter/configuration';
import { eq } from 'drizzle-orm';
import { Layer, DateTime, Deferred, Effect, Exit, Fiber, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpClientError } from 'effect/http';

import { deliveryAttemptBindings, deliveryAttemptCalls } from '../../src/database/schema.ts';
import {
  HandoffConfigurationUnavailable,
  requireRedeliveryWhenRetryDue,
} from '../../src/handoff/process-intent-handoff.ts';
import { ANSWER, around, BEGIN, deliveryAfter, diesBefore } from '../support/call-boundary-world.spec.ts';
import { diagnostics, leaksIn } from '../support/diagnostics.ts';
import { stepOver, decideOne, ingest, intentHistoryOf, targetOf } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import { attemptsOf, kindOf, observationsOf } from '../support/recovery-world.ts';
import { providerAnswering, resendAdapter, senderOf, sentText, variablesOf } from '../support/resend-adapter-world.ts';
import type { ProviderSide } from '../support/resend-adapter-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import { ORIGINAL_ADDRESS } from '../unit/support/recipient-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1638, #1641, #1643, #1649, #1650] The REAL pre-handoff step and the REAL Messaging Adapter on native PostgreSQL as the
 * runtime role, through the real scoped routines. The provider's HTTP side is a TEST DOUBLE that counts what reaches it; the
 * owners and the protected release are labelled doubles; every sender and credential is FICTIONAL. The composition of the
 * production worker is #1619 and is not shown here, and nothing here is evidence of Resend.
 */

const ACCOUNT_X = 'resend:account-x:production';
const ACCOUNT_Y = 'resend:account-y:production';

const setup = () => makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database)));

const bindingsOf = (world: World, intentId: string) =>
  world.read((tx) => tx.select().from(deliveryAttemptBindings).where(eq(deliveryAttemptBindings.intentId, intentId)));
const permitsOf = (world: World, intentId: string) =>
  world.read((tx) => tx.select().from(deliveryAttemptCalls).where(eq(deliveryAttemptCalls.intentId, intentId)));

const stored = (world: World, intentId: string) =>
  attemptsOf(world, intentId).pipe(Effect.map((rows) => rows.map(({ evidence, state }) => ({ evidence, state }))));

const EvidenceSchema = Schema.Struct({ providerRef: Schema.String });
type StoredEvidence = Effect.Success<ReturnType<typeof attemptsOf>>[number]['evidence'] | undefined;
const providerRefOf = (evidence: StoredEvidence) => Schema.decodeUnknownSync(EvidenceSchema)(evidence).providerRef;
const providersOf = (world: World, intentId: string) =>
  attemptsOf(world, intentId).pipe(Effect.map((rows) => rows.map(({ evidence }) => providerRefOf(evidence))));
const SentTagsSchema = Schema.fromJsonString(
  Schema.Struct({ tags: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) }),
);
const tagsSent = (adapter: ReturnType<typeof resendAdapter>) =>
  adapter.requests.map((request) => Schema.decodeUnknownSync(SentTagsSchema)(sentText(request)).tags);

/** One decided intent in a fresh Tenant with a provider double answering as the case says. */
const decidedWith = Effect.fn('MessagingAdapterTest.decided')(function* decided(provider: ProviderSide) {
  const world = yield* setup();
  const adapter = resendAdapter(provider);
  const { intentId, requestId } = yield* decideOne(world);
  return { adapter, intentId, requestId, world };
});

const lostConnection: ProviderSide = (request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ cause: 'connection reset', request }),
    }),
  );

/** What the store held at the very moment a request reached the provider. */
interface SeenByProvider {
  readonly keys: readonly (readonly string[])[];
  readonly permits: number;
  readonly sent: string | undefined;
}

const recordingStore =
  (world: World, intentId: string, seen: SeenByProvider[]): ProviderSide =>
  (request) =>
    Effect.gen(function* readStore() {
      const bindings = yield* bindingsOf(world, intentId);
      const permits = yield* permitsOf(world, intentId);
      seen.push({
        keys: bindings.map(({ idempotencyKey, providerKey }) => [idempotencyKey, providerKey]),
        permits: permits.length,
        sent: request.headers['idempotency-key'],
      });
      return Response.json({ id: 'provider-message-1' });
    }).pipe(Effect.orDie);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the binding is committed before the provider is asked (#1641 AC1, AC5)',
  (suite) => {
    suite.effect('the request finds its attempt bound and permitted, under the very key it carries', () =>
      Effect.gen(function* boundBeforeSend() {
        const world = yield* setup();
        const { intentId } = yield* decideOne(world);
        const seenByProvider: SeenByProvider[] = [];
        const adapter = resendAdapter(recordingStore(world, intentId, seenByProvider));
        const handoff = adapter.deployed(variablesOf(senderOf(world.tenantId)));

        expect(kindOf(yield* stepOver(world, handoff, intentId))).toBe('HANDED_OFF');
        const [attempt] = yield* attemptsOf(world, intentId);
        const key = `ontos-production-attempt-${attempt?.attemptId ?? ''}`;
        expect(seenByProvider).toStrictEqual([{ keys: [[key, ACCOUNT_X]], permits: 1, sent: key }]);
        expect(yield* stored(world, intentId)).toStrictEqual([
          {
            evidence: expect.objectContaining({
              kind: 'ACCEPTED',
              providerKey: ACCOUNT_X,
              providerRef: 'provider-message-1',
            }),
            state: 'ACCEPTED',
          },
        ]);

        const [binding] = yield* bindingsOf(world, intentId);
        expect(binding).toMatchObject({
          accountRef: 'account-x',
          configurationRef: 'sender-x-1',
          digestKeyRef: 'digest-1',
          environment: 'production',
        });
        expect(binding?.contentDigest).toMatch(/^hmac-sha256:[0-9a-f]{64}$/u);
        // references only: no credential, address or content
        const row = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(binding);
        expect(
          ['re_fictional', ORIGINAL_ADDRESS, 'no-reply@', 'FICTIONAL TEST COPY'].filter((value) => row.includes(value)),
        ).toStrictEqual([]);

        // the correlation a later event carries: exactly the attempt's own identities
        expect(tagsSent(adapter)).toStrictEqual([
          [
            { name: 'ontos_attempt', value: attempt?.attemptId },
            { name: 'ontos_intent', value: intentId },
            { name: 'ontos_tenant', value: world.tenantId },
          ],
        ]);

        // worked again after the answer: nothing is sent again
        yield* stepOver(world, handoff, intentId);
        expect(adapter.requests).toHaveLength(1);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a lost answer keeps the original account through every configuration change (#1641 AC2 AC3 AC4)',
  (suite) => {
    suite.effect('rotation, another account, no sender at all: no second request and the same binding', () =>
      Effect.gen(function* switched() {
        const { adapter, intentId, world } = yield* decidedWith(lostConnection);
        const before = adapter.deployed(variablesOf(senderOf(world.tenantId)));
        expect(kindOf(yield* stepOver(world, before, intentId))).toBe('HANDED_OFF');
        const bound = yield* bindingsOf(world, intentId);
        expect(bound.map(({ providerKey }) => providerKey)).toStrictEqual([ACCOUNT_X]);

        const later = [
          variablesOf(senderOf(world.tenantId, { apiKey: 're_fictional_x_rotated' })),
          variablesOf(senderOf(world.tenantId, { accountRef: 'account-y', apiKey: 're_fictional_y' })),
          variablesOf(senderOf(world.tenantId, { configurationRef: 'sender-x-2', from: 'other@x.example.test' })),
          variablesOf(),
          { ...variablesOf(), [PROVIDER_SENDERS_VARIABLE]: 'unreadable' },
          {},
        ];
        for (const variables of later) {
          expect(kindOf(yield* stepOver(world, adapter.deployed(variables), intentId))).toBe(
            'SKIPPED:RECONCILIATION_REQUIRED',
          );
        }
        expect(adapter.requests).toHaveLength(1);
        expect(yield* bindingsOf(world, intentId)).toStrictEqual(bound);
        expect(yield* stored(world, intentId)).toStrictEqual([
          { evidence: expect.objectContaining({ kind: 'INDETERMINATE', reason: 'transport' }), state: 'INDETERMINATE' },
        ]);

        // later evidence belongs to the account the attempt was bound to, whatever is configured today
        const [attempt] = yield* attemptsOf(world, intentId);
        const target = targetOf(world, intentId, attempt?.attemptId ?? '');
        const observedAt = yield* DateTime.now;
        const evidence = (key: string, providerKey: string) =>
          ingest(world, step22Double.acceptanceProven(target, { key, observedAt, providerKey }, 'PROVIDER_EVENT'));
        expect(yield* evidence('from-account-y', ACCOUNT_Y)).toBe('PROVIDER_MISMATCH');
        expect(yield* observationsOf(world, intentId)).toStrictEqual([]);
        expect(yield* evidence('from-account-x', ACCOUNT_X)).toBe('RECORDED');
        expect(adapter.requests).toHaveLength(1);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'one provider id in two accounts stays two submissions (#1641 AC3, #1650 AC4)',
  (suite) => {
    suite.effect('each attempt keeps its own account, and evidence of one never reaches the other', () =>
      Effect.gen(function* sameId() {
        const database = yield* makeRuntimeDatabase();
        const first = yield* intakeWorld(database);
        const second = yield* intakeWorld(database);
        const adapter = resendAdapter(providerAnswering(200, { id: 'shared-provider-id' }));
        const handoff = adapter.deployed(
          variablesOf(
            senderOf(first.tenantId),
            senderOf(second.tenantId, { accountRef: 'account-y', apiKey: 're_fictional_y' }),
          ),
        );
        const one = yield* decideOne(first);
        const other = yield* decideOne(second);
        yield* stepOver(first, handoff, one.intentId);
        yield* stepOver(second, handoff, other.intentId);

        expect(yield* providersOf(first, one.intentId)).toStrictEqual(['shared-provider-id']);
        expect(yield* providersOf(second, other.intentId)).toStrictEqual(['shared-provider-id']);
        expect((yield* bindingsOf(first, one.intentId)).map(({ providerKey }) => providerKey)).toStrictEqual([
          ACCOUNT_X,
        ]);
        expect((yield* bindingsOf(second, other.intentId)).map(({ providerKey }) => providerKey)).toStrictEqual([
          ACCOUNT_Y,
        ]);

        const [attempt] = yield* attemptsOf(second, other.intentId);
        const observedAt = yield* DateTime.now;
        expect(
          yield* ingest(
            second,
            step22Double.delivered(targetOf(second, other.intentId, attempt?.attemptId ?? ''), {
              key: 'delivered-by-x',
              observedAt,
              providerKey: ACCOUNT_X,
              providerRef: 'shared-provider-id',
            }),
          ),
        ).toBe('PROVIDER_MISMATCH');
        expect(yield* observationsOf(second, other.intentId)).toStrictEqual([]);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'two Tenants of one approved shared account (#1638 AC2)',
  (suite) => {
    suite.effect('each submission keeps its own Tenant, attempt, sender and key', () =>
      Effect.gen(function* shared() {
        const database = yield* makeRuntimeDatabase();
        const first = yield* intakeWorld(database);
        const second = yield* intakeWorld(database);
        const adapter = resendAdapter(providerAnswering(200, { id: 'provider-message-1' }));
        const handoff = adapter.deployed(
          variablesOf(
            senderOf(first.tenantId, { sharedAccount: true }),
            senderOf(second.tenantId, { from: 'no-reply@second.example.test', sharedAccount: true }),
          ),
        );
        const one = yield* decideOne(first);
        const other = yield* decideOne(second);
        yield* stepOver(first, handoff, one.intentId);
        yield* stepOver(second, handoff, other.intentId);

        expect(tagsSent(adapter).map((tags) => tags.slice(1).map(({ value }) => value))).toStrictEqual([
          [one.intentId, first.tenantId],
          [other.intentId, second.tenantId],
        ]);
        expect(new Set(adapter.requests.map((request) => request.headers['idempotency-key'])).size).toBe(2);
        expect(
          adapter.requests.map((request) => sentText(request).includes('no-reply@second.example.test')),
        ).toStrictEqual([false, true]);
        // each Tenant's rows hold its own binding only
        expect(yield* bindingsOf(first, other.intentId)).toStrictEqual([]);
        expect(yield* bindingsOf(second, one.intentId)).toStrictEqual([]);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'an id the safe reference cannot hold keeps the acceptance (#1650 AC1 AC2 AC5)',
  (suite) => {
    const ids = [
      ['256 characters', 'a'.repeat(256)],
      ['201 characters', 'a'.repeat(201)],
      ['an angle bracket message id', '<0102@example.com>'],
    ] as const;

    suite.effect.each(ids)('%s is stored accepted and never sent again', ([, id]) =>
      Effect.gen(function* longId() {
        const { adapter, intentId, requestId, world } = yield* decidedWith(providerAnswering(200, { id }));
        const handoff = adapter.deployed(variablesOf(senderOf(world.tenantId)));
        yield* stepOver(world, handoff, intentId);
        const [attempt] = yield* attemptsOf(world, intentId);
        expect(attempt?.state).toBe('ACCEPTED');
        expect(providerRefOf(attempt?.evidence)).toMatch(/^sha256:[0-9a-f]{64}$/u);
        expect((yield* intentHistoryOf(world, requestId)).history.summary.status).toBe('PROVIDER_ACCEPTED');

        // a restart, a rotation: the acceptance stands
        yield* stepOver(world, handoff, intentId);
        expect(adapter.requests).toHaveLength(1);

        // a later event naming the same raw id is correlated through the same mapping
        const observedAt = yield* DateTime.now;
        expect(
          yield* ingest(
            world,
            step22Double.delivered(targetOf(world, intentId, attempt?.attemptId ?? ''), {
              key: 'delivered',
              observedAt,
              providerKey: ACCOUNT_X,
              providerRef: providerRefOf(attempt?.evidence),
            }),
          ),
        ).toBe('RECORDED');
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'an answer that proves no refusal stays unknown (#1649 AC3 AC4)',
  (suite) => {
    const answers = [
      ['409 concurrent_idempotent_requests', 409, 'concurrent_idempotent_requests'],
      ['409 invalid_idempotent_request', 409, 'invalid_idempotent_request'],
      ['408', 408, 'request_timeout'],
      ['500', 500, 'application_error'],
    ] as const;

    suite.effect.each(answers)('%s: kept with its status, no new attempt, key or request', ([, status, name]) =>
      Effect.gen(function* unknown() {
        const { adapter, intentId, world } = yield* decidedWith(providerAnswering(status, { name }));
        const handoff = adapter.deployed(variablesOf(senderOf(world.tenantId)));
        yield* stepOver(world, handoff, intentId);
        expect(kindOf(yield* stepOver(world, handoff, intentId))).toBe('SKIPPED:RECONCILIATION_REQUIRED');
        expect(yield* stored(world, intentId)).toStrictEqual([
          {
            evidence: expect.objectContaining({
              kind: 'UNAVAILABLE',
              providerStatus: status,
              reason: 'provider_unavailable',
            }),
            state: 'UNAVAILABLE',
          },
        ]);
        expect(adapter.requests).toHaveLength(1);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'without a usable configuration no request is made (#1638 AC3)',
  (suite) => {
    suite.effect('a deployment without the sender variable: not attempted', () =>
      Effect.gen(function* noAdapter() {
        const { adapter, intentId, world } = yield* decidedWith(providerAnswering(200, { id: 'ref-1' }));
        expect(kindOf(yield* stepOver(world, adapter.deployed({}), intentId))).toBe('HANDED_OFF');
        expect(yield* stored(world, intentId)).toStrictEqual([
          {
            evidence: expect.objectContaining({ kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' }),
            state: 'NOT_ATTEMPTED',
          },
        ]);
        expect([adapter.requests, yield* bindingsOf(world, intentId)]).toStrictEqual([[], []]);
      }),
    );

    suite.effect('a broken one keeps the delivery, and once repaired exactly one request is made', () =>
      Effect.gen(function* repaired() {
        const { adapter, intentId, world } = yield* decidedWith(providerAnswering(200, { id: 'ref-1' }));
        const broken = adapter.deployed(variablesOf(senderOf('00000000-0000-4000-8000-0000000000ff')));
        const processing = yield* stepOver(world, broken, intentId);
        const redelivery = yield* Effect.result(requireRedeliveryWhenRetryDue(processing));
        expect(Result.getFailure(redelivery)).toStrictEqual(
          Option.some(new HandoffConfigurationUnavailable({ intentId })),
        );
        expect(yield* stored(world, intentId)).toStrictEqual([
          { evidence: expect.objectContaining({ kind: 'UNAVAILABLE', reason: 'configuration' }), state: 'UNAVAILABLE' },
        ]);
        expect(adapter.requests).toStrictEqual([]);

        const fixed = adapter.deployed(variablesOf(senderOf(world.tenantId)));
        expect(kindOf(yield* stepOver(world, fixed, intentId))).toBe('HANDED_OFF');
        expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toStrictEqual([
          'UNAVAILABLE',
          'ACCEPTED',
        ]);
        expect(adapter.requests).toHaveLength(1);
      }),
    );
  },
);

const overlappingScenario = Effect.gen(function* overlapping() {
  const WORKERS = 3;
  const world = yield* setup();
  const { intentId } = yield* decideOne(world);
  const allRead = yield* Deferred.make<null>();
  const inFlight = yield* Deferred.make<null>();
  const answer = yield* Deferred.make<null>();
  let read = 0;
  // the provider has the request and holds its answer until the test lets it go
  const adapter = resendAdapter(() =>
    Deferred.succeed(inFlight, null).pipe(
      Effect.andThen(Deferred.await(answer)),
      Effect.as(Response.json({ id: 'provider-message-1' })),
    ),
  );
  const variables = variablesOf(senderOf(world.tenantId));
  /** One worker with its own adapter. Its begin waits until every worker has read, then for `turn`. */
  const worker = (turn: Effect.Effect<null>) =>
    stepOver(
      world,
      adapter.deployed(variables),
      intentId,
      around(world, BEGIN, (transaction) =>
        Effect.suspend(() => {
          read += 1;
          return read === WORKERS ? Deferred.succeed(allRead, null) : Effect.succeed(false);
        }).pipe(Effect.andThen(Deferred.await(allRead)), Effect.andThen(turn), Effect.andThen(transaction)),
      ),
    ).pipe(Effect.exit);
  const first = yield* Effect.forkChild(worker(Effect.succeed(null)));
  const others = yield* Effect.forEach(
    Array.from({ length: WORKERS - 1 }),
    () => Effect.forkChild(worker(Deferred.await(inFlight))),
    { concurrency: 1 },
  );

  // the others end although the provider has not answered the first, and they did not call it
  const otherExits = yield* Effect.forEach(others, (fiber) => Fiber.join(fiber), { concurrency: 1 });
  expect([read, adapter.requests.length]).toStrictEqual([WORKERS, 1]);
  expect(otherExits.filter((exit) => Exit.isSuccess(exit) && exit.value.kind === 'HANDED_OFF')).toStrictEqual([]);
  expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toStrictEqual(['PREPARED']);
  yield* Deferred.succeed(answer, null);

  const firstExit = yield* Fiber.join(first);
  expect(Exit.isSuccess(firstExit) && firstExit.value.kind).toBe('HANDED_OFF');
  expect(adapter.requests).toHaveLength(1);
  expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toStrictEqual(['ACCEPTED']);
  expect(yield* bindingsOf(world, intentId)).toHaveLength(1);
  expect(yield* permitsOf(world, intentId)).toHaveLength(1);
});

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'two workers of one intent over the real adapter (#1679)',
  (suite) => {
    suite.effect(
      'all read it before any begins, and the others begin while the one call is in flight',
      () => overlappingScenario,
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a worker dies after the provider got the message, before the answer is stored (#1679)',
  (suite) => {
    suite.effect('a restart on another account sends nothing; the stored binding decides whose evidence counts', () =>
      Effect.gen(function* died() {
        const { adapter, intentId, requestId, world } = yield* decidedWith(
          providerAnswering(200, { id: 'provider-message-1' }),
        );
        const crashed = yield* Effect.exit(
          stepOver(world, adapter.deployed(variablesOf(senderOf(world.tenantId))), intentId, diesBefore(world, ANSWER)),
        );
        expect([Exit.isFailure(crashed), adapter.requests.length]).toStrictEqual([true, 1]);
        const bound = yield* bindingsOf(world, intentId);
        expect(bound.map(({ providerKey }) => providerKey)).toStrictEqual([ACCOUNT_X]);

        const restarted = adapter.deployed(
          variablesOf(senderOf(world.tenantId, { accountRef: 'account-y', apiKey: 're_fictional_y' })),
        );
        expect(kindOf(yield* stepOver(world, restarted, intentId))).toBe('PREPARED_CALL_UNRESOLVED');
        expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toStrictEqual(['PREPARED']);
        expect(yield* bindingsOf(world, intentId)).toStrictEqual(bound);

        const [attempt] = yield* attemptsOf(world, intentId);
        const target = targetOf(world, intentId, attempt?.attemptId ?? '');
        const observedAt = yield* DateTime.now;
        const evidence = (key: string, providerKey: string) =>
          ingest(world, step22Double.acceptanceProven(target, { key, observedAt, providerKey }, 'PROVIDER_EVENT'));
        expect(yield* evidence('from-account-y', ACCOUNT_Y)).toBe('PROVIDER_MISMATCH');
        expect(yield* evidence('from-account-x', ACCOUNT_X)).toBe('RECORDED');

        yield* stepOver(world, restarted, intentId);
        expect((yield* intentHistoryOf(world, requestId)).history.summary.status).toBe('PROVIDER_ACCEPTED');
        expect(yield* attemptsOf(world, intentId)).toHaveLength(1);
        expect(adapter.requests).toHaveLength(1);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'an invalid or revoked credential (#1679)',
  (suite) => {
    const answers = [
      [401, 'restricted_api_key'],
      [403, 'invalid_api_key'],
    ] as const;

    suite.effect.each(answers)(
      '%i %s: a typed refusal, nothing resent after the key is replaced, no key kept',
      ([status, name]) =>
        Effect.gen(function* refusedKey() {
          const { adapter, intentId, requestId, world } = yield* decidedWith(providerAnswering(status, { name }));
          const sink = diagnostics();
          const refused = yield* sink.capture(
            stepOver(world, adapter.deployed(variablesOf(senderOf(world.tenantId))), intentId),
          );
          // Core is told the delivery is done, so there is nothing a redrive could take up
          expect(yield* deliveryAfter(refused)).toBe('done');
          const replaced = adapter.deployed(
            variablesOf(senderOf(world.tenantId, { apiKey: 're_fictional_x_replaced' })),
          );
          yield* sink.capture(stepOver(world, replaced, intentId));

          expect(yield* stored(world, intentId)).toStrictEqual([
            { evidence: expect.objectContaining({ kind: 'REJECTED', reason: 'provider_rejected' }), state: 'REJECTED' },
          ]);
          expect((yield* intentHistoryOf(world, requestId)).history.summary.status).toBe('FAILED');
          expect(adapter.requests).toHaveLength(1);

          expect(sink.logs.join('\n')).toContain('PROVIDER_SUBMISSION_REFUSED');
          const rows = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
            yield* world.database.everyRowOf(world.tenantId, {
              schemas: ['communications'],
              tables: ['core.outbox_messages', 'core.outbox_deliveries'],
            }),
          );
          expect(
            leaksIn(['re_fictional_x', ORIGINAL_ADDRESS], [...sink.logs, ...sink.spans, ...sink.output, rows]),
          ).toStrictEqual([]);
        }),
    );
  },
);
