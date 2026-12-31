import { fileURLToPath } from 'node:url';

import { ActionRuntime, loadDatabaseConnectionPair } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, FileSystem, Layer, Redacted, Schema } from 'effect';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { makeChannelPublicationApiRuntime } from '../../../api/index.ts';
import { CreateTargetPayloadSchema } from '../../../shared/operator-contracts.ts';
import { activateFeedAction } from '../../../src/actions/activate-feed.action.ts';
import { createTargetAction } from '../../../src/actions/create-target.action.ts';
import { deactivateFeedAction } from '../../../src/actions/deactivate-feed.action.ts';
import { ActivationEpochSchema } from '../../../src/domain/identifiers.ts';
import { channelPublicationSystemWorkloads } from '../../../src/refresh/system-workloads.ts';
import { channelPublicationRegistration } from '../../../vertical.registration.ts';
import { documentPath, serve } from '../../support/acceptance-world.fixture.ts';
import { mountChannelPublication } from '../../support/operator-http.fixture.ts';
import { feedContextPayload, operatorOwners, testPublicKeyOf } from '../../support/operator-owners.fixture.ts';
import { polled } from '../../support/real-time.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { matchAnnounced, WORKER_PRICE } from '../../support/worker-process.fixture.ts';
import type { WorkerStop } from '../../support/worker-process.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * Acceptance of #1741 and #1747 for the D27 layer, with a process that is really killed (SIGKILL): an activation
 * announces its build through Core's Outbox, a separate Outbox Worker host claims it, stops at one point and is killed,
 * and a second host is given the same delivery again by Core. The claim's lease is moved into the past to stand for the
 * time it takes to lapse. Core's Action runtime, Outbox, PostgreSQL and SpiceDB are real; the owners are test ones and
 * the serving boundary is the test-owned one, so this is not a deployment with several replicas and not an integrated
 * PASS.
 */

const MODULE_KEY = 'commerce.channel-publication';
const PACKAGE = fileURLToPath(new URL('../../../', import.meta.url));

type Mounted = Effect.Success<ReturnType<typeof mountChannelPublication>>;

const Counted = Schema.Array(
  Schema.Struct({
    attemptRows: Schema.Int,
    attempts: Schema.Int,
    deliveries: Schema.Int,
    issuances: Schema.Int,
    running: Schema.Int,
    unfinished: Schema.Int,
  }),
);

/** What Core's Outbox and the publication state say of the Tenant's builds. */
const stateOf = (mounted: Mounted, tenantId: string) =>
  mounted.administrator
    .unsafe(
      `WITH built AS (
         SELECT delivery.outbox_delivery_id, delivery.status, delivery.attempts_count FROM core.outbox_deliveries AS delivery
           JOIN core.outbox_messages AS message ON message.outbox_message_id = delivery.outbox_message_id
          WHERE message.tenant_id = $1 AND delivery.worker_key = 'commerce.channel-publication.build-revision')
       SELECT (SELECT coalesce(max(attempts_count), 0) FROM built)::int AS attempts,
              (SELECT count(*) FROM core.outbox_attempts JOIN built USING (outbox_delivery_id))::int AS "attemptRows",
              (SELECT count(*) FROM built)::int AS deliveries,
              (SELECT count(*) FROM channel_publication.issuance WHERE tenant_id = $1)::int AS issuances,
              (SELECT count(*) FROM channel_publication.generation_attempt
                WHERE tenant_id = $1 AND state = 'RUNNING')::int AS running,
              (SELECT count(*) FROM built WHERE status IN ('pending', 'processing'))::int AS unfinished`,
      [tenantId],
    )
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Counted)),
      Effect.map(
        (rows) => rows[0] ?? { attemptRows: 0, attempts: 0, deliveries: 0, issuances: 0, running: 0, unfinished: 0 },
      ),
      Effect.orDie,
    );

/** The system Principals and bindings of the Tenant, so a recovery that made a new one would show. */
const identitiesOf = (mounted: Mounted, tenantId: string) =>
  mounted.administrator`
    SELECT principal.principal_id::text AS principal, binding.binding_id::text AS binding, binding.status
      FROM core.principals AS principal
      LEFT JOIN core.access_workload_bindings AS binding
        ON binding.tenant_id = principal.tenant_id AND binding.principal_id = principal.principal_id
     WHERE principal.tenant_id = ${tenantId} AND principal.kind = 'system'
     ORDER BY 1, 2
  `.pipe(Effect.orDie);

/** Lets the lease of the Tenant's claimed deliveries lapse. */
const lapseClaims = (mounted: Mounted, tenantId: string) =>
  mounted.administrator`
    UPDATE core.outbox_deliveries AS delivery SET claim_expires_at = now() - interval '1 second'
      FROM core.outbox_messages AS message
     WHERE message.outbox_message_id = delivery.outbox_message_id AND message.tenant_id = ${tenantId}
       AND delivery.status = 'processing'
  `.pipe(Effect.asVoid, Effect.orDie);

/** The one file the second process runs. Resolved as a module, so a rename breaks here and not in the child. */
const WORKER_ENTRY = fileURLToPath(import.meta.resolve('../../support/worker-process.entry.ts'));

/** One worker host in a process of its own, ended with its scope if the test did not end it. */
const startWorker = Effect.fnUntraced(function* startWorker(tenantId: string, marker: string, stop?: WorkerStop) {
  // The runner over the one entry of the worker process, which the package's own test patterns do not match.
  return yield* ChildProcess.make(
    process.execPath,
    [
      `${PACKAGE}node_modules/@rstest/core/bin/rstest.js`,
      'run',
      '--project',
      'integration',
      '--include',
      WORKER_ENTRY,
      '--testTimeout',
      '600000',
    ],
    {
      cwd: PACKAGE,
      env: {
        D27_WORKER_MARKER: marker,
        D27_WORKER_STOP: stop ?? '',
        D27_WORKER_TENANT: tenantId,
        OUTBOX_WORKER_POLL_INTERVAL_MS: '100',
      },
      extendEnv: true,
      stderr: 'inherit',
      stdout: 'inherit',
    },
  );
});

const kill = (worker: Effect.Success<ReturnType<typeof startWorker>>) =>
  worker.kill({ killSignal: 'SIGKILL' }).pipe(Effect.andThen(Effect.exit(worker.exitCode)), Effect.asVoid);

/** A Tenant with its system workloads enrolled and one feed that was just activated, so its build is announced. */
const activatedFeed = Effect.fnUntraced(function* activatedFeed(mounted: Mounted) {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      adminConnectionString: Redacted.make(connections.admin.connectionString),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: mounted.compositionRevision,
      moduleKeys: [MODULE_KEY],
      ownerRegistration: channelPublicationRegistration,
      runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );
  const { manager, tenantId } = fixture;
  for (const { jobKey } of channelPublicationSystemWorkloads) {
    const principalId = yield* uuid;
    yield* mounted.administrator`INSERT INTO core.principals
      (principal_id, tenant_id, kind, display_name, status, system_workload_key)
      VALUES (${principalId}, ${tenantId}, 'system', ${jobKey}, 'active', ${jobKey})`;
    yield* mounted.administrator`INSERT INTO core.access_workload_bindings
      (binding_id, incarnation, principal_id, tenant_id, status, workload_key)
      VALUES (${yield* uuid}, ${yield* uuid}, ${principalId}, ${tenantId}, 'active', ${jobKey})`;
  }
  const actions = yield* Layer.build(Layer.merge(fixture.layer, operatorOwners));
  const runtime = Context.get(actions, ActionRuntime);
  const transport = uuid.pipe(Effect.map((key) => ({ correlationId: 'killed-worker-tests', idempotencyKey: key })));
  const feed = yield* feedContextPayload.pipe(
    Effect.flatMap((context) =>
      Schema.encodeUnknownEffect(CreateTargetPayloadSchema)({
        ...context,
        displayName: 'Heureka CZ',
        registration: { accountKey: tenantId, sourceKey: 'eshop-feed', targetCountry: 'CZ' },
      }),
    ),
  );
  const created = yield* transport.pipe(
    Effect.flatMap((sent) =>
      runtime.runAction({
        payload: feed,
        principal: manager,
        registration: createTargetAction,
        savedReply: 'answer',
        transport: sent,
      }),
    ),
    Effect.provideContext(actions),
  );
  const { targetId } = created;
  yield* transport.pipe(
    Effect.flatMap((sent) =>
      runtime.runAction({
        payload: { expectedActivationEpoch: ActivationEpochSchema.make(0), output: 'HEUREKA', targetId },
        principal: manager,
        registration: activateFeedAction,
        savedReply: 'answer',
        transport: sent,
      }),
    ),
    Effect.provideContext(actions),
  );
  const withdraw = transport.pipe(
    Effect.flatMap((sent) =>
      runtime.runAction({
        payload: { expectedActivationEpoch: ActivationEpochSchema.make(1), output: 'HEUREKA', targetId },
        principal: manager,
        registration: deactivateFeedAction,
        savedReply: 'answer',
        transport: sent,
      }),
    ),
    Effect.provideContext(actions),
  );
  yield* matchAnnounced(mounted.compositionRevision);
  const target = {
    output: 'HEUREKA',
    publicKey: testPublicKeyOf(tenantId, targetId),
    targetId,
    tenantId,
  } satisfies SeededTarget;
  return { target, withdraw };
});

/** The mounted composition both processes read, and the serving boundary over it. */
const deployment = Effect.fnUntraced(function* deployment() {
  const mounted = yield* mountChannelPublication(makeChannelPublicationApiRuntime);
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const runtime = Context.get(
    yield* Layer.build(
      PgClient.layer({ url: Redacted.make(connections.runtime.connectionString) }).pipe(
        Layer.provide(Reactivity.layer),
      ),
    ),
    PgClient.PgClient,
  );
  const { download } = yield* serve({ runtime });
  const filesystem = yield* FileSystem.FileSystem;
  const directory = yield* filesystem.makeTempDirectoryScoped({ prefix: 'd27-worker-' });
  /** Starts a host that stops at the named point of this target, waits until it is there and kills it. */
  const killAt = Effect.fnUntraced(function* killAt(target: SeededTarget, stop: WorkerStop) {
    const marker = `${directory}/${target.targetId}-${stop}`;
    const worker = yield* startWorker(target.tenantId, marker, stop);
    yield* polled(filesystem.exists(marker), (reached) => reached, 90);
    yield* kill(worker);
  });
  /** Starts a host that goes on to the end, waits for the answer and kills it. */
  const recoverUntil = Effect.fnUntraced(function* recoverUntil(
    target: SeededTarget,
    holds: (state: Effect.Success<ReturnType<typeof stateOf>>) => boolean,
  ) {
    yield* lapseClaims(mounted, target.tenantId);
    const worker = yield* startWorker(target.tenantId, `${directory}/${target.targetId}-recovery`);
    yield* polled(stateOf(mounted, target.tenantId), holds, 90);
    yield* kill(worker);
  });
  return { download, killAt, mounted, recoverUntil };
});

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })(
  'acceptance #1741 and #1747: a killed Outbox Worker',
  (suite) => {
    suite.effect(
      'the same delivery given to a second process ends with one issuance and one served output',
      () =>
        Effect.gen(function* killedAtEachPoint() {
          const { download, killAt, mounted, recoverUntil } = yield* deployment();
          const points = [
            { issuedWhenKilled: 0, stop: 'BUILD' },
            { issuedWhenKilled: 0, stop: 'BEFORE_ISSUE' },
            { issuedWhenKilled: 1, stop: 'AFTER_ISSUE' },
          ] as const;
          for (const { issuedWhenKilled, stop } of points) {
            const { target } = yield* activatedFeed(mounted);
            yield* killAt(target, stop);
            const lost = yield* stateOf(mounted, target.tenantId);
            // The activation itself announced one build; the killed process still holds its claim.
            expect({ ...lost, stop }).toEqual({
              attemptRows: 1,
              attempts: 1,
              deliveries: 1,
              issuances: issuedWhenKilled,
              running: issuedWhenKilled === 0 && stop === 'BUILD' ? 1 : 0,
              stop,
              unfinished: 1,
            });
            expect((yield* download(documentPath(target))).status).toBe(issuedWhenKilled === 0 ? 503 : 200);

            yield* recoverUntil(target, (state) => state.unfinished === 0);
            expect({ ...(yield* stateOf(mounted, target.tenantId)), stop }).toEqual({
              attemptRows: 2,
              attempts: 1,
              deliveries: 1,
              issuances: 1,
              running: 0,
              stop,
              unfinished: 0,
            });
            const served = yield* download(documentPath(target));
            expect(served.status).toBe(200);
            expect(served.text).toContain(`<PRICE_VAT>${WORKER_PRICE}</PRICE_VAT>`);
          }
        }),
      { timeout: 240_000 },
    );

    suite.effect(
      'a recovery whose bindings were revoked, or whose feed was withdrawn, publishes nothing and makes no identity',
      () =>
        Effect.gen(function* recoveryRefused() {
          const { download, killAt, mounted, recoverUntil } = yield* deployment();

          const revoked = yield* activatedFeed(mounted);
          yield* killAt(revoked.target, 'BUILD');
          yield* mounted.administrator`UPDATE core.access_workload_bindings
            SET status = 'revoked', revoked_at = now() WHERE tenant_id = ${revoked.target.tenantId}`;
          const identities = yield* identitiesOf(mounted, revoked.target.tenantId);
          yield* recoverUntil(
            revoked.target,
            (state) => state.attemptRows > state.deliveries && state.attempts === 1 && state.unfinished === 0,
          );
          expect((yield* stateOf(mounted, revoked.target.tenantId)).issuances).toBe(0);
          expect((yield* download(documentPath(revoked.target))).status).toBe(503);
          expect(yield* identitiesOf(mounted, revoked.target.tenantId)).toEqual(identities);

          const withdrawn = yield* activatedFeed(mounted);
          yield* killAt(withdrawn.target, 'BUILD');
          expect((yield* withdrawn.withdraw).outcome).toBe('WITHDRAWN');
          yield* matchAnnounced(mounted.compositionRevision);
          yield* recoverUntil(
            withdrawn.target,
            (state) => state.attemptRows > state.deliveries && state.attempts === 1 && state.unfinished === 0,
          );
          expect((yield* stateOf(mounted, withdrawn.target.tenantId)).issuances).toBe(0);
          expect((yield* download(documentPath(withdrawn.target))).status).toBe(404);
        }),
      { timeout: 240_000 },
    );
  },
);
