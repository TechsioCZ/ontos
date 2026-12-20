import { createHash, randomUUID } from 'node:crypto';

import { NodeServices } from '@effect/platform-node';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  Config,
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Ref,
  Schedule,
  Schema,
} from 'effect';
import { expect, it } from 'effect-rstest';

import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import {
  applicationCompositionAuthority,
  applicationCompositionDurableWork,
} from '../../packages/core-runtime/src/db/schema.ts';
import { ActiveApplicationCompositionSnapshotSchema } from '../../packages/core-runtime/src/modules/active-application-composition.ts';
import {
  ApplicationCompositionAuthorityError,
  lockApplicationCompositionAuthority,
} from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { canonicalizeApplicationComposition } from '../../packages/core-runtime/src/modules/application-composition.ts';
import { moduleReleaseAssetWorkerName } from '../../packages/core-runtime/src/http/module-release-identity.ts';
import {
  ApplicationCompositionAuthorityAdminDatabaseLive,
  publishApplicationCompositionAuthoritySnapshot,
  runApplicationCompositionMigration,
} from '../application-composition-authority-publication.mts';
import { publicationBackend, PUBLICATION_LOCK_KEY } from '../application-composition-publication-backend.mts';
import { ApplicationCompositionLegacyOwnersLive } from '../application-composition-legacy-owners.mts';
import { CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS } from '../../packages/core-runtime/src/outbox/core-system-subscriptions.ts';

const nativeLegacyOwners = Layer.unwrap(
  Effect.gen(function* nativeLegacyPublicationEvidence() {
    const filesystem = yield* FileSystem.FileSystem;
    const directory = yield* filesystem.makeTempDirectoryScoped({ prefix: 'ontos-lane15-evidence-' });
    yield* filesystem.chmod(directory, 0o700);
    const adminUrl = yield* Config.String('DATABASE_ADMIN_URL');
    const runtimeUrl = yield* Config.String('DATABASE_URL');
    return ApplicationCompositionLegacyOwnersLive.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            DATABASE_ADMIN_URL: adminUrl,
            DATABASE_URL: runtimeUrl,
            ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY: directory,
          }),
        ),
      ),
    );
  }),
).pipe(Layer.provide(NodeServices.layer));

// Run with the existing root integration project against an otherwise empty, migrated parity DB.
// This proves the publication protocol, not an owner effect or the deployable recovery host.
// The owner-local companion owns those journal/provider assertions. No private owner imports here.
const owner = 'lane15.lifecycle';
// Every authority transition re-observes retired executables; one Zerops app host retires none.
const retiredExecutablesAbsent = Effect.void;

it.live('lane15 preserves the fence across cancellation, seal failure, retry and replacement publication', () =>
  Effect.scoped(
    Effect.gen(function* publicationCrashBoundaries() {
      const database = yield* CoreDatabase;
      // Refuse to replace or clean up somebody else's authority.
      expect(yield* database.executor.select().from(applicationCompositionAuthority)).toEqual([]);
      const originalRevision = createHash('sha256').update(randomUUID()).digest('hex');
      const seededAt = yield* DateTime.now;
      const workId = `lane15:${randomUUID()}`;
      const deniedWorkId = `lane15:${randomUUID()}`;
      yield* Effect.addFinalizer(() =>
        database.executor
          .delete(applicationCompositionAuthority)
          .where(eq(applicationCompositionAuthority.revision, originalRevision))
          .pipe(Effect.timeout('5 seconds'), Effect.orDie),
      );
      yield* database.executor.insert(applicationCompositionAuthority).values({
        authorityKey: 'active',
        durableWorkAdmission: 'open',
        phase: 'active',
        revision: originalRevision,
        subscriptionsJson: [],
        validUntil: DateTime.toDateUtc(DateTime.add(seededAt, { milliseconds: 3_600_000 })),
      });
      yield* Effect.addFinalizer(() =>
        database.executor
          .delete(applicationCompositionDurableWork)
          .where(inArray(applicationCompositionDurableWork.workId, [workId, deniedWorkId]))
          .pipe(Effect.timeout('5 seconds'), Effect.orDie),
      );
      const track = (id: string, outstanding: boolean) =>
        database.executor.execute(
          sql`select core.track_application_composition_durable_work(${owner}, ${originalRevision}, ${id}, ${outstanding})`,
          'objects',
        );
      const authority = database.executor.select().from(applicationCompositionAuthority);
      yield* track(workId, true);
      const migrationCalls = yield* Ref.make(0);
      const migration = Ref.update(migrationCalls, (calls) => calls + 1);
      const blocked = yield* runApplicationCompositionMigration(
        migration,
        retiredExecutablesAbsent,
        CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
      ).pipe(Effect.forkChild);
      yield* authority.pipe(
        Effect.repeat({
          schedule: Schedule.spaced('10 millis'),
          until: (rows) => rows[0]?.durableWorkAdmission === 'closed',
        }),
        Effect.timeout('5 seconds'),
      );
      expect(yield* Ref.get(migrationCalls)).toBe(0);
      expect((yield* authority)[0]).toMatchObject({
        durableWorkAdmission: 'closed',
        phase: 'active',
        revision: originalRevision,
      });
      // Negative control: a fresh obligation cannot enter after closure.
      expect(Exit.isFailure(yield* track(deniedWorkId, true).pipe(Effect.exit))).toBe(true);
      expect(
        yield* database.executor
          .select()
          .from(applicationCompositionDurableWork)
          .where(eq(applicationCompositionDurableWork.workId, deniedWorkId)),
      ).toEqual([]);
      yield* Fiber.interrupt(blocked).pipe(Effect.timeout('20 seconds'));
      // Cancellation never counts an unresolved obligation as settled. It does give the release that keeps serving its
      // durable admission back: an interrupted publication returns its authority to active with admission open.
      expect(yield* Ref.get(migrationCalls)).toBe(0);
      expect((yield* authority)[0]).toMatchObject({ durableWorkAdmission: 'open', phase: 'active' });
      expect(
        yield* database.executor
          .select()
          .from(applicationCompositionDurableWork)
          .where(eq(applicationCompositionDurableWork.workId, workId)),
      ).toHaveLength(1);

      // Positive control for the marker contract only. This is not a fabricated owner readback.
      yield* track(workId, false);
      // The first observation precedes enter-draining; the next precedes seal. Neither
      // runs inside a fence transaction. A retry already in draining only observes at seal.
      const pausePublisher = (observation: number, afterSeal = migration) =>
        Effect.gen(function* pauseAtCommittedFence() {
          const reached = yield* Deferred.make<{ pid: number; started: string }>();
          const proceed = yield* Deferred.make<boolean>();
          let calls = 0;
          const observe = Effect.gen(function* observePublisher() {
            calls += 1;
            if (calls !== observation) {
              return;
            }
            const { connection } = yield* publicationBackend;
            const [identity] = yield* connection.executeValues(
              'select pid, backend_start::text from pg_stat_activity where pid = pg_backend_pid()',
              [],
            );
            const [pid, started] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Int, Schema.String]))(
              identity,
            );
            yield* Deferred.succeed(reached, { pid, started });
            yield* Deferred.await(proceed);
          });
          const fiber = yield* runApplicationCompositionMigration(
            afterSeal,
            observe,
            CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
          ).pipe(Effect.exit, Effect.forkChild);
          const holder = yield* Deferred.await(reached).pipe(Effect.timeout('5 seconds'));
          return { fiber, holder, proceed };
        });
      const loseSocket = (holder: { pid: number; started: string }, phase: 'active' | 'draining') =>
        Effect.gen(function* terminateOnlyReservedPublisher() {
          const fence = { durableWorkAdmission: 'closed', phase, revision: originalRevision };
          expect((yield* authority)[0]).toMatchObject(fence);
          const key = sql.raw(PUBLICATION_LOCK_KEY);
          const result = yield* database.executor.execute<{ terminated: boolean }>(
            sql`
            select pg_terminate_backend(a.pid, 2000) as terminated
            from pg_stat_activity a
            where a.pid = ${holder.pid} and a.pid <> pg_backend_pid()
              and a.backend_start = ${holder.started}::timestamptz
              and a.datname = current_database() and a.usename = current_user
              and exists (select 1 from pg_locks l where l.pid = a.pid
                and l.locktype = 'advisory' and l.granted and l.mode = 'ExclusiveLock' and l.objsubid = 1
                and l.classid::bigint = ((${key} >> 32) & 4294967295)
                and l.objid::bigint = (${key} & 4294967295))`,
            'objects',
          );
          expect(result).toEqual([{ terminated: true }]);
          expect((yield* authority)[0]).toMatchObject(fence);
        });
      const closed = yield* pausePublisher(1);
      yield* loseSocket(closed.holder, 'active');
      const drained = yield* pausePublisher(2);
      yield* loseSocket(drained.holder, 'draining');
      // A legitimate retry owns the lock and can abandon its drain on cancellation.
      const retry = yield* pausePublisher(1);
      expect((yield* authority)[0]).toMatchObject({ durableWorkAdmission: 'closed', phase: 'draining' });
      yield* Fiber.interrupt(retry.fiber).pipe(Effect.timeout('5 seconds'));
      expect((yield* authority)[0]).toMatchObject({
        durableWorkAdmission: 'open',
        phase: 'active',
        revision: originalRevision,
      });
      const enteredAfterSeal = yield* Deferred.make<boolean>();
      const redrain = yield* pausePublisher(
        2,
        Deferred.succeed(enteredAfterSeal, true).pipe(Effect.andThen(Effect.never)),
      );
      const interrupted = redrain.fiber;
      yield* Fiber.interrupt(drained.fiber).pipe(Effect.timeout('5 seconds'));
      expect((yield* authority)[0]).toMatchObject({
        durableWorkAdmission: 'closed',
        phase: 'draining',
        revision: originalRevision,
      });
      expect(yield* Ref.get(migrationCalls)).toBe(0);
      yield* Deferred.succeed(redrain.proceed, true);
      yield* Deferred.await(enteredAfterSeal).pipe(Effect.timeout('5 seconds'));
      expect((yield* authority)[0]).toMatchObject({
        durableWorkAdmission: 'closed',
        phase: 'sealed',
        revision: originalRevision,
      });
      yield* Fiber.interrupt(interrupted).pipe(Effect.timeout('3 seconds'));
      expect((yield* authority)[0]?.phase).toBe('sealed');
      const injectedFailure = new ApplicationCompositionAuthorityError({
        code: 'application_composition_authority_unavailable',
        reason: 'lane15 failure after seal before completion',
      });
      expect(
        yield* runApplicationCompositionMigration(
          Effect.fail(injectedFailure),
          retiredExecutablesAbsent,
          CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
        ).pipe(Effect.flip),
      ).toBe(injectedFailure);
      expect((yield* authority)[0]?.phase).toBe('sealed');
      // This retry also proves both interrupted invocations released the publication lock.
      yield* runApplicationCompositionMigration(
        migration,
        retiredExecutablesAbsent,
        CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
      ).pipe(Effect.timeout('5 seconds'));
      expect(yield* Ref.get(migrationCalls)).toBe(1);
      expect((yield* authority)[0]).toMatchObject({ durableWorkAdmission: 'closed', phase: 'migrated' });
      expect(
        Exit.isFailure(
          yield* runApplicationCompositionMigration(
            migration,
            retiredExecutablesAbsent,
            CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
          ).pipe(Effect.exit),
        ),
      ).toBe(true);
      expect(yield* Ref.get(migrationCalls)).toBe(1);

      const assetWorker = yield* moduleReleaseAssetWorkerName('shell-super-app', 'lane15-lifecycle-build');
      const composition = {
        modules: [],
        revision: '0'.repeat(64),
        schemaVersion: '2',
        shell: {
          contributionAbi: { id: 'ontos.shell-contributions', version: '1' },
          coreCapabilities: [{ id: 'lane15.lifecycle', version: '1' }],
          deployment: { appId: 'shell-super-app', buildMarker: 'lane15-lifecycle-build' },
          federationManifest: {
            sha256: 'a'.repeat(64),
            url: `https://${assetWorker}.publication-test.workers.dev/mf-manifest.json`,
          },
          runtimeContract: {
            sha256: 'b'.repeat(64),
            url: `https://${assetWorker}.publication-test.workers.dev/.well-known/ontos-shell-runtime.json`,
          },
          sharedSingletons: [],
        },
      } as const;
      const now = yield* DateTime.now;
      const replacement = yield* Schema.decodeEffect(ActiveApplicationCompositionSnapshotSchema)({
        composition: {
          ...composition,
          revision: createHash('sha256').update(canonicalizeApplicationComposition(composition)).digest('hex'),
        },
        observedAt: DateTime.formatIso(now),
        validUntil: DateTime.formatIso(DateTime.add(now, { milliseconds: 7_200_000 })),
      });
      yield* Effect.addFinalizer(() =>
        database.executor
          .delete(applicationCompositionAuthority)
          .where(eq(applicationCompositionAuthority.revision, replacement.composition.revision))
          .pipe(Effect.timeout('5 seconds'), Effect.orDie),
      );
      const pointerCalls = yield* Ref.make(0);
      yield* publishApplicationCompositionAuthoritySnapshot(
        replacement,
        Ref.update(pointerCalls, (calls) => calls + 1),
        retiredExecutablesAbsent,
      ).pipe(Effect.timeout('5 seconds'));
      yield* Fiber.interrupt(closed.fiber).pipe(Effect.timeout('5 seconds'));
      expect(yield* Ref.get(pointerCalls)).toBe(1);
      expect((yield* authority)[0]).toMatchObject({
        durableWorkAdmission: 'open',
        phase: 'active',
        revision: replacement.composition.revision,
      });
      const retiredWrite = yield* database.executor
        .transaction((transaction) => lockApplicationCompositionAuthority(transaction, originalRevision, 'write'))
        .pipe(Effect.exit);
      expect(Exit.isFailure(retiredWrite)).toBe(true);
      yield* database.executor.transaction((transaction) =>
        lockApplicationCompositionAuthority(transaction, replacement.composition.revision, 'write'),
      );
    }).pipe(Effect.timeout('25 seconds')),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(ApplicationCompositionAuthorityAdminDatabaseLive, nativeLegacyOwners, NodeServices.layer),
    ),
  ),
);
