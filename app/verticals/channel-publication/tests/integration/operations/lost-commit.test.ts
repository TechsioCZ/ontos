import { randomUUID } from 'node:crypto';

import { ActionRuntime, DATABASE_POOLS, loadDatabaseConnectionPair } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Effect, Exit, Layer, Predicate, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CreateTargetPayloadSchema } from '../../../shared/operator-contracts.ts';
import { activateFeedAction } from '../../../src/actions/activate-feed.action.ts';
import { createTargetAction } from '../../../src/actions/create-target.action.ts';
import { deactivateFeedAction } from '../../../src/actions/deactivate-feed.action.ts';
import { withdrawals } from '../../../src/database/schema.ts';
import { ActivationEpochSchema } from '../../../src/domain/identifiers.ts';
import { channelPublicationRegistration } from '../../../vertical.registration.ts';
import { feedContextPayload, operatorOwners } from '../../support/operator-owners.fixture.ts';

/*
 * A withdrawal whose commit was not acknowledged, and one whose transaction was rolled back, on Core's production Action
 * runtime over native PostgreSQL (#1743): the actual outcome is established by the same request before anything else
 * happens, and Core's audit and invocation rows state it once. The access gate is scripted to allow and the owners
 * are test ones; permissions are proved at the HTTP and SpiceDB seam.
 */

const MODULE_KEY = 'commerce.channel-publication';
const DEACTIVATE = `${MODULE_KEY}.deactivate-feed`;

const transport = (idempotencyKey: string) => ({ correlationId: 'lost-commit-tests', idempotencyKey });

/** One Tenant with an activated feed, created and activated through the registered Actions. */
const activatedFeed = Effect.fnUntraced(function* activatedFeed() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      adminConnectionString: Redacted.make(connections.admin.connectionString),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: 'a'.repeat(64),
      moduleKeys: [MODULE_KEY],
      ownerRegistration: channelPublicationRegistration,
      runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );
  const admin = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const layer = Layer.merge(fixture.layer, operatorOwners);

  const feed = yield* feedContextPayload.pipe(
    Effect.flatMap((context) =>
      Schema.encodeUnknownEffect(CreateTargetPayloadSchema)({
        ...context,
        displayName: 'Heureka CZ',
        registration: { accountKey: fixture.tenantId, sourceKey: 'eshop-feed', targetCountry: 'CZ' },
      }),
    ),
  );
  const { targetId } = yield* ActionRuntime.pipe(
    Effect.flatMap((runtime) =>
      runtime.runAction({
        payload: feed,
        principal: fixture.manager,
        registration: createTargetAction,
        savedReply: 'answer',
        transport: transport(randomUUID()),
      }),
    ),
    Effect.provide(layer),
  );
  yield* ActionRuntime.pipe(
    Effect.flatMap((runtime) =>
      runtime.runAction({
        payload: { expectedActivationEpoch: ActivationEpochSchema.make(0), output: 'HEUREKA', targetId },
        principal: fixture.manager,
        registration: activateFeedAction,
        savedReply: 'answer',
        transport: transport(randomUUID()),
      }),
    ),
    Effect.provide(layer),
  );

  const deactivate = (idempotencyKey: string) =>
    ActionRuntime.pipe(
      Effect.flatMap((runtime) =>
        runtime.runAction({
          payload: { expectedActivationEpoch: ActivationEpochSchema.make(1), output: 'HEUREKA', targetId },
          principal: fixture.manager,
          registration: deactivateFeedAction,
          savedReply: 'answer',
          transport: transport(idempotencyKey),
        }),
      ),
      Effect.provide(layer),
    );

  /** What the withdrawal left: the publication rows, and Core's invocations and audit of the Action. */
  const effects = Effect.gen(function* effectsOfWithdrawal() {
    const { audits, invocations } = yield* fixture.evidence(admin.executor);
    const deactivations = invocations.filter(({ actionKey }) => actionKey === DEACTIVATE);
    const ids = new Set(deactivations.map(({ actionInvocationId }) => actionInvocationId));
    const stored = yield* admin.executor
      .select({ targetId: withdrawals.targetId })
      .from(withdrawals)
      .where(eq(withdrawals.targetId, targetId));
    return {
      invocations: deactivations.map(({ principalId, status }) => ({ principalId, status })),
      successAudits: audits.filter(
        ({ actionInvocationId, outcome }) =>
          actionInvocationId !== null && ids.has(actionInvocationId) && outcome === 'succeeded',
      ).length,
      withdrawals: stored.length,
    };
  });
  return { deactivate, effects, fixture, principalId: fixture.manager.principalId, targetId };
});

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it.layer(services, { excludeTestServices: true })(
  'acceptance #1743: a withdrawal whose outcome is unknown',
  (suite) => {
    suite.effect(
      'a commit that is not acknowledged is established by the same request, with one effect and one audit',
      () =>
        Effect.scoped(
          Effect.gen(function* lostAcknowledgement() {
            const { deactivate, effects, fixture, principalId } = yield* activatedFeed();
            const key = randomUUID();
            fixture.faultNextTransaction('lost-ack');
            const lost = yield* deactivate(key).pipe(Effect.flip);
            expect(Predicate.isTagged(lost, 'ActionCommitIndeterminate')).toBe(true);

            // The same request answers what happened; it does not withdraw again.
            const established = yield* deactivate(key);
            expect(established.outcome).toBe('WITHDRAWN');
            const once = yield* effects;
            expect(once).toEqual({
              invocations: [{ principalId, status: 'succeeded' }],
              successAudits: 1,
              withdrawals: 1,
            });
            expect(yield* deactivate(key)).toEqual(established);
            expect(yield* effects).toEqual(once);
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a withdrawal rolled back before its commit leaves nothing, and the same request then acts once',
      () =>
        Effect.scoped(
          Effect.gen(function* rolledBack() {
            const { deactivate, effects, fixture } = yield* activatedFeed();
            const key = randomUUID();
            fixture.faultNextTransaction('rollback');
            yield* deactivate(key).pipe(Effect.flip);
            expect((yield* effects).withdrawals).toBe(0);
            expect((yield* effects).successAudits).toBe(0);

            expect((yield* deactivate(key)).outcome).toBe('WITHDRAWN');
            expect(yield* effects).toMatchObject({ successAudits: 1, withdrawals: 1 });
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'the same request sent twice at once has one effect',
      () =>
        Effect.scoped(
          Effect.gen(function* twiceAtOnce() {
            const { deactivate, effects } = yield* activatedFeed();
            const key = randomUUID();
            const answers = yield* Effect.all([deactivate(key), deactivate(key)].map(Effect.exit), {
              concurrency: 2,
            });
            expect(answers.some((answer) => Exit.isSuccess(answer))).toBe(true);
            expect(yield* effects).toMatchObject({ successAudits: 1, withdrawals: 1 });
          }),
        ),
      { timeout: 90_000 },
    );
  },
);
