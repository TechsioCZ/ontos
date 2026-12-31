import { Context, DateTime, Effect, Layer, Option, Predicate, Ref, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ConfigurationVersionSchema, PublicationTargetIdSchema } from '../../../src/domain/identifiers.ts';
import { FeedStatePort } from '../../../src/feeds/configuration.ts';
import { OpaqueCursorSchema } from '../../../src/ports/outcomes.ts';
import { FeedStatePortDatabaseLive, FeedStateTenant } from '../../../src/refresh/feed-state.ts';
import { dueTargetsOf } from '../../../src/refresh/scheduler.ts';
import { intakeChangeSignals } from '../../../src/refresh/signals.ts';
import { inTenantTransaction } from '../../../src/refresh/tenant-transaction.ts';
import { makeLifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { testEvidence, testOwnerPorts } from '../../support/owner-ports.fixture.ts';
import { admit, buildRun, candidate, databaseOf, refreshCrypto } from '../../support/refresh-world.fixture.ts';
import { Count, uuid } from '../../support/schema-world.fixture.ts';
import { systemActionsOf } from '../../support/system-actions.fixture.ts';
import type { SystemCall } from '../../support/system-actions.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * What the refresh path reads besides the build (#1738, #1739, #1732): the change signals of Content, the scheduler's
 * own view of which targets are due, and the stored feed state. Owners are test implementations.
 */

const S = '"channel_publication"';

/** A page Content answers. */
const usable = <Value>(value: Value) =>
  Effect.succeed({ _tag: 'Usable' as const, evidence: testEvidence('CONTENT'), value });

const Position = Schema.Struct({ resume_cursors: Schema.Record(Schema.String, Schema.String) });
const positionOf = (world: LifecycleWorld, target: SeededTarget, owner = 'CONTENT') =>
  world
    .select(Position, `SELECT resume_cursors FROM ${S}.owner_position WHERE tenant_id = $1 AND owner = $2`, [
      target.tenantId,
      owner,
    ])
    .pipe(Effect.map(([row]) => row?.resume_cursors));

const signalCount = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(Count, `SELECT count(*)::int AS n FROM ${S}.change_signal WHERE tenant_id = $1`, [target.tenantId])
    .pipe(Effect.map(([row]) => row?.n));

it.layer(Layer.merge(refreshCrypto, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'brings the targets of a changed application forward once, keeps the read position and rebuilds when it is lost',
    () =>
      Effect.gen(function* signals() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        yield* admit(world, target);
        yield* buildRun(world, target, yield* candidate(true));

        const asked: (string | undefined)[] = [];
        let lost = false;
        const owners = testOwnerPorts({
          changes: {
            changesSince: ({ application, owner, scope }, position) => {
              if (owner !== 'CONTENT' || scope !== 'STOREFRONT') {
                return Effect.succeed({
                  _tag: 'Usable',
                  evidence: testEvidence(owner),
                  value: { resume: OpaqueCursorSchema.make(`${scope}-end`), signals: [] },
                });
              }
              asked.push(position);
              return Effect.succeed(
                lost
                  ? { _tag: 'SignalPositionLost', evidence: testEvidence('CONTENT') }
                  : {
                      _tag: 'Usable',
                      evidence: testEvidence('CONTENT'),
                      value: {
                        resume: OpaqueCursorSchema.make('cursor-1'),
                        signals: [
                          {
                            observedAt: DateTime.makeUnsafe('2026-12-11T10:00:00Z'),
                            owner: 'CONTENT',
                            position: OpaqueCursorSchema.make('change-1'),
                            scope: { _tag: 'ChangedApplication', application },
                          },
                        ],
                      },
                    },
              );
            },
          },
        });
        const inputs = yield* Layer.build(Layer.mergeAll(owners, databaseOf(world), systemActionsOf(world)));
        const takeIn = intakeChangeSignals(target.tenantId).pipe(Effect.provideContext(inputs));
        const due = inTenantTransaction(target.tenantId, dueTargetsOf).pipe(
          Effect.provideContext(inputs),
          Effect.map((found) => found.due.map(({ targetId }) => targetId)),
        );
        const notYetDue = world.run(
          `UPDATE ${S}.refresh_schedule SET next_due_at = now() + interval '1 day' WHERE target_id = $1`,
          [target.targetId],
        );

        expect(yield* due).toEqual([]);
        yield* takeIn;
        expect(yield* due).toEqual([target.targetId]);
        expect(yield* signalCount(world, target)).toBe(1);
        expect(yield* positionOf(world, target)).toEqual({
          'B2C:CHANNEL': 'CHANNEL-end',
          'B2C:STOREFRONT': 'cursor-1',
          'B2C:TENANT': 'TENANT-end',
        });

        // The same change read again is asked from the stored position and brings nothing forward.
        yield* notYetDue;
        yield* takeIn;
        expect(asked).toEqual([undefined, 'cursor-1']);
        expect(yield* due).toEqual([]);
        expect(yield* signalCount(world, target)).toBe(1);

        lost = true;
        yield* takeIn;
        expect(yield* due).toEqual([target.targetId]);
        expect(yield* positionOf(world, target)).toEqual({ 'B2C:CHANNEL': 'CHANNEL-end', 'B2C:TENANT': 'TENANT-end' });
      }),
    60_000,
  );

  suite.effect(
    'ends what was built before a refused feed once, catches up after an outage, and reads nothing without enrollment',
    () =>
      Effect.gen(function* unserved() {
        const world = yield* makeLifecycleWorld;
        const applicationId = yield* uuid;
        const tenantId = yield* uuid;
        const sitemap = yield* world.seedTarget('SITEMAP', tenantId, { applicationId });
        // A feed of the same application that rests on nothing of Content.
        const feed = yield* world.seedTarget('HEUREKA', tenantId, { applicationId });
        for (const target of [sitemap, feed]) {
          yield* admit(world, target);
        }

        let mode: 'ANSWERED' | 'REFUSED' | 'SILENT' = 'REFUSED';
        const owners = testOwnerPorts({
          changes: {
            changesSince: ({ owner, scope }) => {
              // Only Content is unserved here; every other owner answers its own feed.
              if (owner !== 'CONTENT') {
                return usable({ resume: OpaqueCursorSchema.make(`${owner}-${scope}`), signals: [] });
              }
              if (mode === 'REFUSED') {
                return Effect.succeed({
                  _tag: 'OwnerRefused',
                  evidence: testEvidence('CONTENT'),
                  reason: 'APPLICATION_RETIRED',
                });
              }
              return Effect.succeed(
                mode === 'SILENT'
                  ? { _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' }
                  : {
                      _tag: 'Usable',
                      evidence: testEvidence('CONTENT'),
                      value: { resume: OpaqueCursorSchema.make(`${scope}-end`), signals: [] },
                    },
              );
            },
          },
        });
        const calls = yield* Ref.make<readonly SystemCall[]>([]);
        const takeIn = Effect.fnUntraced(function* takeIn(refused: readonly string[] = []) {
          const inputs = yield* Layer.build(
            Layer.mergeAll(owners, databaseOf(world), systemActionsOf(world, { calls, refused })),
          );
          return yield* intakeChangeSignals(tenantId).pipe(Effect.provideContext(inputs));
        });
        const invalidationsOf = (target: SeededTarget) =>
          world
            .select(Count, `SELECT count(*)::int AS n FROM ${S}.invalidation WHERE target_id = $1`, [target.targetId])
            .pipe(Effect.map(([row]) => row?.n));
        const dueNow = (target: SeededTarget) =>
          world
            .select(
              Count,
              `SELECT count(*)::int AS n FROM ${S}.refresh_schedule WHERE target_id = $1 AND next_due_at <= now()`,
              [target.targetId],
            )
            .pipe(Effect.map(([row]) => row?.n === 1));
        const notYetDue = world.run(
          `UPDATE ${S}.refresh_schedule SET next_due_at = now() + interval '1 day' WHERE tenant_id = $1`,
          [tenantId],
        );

        const unenrolled = yield* takeIn(['commerce.channel-publication.signal-intake']).pipe(Effect.flip);
        expect(Predicate.isTagged(unenrolled, 'SystemActionUnavailable')).toBe(true);
        expect(yield* positionOf(world, sitemap)).toBeUndefined();

        yield* takeIn();
        yield* takeIn();
        expect((yield* Ref.get(calls)).map(({ action }) => action)).toEqual(['invalidate']);
        expect(yield* invalidationsOf(sitemap)).toBe(1);
        expect(yield* invalidationsOf(feed)).toBe(0);

        mode = 'ANSWERED';
        yield* notYetDue;
        yield* takeIn();
        expect(yield* dueNow(sitemap)).toBe(true);
        expect(yield* dueNow(feed)).toBe(false);

        mode = 'SILENT';
        yield* notYetDue;
        yield* takeIn();
        expect(yield* dueNow(sitemap)).toBe(true);
        yield* notYetDue;
        yield* takeIn();
        expect(yield* dueNow(sitemap)).toBe(false);

        mode = 'ANSWERED';
        yield* takeIn();
        expect(yield* dueNow(sitemap)).toBe(true);
        expect(yield* invalidationsOf(sitemap)).toBe(1);
      }),
    90_000,
  );

  suite.effect(
    'follows an empty page to the next one, and reads a page again when it was never applied',
    () =>
      Effect.gen(function* traversal() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        yield* admit(world, target);
        yield* buildRun(world, target, yield* candidate(true));

        const asked: (string | undefined)[] = [];
        const owners = testOwnerPorts({
          changes: {
            changesSince: ({ application, owner, scope }, position) => {
              if (owner !== 'CONTENT' || scope !== 'STOREFRONT') {
                return usable({ resume: OpaqueCursorSchema.make(`${scope}-end`), signals: [] });
              }
              asked.push(position);
              return position === undefined
                ? usable({ next: OpaqueCursorSchema.make('page-2'), signals: [] })
                : usable({
                    resume: OpaqueCursorSchema.make('end'),
                    signals: [
                      {
                        observedAt: DateTime.makeUnsafe('2026-12-11T10:00:00Z'),
                        owner: 'CONTENT' as const,
                        position: OpaqueCursorSchema.make('change-1'),
                        scope: { _tag: 'ChangedApplication' as const, application },
                      },
                    ],
                  });
            },
          },
        });
        const inputs = yield* Layer.build(Layer.mergeAll(owners, databaseOf(world), systemActionsOf(world)));
        const takeIn = intakeChangeSignals(target.tenantId).pipe(Effect.provideContext(inputs));
        const due = inTenantTransaction(target.tenantId, dueTargetsOf).pipe(
          Effect.provideContext(inputs),
          Effect.map((found) => found.due.map(({ targetId }) => targetId)),
        );
        const storefrontPosition = positionOf(world, target).pipe(Effect.map((cursors) => cursors?.['B2C:STOREFRONT']));

        // The process is lost after the second page was read and before anything of it was stored.
        yield* world.run(
          `CREATE FUNCTION ${S}.lose_the_page() RETURNS trigger LANGUAGE plpgsql
         AS $$ BEGIN RAISE EXCEPTION 'lost before the page was applied'; END $$`,
        );
        yield* world.run(
          `CREATE TRIGGER lose_the_page BEFORE INSERT ON ${S}.change_signal
         FOR EACH ROW EXECUTE FUNCTION ${S}.lose_the_page()`,
        );
        yield* takeIn;
        expect(asked).toEqual([undefined, 'page-2']);
        expect(yield* storefrontPosition).toBe('page-2');
        expect(yield* signalCount(world, target)).toBe(0);
        expect(yield* due).toEqual([]);

        yield* world.run(`DROP TRIGGER lose_the_page ON ${S}.change_signal`);
        yield* takeIn;
        expect(asked).toEqual([undefined, 'page-2', 'page-2']);
        expect(yield* storefrontPosition).toBe('end');
        expect(yield* signalCount(world, target)).toBe(1);
        expect(yield* due).toEqual([target.targetId]);
      }),
    60_000,
  );

  suite.effect(
    'takes in a Catalog change for the Tenant alone, from a position of its own',
    () =>
      Effect.gen(function* catalogChange() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('HEUREKA');
        yield* admit(world, target);
        yield* buildRun(world, target, yield* candidate(true));

        const asked: string[] = [];
        const owners = testOwnerPorts({
          changes: {
            changesSince: ({ application, owner, scope }) => {
              asked.push(`${owner}:${scope}`);
              const resume = OpaqueCursorSchema.make(`${owner}-${scope}`);
              return usable({
                resume,
                signals:
                  owner === 'CATALOG'
                    ? [
                        {
                          observedAt: DateTime.makeUnsafe('2026-12-11T10:00:00Z'),
                          owner,
                          position: resume,
                          scope: { _tag: 'ChangedApplication' as const, application },
                        },
                      ]
                    : [],
              });
            },
          },
        });
        yield* world.run(
          `UPDATE ${S}.refresh_schedule SET next_due_at = now() + interval '1 day' WHERE target_id = $1`,
          [target.targetId],
        );
        const inputs = yield* Layer.build(Layer.mergeAll(owners, databaseOf(world), systemActionsOf(world)));
        yield* intakeChangeSignals(target.tenantId).pipe(Effect.provideContext(inputs));

        expect(asked.filter((read) => read.startsWith('CATALOG:'))).toEqual(['CATALOG:TENANT']);
        expect(asked.filter((read) => read.startsWith('ASSORTMENT:'))).toEqual(['ASSORTMENT:TENANT']);
        expect(yield* positionOf(world, target, 'CATALOG')).toEqual({ 'B2C:TENANT': 'CATALOG-TENANT' });
        expect(yield* signalCount(world, target)).toBe(1);
        const due = yield* inTenantTransaction(target.tenantId, dueTargetsOf).pipe(Effect.provideContext(inputs));
        expect(due.due.map(({ targetId }) => targetId)).toEqual([target.targetId]);
      }),
    60_000,
  );

  suite.effect(
    'reads the stored feed state only for the stated Tenant, with the held keys of a namespace and outside it',
    () =>
      Effect.gen(function* feedState() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('GOOGLE_MERCHANT');
        const itemId = yield* uuid;
        yield* world.run(
          `INSERT INTO ${S}.publication_item (tenant_id, id, target_id, identity_key, kind) VALUES ($1, $2, $3, 'offer-a', 'OFFER')`,
          [target.tenantId, itemId, target.targetId],
        );
        // The database holds a key only in the namespace of the target's registration, which it derives itself.
        const [key] = yield* world.select(
          Schema.Struct({ namespace: Schema.String }),
          `INSERT INTO ${S}.recipient_offer_key (tenant_id, target_id, item_id, namespace, external_id)
         SELECT $1, $2, $3, ${S}.canonical_key(ARRAY[account_key, 'cs', coalesce(feed_label, '')]), 'SKU-1' FROM ${S}.recipient_registration_claim WHERE target_id = $2
         RETURNING namespace`,
          [target.tenantId, target.targetId, itemId],
        );
        const namespace = key?.namespace ?? '';
        const port = Context.get(
          yield* Layer.build(FeedStatePortDatabaseLive.pipe(Layer.provide(databaseOf(world)))),
          FeedStatePort,
        );
        const stated = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
          Effect.provideService(effect, FeedStateTenant, Option.some(target.tenantId));

        const targetId = PublicationTargetIdSchema.make(target.targetId);
        const held = [{ externalId: 'SKU-1', identityKey: 'offer-a', targetId: target.targetId }];
        expect(yield* stated(port.heldOfferKeys(namespace))).toEqual(held);
        expect(yield* stated(port.heldOfferKeys('another-namespace'))).toEqual([]);
        expect(yield* stated(port.heldOfferKeysOutside(targetId, namespace))).toEqual([]);
        expect(yield* stated(port.heldOfferKeysOutside(targetId, 'another-namespace'))).toEqual(held);
        const configuration = yield* stated(port.configuration(targetId, ConfigurationVersionSchema.make(1)));
        expect(configuration.registration.targetCountry).toBe('CZ');
        const missing = yield* Effect.flip(stated(port.configuration(targetId, ConfigurationVersionSchema.make(2))));
        expect(Predicate.isTagged(missing, 'FeedStateRefused')).toBe(true);

        const unstated = yield* Effect.flip(port.heldOfferKeys(namespace));
        expect(unstated).toMatchObject({ cause: 'STATE_UNAVAILABLE' });
      }),
    60_000,
  );

  suite.effect(
    'stops what was built before the address owner lost the read position, or Assortment changed a rule (#1738, #1741)',
    () =>
      Effect.gen(function* lostAddresses() {
        const world = yield* makeLifecycleWorld;
        const target = yield* world.seedTarget('SITEMAP');
        yield* admit(world, target);
        const built = yield* candidate(true);
        yield* buildRun(world, target, { ...built, evidence: [...built.evidence, testEvidence('ASSORTMENT')] });

        const owners = testOwnerPorts({
          changes: {
            changesSince: ({ application, owner, scope }) => {
              if (owner === 'STOREFRONT_ADDRESSES') {
                return Effect.succeed({ _tag: 'SignalPositionLost' as const, evidence: testEvidence(owner) });
              }
              // Assortment states that its rules changed, and names no item.
              const signals =
                owner === 'ASSORTMENT'
                  ? [
                      {
                        observedAt: DateTime.makeUnsafe('2026-12-11T10:00:00Z'),
                        owner,
                        position: OpaqueCursorSchema.make('generation-2'),
                        scope: { _tag: 'ChangedApplication' as const, application },
                      },
                    ]
                  : [];
              return usable({ resume: OpaqueCursorSchema.make(`${owner}-${scope}`), signals });
            },
          },
        });
        const calls = yield* Ref.make<readonly SystemCall[]>([]);
        yield* intakeChangeSignals(target.tenantId).pipe(
          Effect.provideContext(
            yield* Layer.build(Layer.mergeAll(owners, databaseOf(world), systemActionsOf(world, { calls }))),
          ),
        );

        expect((yield* Ref.get(calls)).map(({ action }) => action)).toEqual(['invalidate', 'invalidate']);
        const ended = yield* world.select(
          Schema.Struct({ owner: Schema.String }),
          `SELECT owner FROM ${S}.invalidation WHERE target_id = $1 ORDER BY owner`,
          [target.targetId],
        );
        expect(ended.map(({ owner }) => owner)).toEqual(['ASSORTMENT', 'STOREFRONT_ADDRESSES']);
      }),
    60_000,
  );
});
