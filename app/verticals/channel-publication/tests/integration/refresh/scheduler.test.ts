import {
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionUnavailableError,
  OntosModuleDeploymentContractSchema,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import {
  compositionFixtureContentDigest,
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
  sealApplicationCompositionFixture,
} from '@app/core-runtime/testing/module-contract';
import { ConfigProvider, Effect, Layer, Option, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { OwnerAdmission } from '../../../src/refresh/owner-admission.ts';
import type { OwnerAdmissionRun } from '../../../src/refresh/owner-admission.ts';
import { schedulerTick } from '../../../src/refresh/scheduler.ts';
import { SystemActionUnavailable } from '../../../src/refresh/system-action-errors.ts';
import { makeLifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { testOwnerPorts } from '../../support/owner-ports.fixture.ts';
import { holdText, noRestoreHold, restoreHoldOf } from '../../support/restore-hold.fixture.ts';
import type { RestoreHoldLayer } from '../../support/restore-hold.fixture.ts';
import {
  admit,
  buildRun,
  candidate,
  databaseOf,
  intentsOf,
  refreshCrypto,
} from '../../support/refresh-world.fixture.ts';
import { Count, uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { systemActionsOf } from '../../support/system-actions.fixture.ts';
import type { SystemCall } from '../../support/system-actions.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * The scheduler's own loop body (#1738) against PostgreSQL: whom it runs the admission Action for, and when it runs
 * nothing. The owners are test implementations and the Action runs as its handler, without Core's gate.
 */

const BUILD = 'build-under-test';
const crypto = Layer.merge(refreshCrypto, SecureRandom.layerWebCrypto);

/** An approved composition holding this module at `BUILD`, sealed like a published one. */
const snapshot = Effect.gen(function* approvedSnapshot() {
  const fixture = yield* makeApplicationCompositionSnapshotFixture(['channel-publication'], BUILD);
  const contract = yield* Schema.decodeEffect(OntosModuleDeploymentContractSchema)(
    makeModuleContractFixture({
      appId: 'channel-publication',
      buildMarker: BUILD,
      moduleId: 'commerce.channel-publication',
    }),
  );
  const contractDocument = yield* Schema.encodeEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(
    contract,
  );
  const sha256 = compositionFixtureContentDigest(contractDocument);
  const composition = sealApplicationCompositionFixture({
    ...fixture.composition,
    modules: fixture.composition.modules.map((module) => ({
      ...module,
      contract: { ...module.contract, sha256 },
      contractDocument,
      moduleId: 'commerce.channel-publication',
      publicContract: { ...module.publicContract, id: 'commerce.channel-publication', sha256 },
    })),
  });
  return { ...fixture, composition } satisfies ActiveApplicationCompositionSnapshot;
});

const authority = Layer.effect(
  ActiveApplicationCompositionService,
  Effect.gen(function* authority() {
    const services = yield* Effect.context<Layer.Success<typeof crypto>>();
    return makeActiveApplicationCompositionService(
      snapshot.pipe(
        Effect.mapError(
          (cause) => new ActiveApplicationCompositionUnavailableError({ cause, reason: 'Fake authority' }),
        ),
        Effect.provideContext(services),
      ),
    );
  }),
);

const tick = Effect.fnUntraced(function* tick(
  world: LifecycleWorld,
  calls: Ref.Ref<readonly SystemCall[]>,
  config: Readonly<Record<string, string>>,
  {
    buildMarker = BUILD,
    refused = [],
    restoreHold = noRestoreHold,
  }: {
    readonly buildMarker?: string;
    readonly refused?: readonly string[];
    readonly restoreHold?: RestoreHoldLayer;
  } = {},
) {
  const inputs = yield* Layer.build(
    Layer.mergeAll(
      databaseOf(world),
      testOwnerPorts(),
      systemActionsOf(world, { calls, refused }),
      ConfigProvider.layer(ConfigProvider.fromUnknown(config)),
      restoreHold,
    ),
  );
  return yield* schedulerTick({ appId: 'channel-publication', buildMarker }).pipe(Effect.provideContext(inputs));
});

it.layer(Layer.merge(authority.pipe(Layer.provideMerge(crypto)), standInDatabaseClock), { excludeTestServices: true })(
  (suite) => {
    suite.effect(
      'admits every due target of a named, enrolled Tenant through the Action, and none while it is held',
      () =>
        Effect.gen(function* scheduling() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          // A Tenant the deployment does not name is never scheduled.
          yield* world.seedTarget('SITEMAP');
          const calls = yield* Ref.make<readonly SystemCall[]>([]);
          const tenants = { ONTOS_CHANNEL_PUBLICATION_SCHEDULER_TENANTS: `["${target.tenantId}"]` };

          expect(yield* tick(world, calls, {})).toBe('NOT_CONFIGURED');
          expect(yield* tick(world, calls, tenants, { buildMarker: 'another-build' })).toBe('RELEASE_NOT_APPROVED');
          // A Tenant held for a restore admits nothing: the entry that names it, the entry of every Tenant, and a key that
          // cannot be read exactly. The lifted entry of the Tenant is no hold at all, and its reference does not matter here.
          for (const text of [holdText(target.tenantId), '[{"tenantId":"*"}]', 'not json']) {
            expect(yield* tick(world, calls, tenants, { restoreHold: restoreHoldOf(text) })).toBe('TICKED');
            expect(yield* Ref.get(calls)).toEqual([]);
          }
          // A removed scheduler enrollment admits nothing either.
          expect(
            yield* tick(world, calls, tenants, { refused: ['commerce.channel-publication.refresh-scheduler'] }),
          ).toBe('TICKED');
          expect(yield* Ref.get(calls)).toEqual([]);

          expect(
            yield* tick(world, calls, tenants, {
              restoreHold: restoreHoldOf(`[{"tenantId":"${target.tenantId}","reconciliationRef":"CHG-2201"}]`),
            }),
          ).toBe('TICKED');
          const admissions = yield* Ref.get(calls);
          expect(admissions.map(({ action }) => action)).toEqual(['admit']);
          expect(admissions[0]?.idempotencyKey).toMatch(
            new RegExp(`^channel-publication\\.refresh:${target.targetId}:bootstrap:1:\\d+$`, 'u'),
          );
          expect((yield* intentsOf(world, target)).map(({ state }) => state)).toEqual(['REQUESTED']);
        }),
      90_000,
    );

    suite.effect(
      'has the integration admit one signal check per application and Channel where owners answer only a delivery',
      () =>
        Effect.gen(function* signalChecks() {
          const world = yield* makeLifecycleWorld;
          const applicationId = yield* uuid;
          const tenantId = yield* uuid;
          const sitemap = yield* world.seedTarget('SITEMAP', tenantId, { applicationId });
          const feed = yield* world.seedTarget('HEUREKA', tenantId, { applicationId });
          const calls = yield* Ref.make<readonly SystemCall[]>([]);
          const admitted = yield* Ref.make<readonly (OwnerAdmissionRun & { readonly targetId: string })[]>([]);
          const owners = Option.some({
            admit: (run: OwnerAdmissionRun, targetId: string) =>
              Ref.update(admitted, (runs) => [...runs, { ...run, targetId }]),
          });

          yield* tick(world, calls, {
            ONTOS_CHANNEL_PUBLICATION_SCHEDULER_TENANTS: `["${tenantId}"]`,
          }).pipe(Effect.provideService(OwnerAdmission, owners));

          const runs = yield* Ref.get(admitted);
          const checks = runs.filter(({ signalsOnly }) => signalsOnly === true);
          // One check speaks for both targets of the application and Channel; the builds are admitted as before.
          expect(checks).toHaveLength(1);
          const [check] = checks;
          expect([sitemap.targetId, feed.targetId]).toContain(check?.targetId);
          expect(check?.idempotencyKey).toMatch(
            new RegExp(`^channel-publication\\.signals:${check?.targetId}:\\d+$`, 'u'),
          );
          expect(runs.filter(({ signalsOnly }) => signalsOnly !== true)).toHaveLength(2);
          // The scheduler itself asked no owner: nothing of a feed was read or marked.
          const positions = yield* world.select(
            Count,
            `SELECT count(*)::int AS n FROM "channel_publication".owner_position WHERE tenant_id = $1`,
            [tenantId],
          );
          expect(positions[0]?.n).toBe(0);
        }),
      90_000,
    );

    suite.effect(
      'lets the next target of the application and Channel speak when a signal check is not admitted',
      () =>
        Effect.gen(function* nextSpeaker() {
          const world = yield* makeLifecycleWorld;
          const applicationId = yield* uuid;
          const tenantId = yield* uuid;
          const sitemap = yield* world.seedTarget('SITEMAP', tenantId, { applicationId });
          const feed = yield* world.seedTarget('HEUREKA', tenantId, { applicationId });
          const calls = yield* Ref.make<readonly SystemCall[]>([]);
          const checked = yield* Ref.make<readonly string[]>([]);
          const owners = Option.some({
            admit: Effect.fn('SchedulerTest.admit')(function* refuseTheFirst(run: OwnerAdmissionRun, targetId: string) {
              if (run.signalsOnly !== true) {
                return yield* Effect.void;
              }
              const asked = yield* Ref.updateAndGet(checked, (ids) => [...ids, targetId]);
              return yield* asked.length === 1
                ? Effect.fail(
                    new SystemActionUnavailable({
                      failure: 'AdmissionRefused',
                      refused: true,
                      workload: 'commerce.channel-publication.owner-reads',
                    }),
                  )
                : Effect.void;
            }),
          });

          yield* tick(world, calls, {
            ONTOS_CHANNEL_PUBLICATION_SCHEDULER_TENANTS: `["${tenantId}"]`,
          }).pipe(Effect.provideService(OwnerAdmission, owners));

          expect(yield* Ref.get(checked)).toEqual([sitemap.targetId, feed.targetId].toSorted());
        }),
      90_000,
    );

    /** The integration is refused every admission: its key was rotated away or its binding is gone. */
    const refusedIntegration = Option.some({
      admit: () =>
        Effect.fail(
          new SystemActionUnavailable({
            failure: 'IntegrationCredentialMissing',
            refused: true,
            workload: 'commerce.channel-publication.owner-reads',
          }),
        ),
    });

    /** A published sitemap; `bounded` states an owner bound one hour ahead on what it was built from. */
    const published = Effect.fn('SchedulerTest.published')(function* published(
      world: LifecycleWorld,
      bounded: boolean,
    ) {
      const target = yield* world.seedTarget('SITEMAP');
      yield* admit(world, target);
      expect((yield* buildRun(world, target, yield* candidate(bounded))).outcome).toBe('ISSUED');
      return target;
    });

    const Invalidation = Schema.Struct({ reason: Schema.String });
    const invalidationsOf = (world: LifecycleWorld, target: SeededTarget) =>
      world.select(Invalidation, `SELECT reason FROM "channel_publication".invalidation WHERE target_id = $1`, [
        target.targetId,
      ]);

    /** One tick for the Tenant of the target, `age` after it became due. */
    const unadmittedTick = Effect.fn('SchedulerTest.unadmitted')(function* unadmittedTick(
      world: LifecycleWorld,
      target: SeededTarget,
      age: string,
    ) {
      yield* world.run(
        `UPDATE "channel_publication".refresh_schedule SET next_due_at = now() - $2::interval WHERE target_id = $1`,
        [target.targetId, age],
      );
      yield* tick(world, yield* Ref.make<readonly SystemCall[]>([]), {
        ONTOS_CHANNEL_PUBLICATION_SCHEDULER_TENANTS: `["${target.tenantId}"]`,
      }).pipe(Effect.provideService(OwnerAdmission, refusedIntegration));
    });

    suite.effect(
      'stops issuing an unbounded revision whose refresh has long not been admitted, and keeps a bounded one',
      () =>
        Effect.gen(function* unadmitted() {
          const world = yield* makeLifecycleWorld;
          const unbounded = yield* published(world, false);

          // Just due: one refused admission is not yet a refresh that cannot happen.
          yield* unadmittedTick(world, unbounded, '1 minute');
          expect(yield* invalidationsOf(world, unbounded)).toEqual([]);

          yield* unadmittedTick(world, unbounded, '1 hour');
          yield* unadmittedTick(world, unbounded, '1 hour');
          expect(yield* invalidationsOf(world, unbounded)).toEqual([{ reason: 'REVALIDATION' }]);

          const bounded = yield* published(world, true);
          yield* unadmittedTick(world, bounded, '1 hour');
          expect(yield* invalidationsOf(world, bounded)).toEqual([]);
        }),
      90_000,
    );
  },
);
