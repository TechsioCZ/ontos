import { eq, inArray, sql } from 'drizzle-orm';
import { NodeCrypto } from '@effect/platform-node';
import { Config, DateTime, Deferred, Effect, Exit, Fiber, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { parseDatabaseConnectionPair } from '../../src/db/config.ts';
import {
  applicationCompositionAuthority,
  applicationCompositionDurableWork,
  domainEvents,
  outboxDeliveries,
  outboxMessages,
  tenants,
} from '../../src/db/schema.ts';
import type { CoreTransaction } from '../../src/db/types.ts';
import {
  ApplicationCompositionAuthorityError,
  closeApplicationCompositionDurableAdmission,
  drainApplicationCompositionAuthority,
  isApplicationCompositionWorkDrained,
  isApplicationCompositionDurableWorkDrained,
  lockApplicationCompositionAuthority,
  lockApplicationCompositionPublication,
  markApplicationCompositionMigrationComplete,
  publishApplicationCompositionAuthority,
  resealMigratedApplicationCompositionAuthority,
  resumeApplicationCompositionDurableAdmission,
  sealApplicationCompositionAuthority,
} from '../../src/modules/application-composition-authority.ts';
import { publishTestApplicationCompositionAuthority } from '../../src/testing/owner-evidence.ts';
import { CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS } from '../../src/outbox/core-system-subscriptions.ts';
import {
  freshOutboxWorkerCompositionSnapshot,
  makeOutboxWorkerComposition,
} from '../support/outbox-worker-composition.ts';

const fixture = (drain = true) =>
  Effect.gen(function* sealFixture() {
    // Integration runs supply explicit disposable database endpoints, never workspace dotenv.
    const configuration = yield* Config.all({
      DATABASE_ADMIN_URL: Config.String('DATABASE_ADMIN_URL'),
      DATABASE_URL: Config.String('DATABASE_URL'),
    }).pipe(Effect.flatMap(parseDatabaseConnectionPair));
    const { executor: database } = yield* makeCoreDatabase(configuration.runtime, DATABASE_POOLS.ownerRequest);
    const { executor: adminDatabase } = yield* makeCoreDatabase(configuration.admin, DATABASE_POOLS.operator);
    const crypto = yield* SecureRandom.SecureRandom;
    const tenantId = yield* crypto.uuidV4();
    const domainEventId = yield* crypto.uuidV4();
    const messageId = yield* crypto.uuidV4();
    const workId = yield* crypto.uuidV4();
    const rejectedWorkId = yield* crypto.uuidV4();
    const composition = makeOutboxWorkerComposition();
    const snapshot = yield* freshOutboxWorkerCompositionSnapshot(composition);
    yield* Effect.acquireRelease(Effect.void, () =>
      Effect.gen(function* cleanSealFixture() {
        yield* adminDatabase.delete(outboxDeliveries).where(eq(outboxDeliveries.outboxMessageId, messageId));
        yield* adminDatabase.delete(outboxMessages).where(eq(outboxMessages.outboxMessageId, messageId));
        yield* adminDatabase.delete(domainEvents).where(eq(domainEvents.domainEventId, domainEventId));
        yield* adminDatabase.delete(tenants).where(eq(tenants.tenantId, tenantId));
        yield* adminDatabase
          .delete(applicationCompositionDurableWork)
          .where(inArray(applicationCompositionDurableWork.workId, [workId, rejectedWorkId]));
        yield* adminDatabase
          .delete(applicationCompositionAuthority)
          .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
      }).pipe(Effect.orDie),
    );
    yield* publishTestApplicationCompositionAuthority(adminDatabase, snapshot);
    yield* adminDatabase.insert(tenants).values({
      defaultLocale: 'en',
      name: 'Before worker completion',
      slug: `composition-seal-${tenantId}`,
      status: 'active',
      tenantId,
    });
    if (drain) {
      yield* adminDatabase.transaction((transaction) =>
        closeApplicationCompositionDurableAdmission(transaction, composition.revision),
      );
      yield* adminDatabase.transaction((transaction) =>
        drainApplicationCompositionAuthority(transaction, composition.revision),
      );
    }
    return {
      adminDatabase,
      composition,
      database,
      domainEventId,
      messageId,
      rejectedWorkId,
      snapshot,
      tenantId,
      workId,
    };
  });

const migratedFixture = () =>
  Effect.gen(function* migratedSealFixture() {
    const prepared = yield* fixture();
    yield* prepared.adminDatabase.transaction((transaction) =>
      sealApplicationCompositionAuthority(transaction, prepared.composition.revision, CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS),
    );
    yield* prepared.adminDatabase.transaction((transaction) =>
      markApplicationCompositionMigrationComplete(
        transaction,
        prepared.composition.revision,
        CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
      ),
    );
    return prepared;
  });

const expectPublicationWaiting = Effect.fn('CompositionSealTests.expectPublicationWaiting')(
  function* expectPublicationWaitingEffect(transaction: CoreTransaction, holderPid: number) {
    let blocked = false;
    for (let observation = 0; observation < 1000 && !blocked; observation += 1) {
      const [status] = yield* transaction.execute<{ readonly blocked: boolean }>(
        sql`select exists (
          select 1 from pg_locks where locktype = 'advisory' and not granted
          and ${holderPid} = any(pg_blocking_pids(pid))
        ) as blocked`,
        'objects',
      );
      blocked = status?.blocked === true;
    }
    expect(blocked).toBe(true);
  },
);

it.layer(NodeCrypto.layer, { excludeTestServices: true })('application composition seal', (suite) => {
  suite.effect('reseals migrated authority under the publication lock without reopening any old admission', () =>
    Effect.gen(function* resealsWithoutReactivation() {
      const { adminDatabase, composition, database, rejectedWorkId } = yield* migratedFixture();
      const [before] = yield* adminDatabase.select().from(applicationCompositionAuthority);
      expect(before).toMatchObject({ durableWorkAdmission: 'closed', phase: 'migrated' });
      const startReseal = yield* Deferred.make<null>();
      const resealing = yield* Deferred.await(startReseal).pipe(
        Effect.flatMap(() =>
          adminDatabase.transaction((transaction) =>
            resealMigratedApplicationCompositionAuthority(
              transaction,
              composition.revision,
              CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
            ),
          ),
        ),
        Effect.forkScoped,
      );
      yield* adminDatabase.transaction(
        Effect.fn(function* holdsPublicationFence(transaction: CoreTransaction) {
          yield* lockApplicationCompositionPublication(transaction);
          const [holder] = yield* transaction.execute<{ readonly pid: number }>(
            sql`select pg_backend_pid() as pid`,
            'objects',
          );
          yield* Deferred.succeed(startReseal, null);
          yield* expectPublicationWaiting(transaction, Option.getOrThrow(Option.fromNullishOr(holder)).pid);
          const [stillMigrated] = yield* transaction.select().from(applicationCompositionAuthority);
          expect(stillMigrated).toEqual(before);
        }),
      );
      yield* Fiber.join(resealing);
      const [after] = yield* adminDatabase.select().from(applicationCompositionAuthority);
      expect(after).toEqual({ ...before, phase: 'sealed', updatedAt: after?.updatedAt });
      expect(after?.durableWorkAdmission).toBe('closed');
      for (const operation of ['read', 'write', 'match', 'worker'] as const) {
        const failure = yield* database
          .transaction((transaction) =>
            lockApplicationCompositionAuthority(transaction, composition.revision, operation),
          )
          .pipe(Effect.flip);
        expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
        expect(failure).toMatchObject({ reason: expect.stringMatching(/sealed/u) });
      }
      expect(
        Exit.isFailure(
          yield* adminDatabase
            .execute(
              sql`select core.track_application_composition_durable_work('seal.fixture', ${composition.revision}, ${rejectedWorkId}, true)`,
              'objects',
            )
            .pipe(Effect.exit),
        ),
      ).toBe(true);
      expect(yield* adminDatabase.select().from(applicationCompositionDurableWork)).toEqual([]);
    }),
  );

  for (const scenario of ['wrong revision', 'open admission', 'active', 'draining', 'sealed'] as const) {
    suite.effect(`rejects migrated resealing with ${scenario} without changing authority`, () =>
      Effect.gen(function* rejectsInvalidReseal() {
        const { adminDatabase, composition } = yield* fixture(false);
        yield* adminDatabase.transaction((transaction) =>
          closeApplicationCompositionDurableAdmission(transaction, composition.revision),
        );
        if (scenario !== 'active') {
          yield* adminDatabase.transaction((transaction) =>
            drainApplicationCompositionAuthority(transaction, composition.revision),
          );
        }
        if (scenario !== 'active' && scenario !== 'draining') {
          yield* adminDatabase.transaction((transaction) =>
            sealApplicationCompositionAuthority(transaction, composition.revision, CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS),
          );
        }
        if (scenario === 'wrong revision' || scenario === 'open admission') {
          yield* adminDatabase.transaction((transaction) =>
            markApplicationCompositionMigrationComplete(
              transaction,
              composition.revision,
              CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
            ),
          );
        }
        if (scenario === 'open admission') {
          // Deliberately seed an invalid recovery precondition using the fixture's admin identity.
          yield* adminDatabase.update(applicationCompositionAuthority).set({ durableWorkAdmission: 'open' });
        }
        const before = yield* adminDatabase.select().from(applicationCompositionAuthority);
        const wrongRevision = makeOutboxWorkerComposition([
          { appId: 'reseal-other', moduleId: 'reseal.other' },
        ]).revision;
        expect(wrongRevision).not.toBe(composition.revision);
        const failure = yield* adminDatabase
          .transaction((transaction) =>
            resealMigratedApplicationCompositionAuthority(
              transaction,
              scenario === 'wrong revision' ? wrongRevision : composition.revision,
              CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
            ),
          )
          .pipe(Effect.flip);
        expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
        expect(yield* adminDatabase.select().from(applicationCompositionAuthority)).toEqual(before);
      }),
    );
  }

  suite.effect('refuses migrated resealing while durable work remains without changing authority or work', () =>
    Effect.gen(function* rejectsResealWithDurableWork() {
      const { adminDatabase, composition, workId } = yield* migratedFixture();
      // Recovery must detect persisted work even though normal admission is already closed.
      yield* adminDatabase.insert(applicationCompositionDurableWork).values({
        originalRevision: composition.revision,
        ownerModuleKey: 'seal.fixture',
        workId,
      });
      const authorityBefore = yield* adminDatabase.select().from(applicationCompositionAuthority);
      const workBefore = yield* adminDatabase.select().from(applicationCompositionDurableWork);
      const failure = yield* adminDatabase
        .transaction((transaction) =>
          resealMigratedApplicationCompositionAuthority(
            transaction,
            composition.revision,
            CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
          ),
        )
        .pipe(Effect.flip);
      expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
      expect(yield* adminDatabase.select().from(applicationCompositionAuthority)).toEqual(authorityBefore);
      expect(yield* adminDatabase.select().from(applicationCompositionDurableWork)).toEqual(workBefore);
      yield* adminDatabase
        .delete(applicationCompositionDurableWork)
        .where(eq(applicationCompositionDurableWork.workId, workId));
      yield* adminDatabase.transaction((transaction) =>
        resealMigratedApplicationCompositionAuthority(
          transaction,
          composition.revision,
          CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
        ),
      );
      const [after] = yield* adminDatabase.select().from(applicationCompositionAuthority);
      expect(after).toMatchObject({ durableWorkAdmission: 'closed', phase: 'sealed', revision: composition.revision });
    }),
  );

  suite.effect('refuses migrated resealing until unmatched messages and unfinished deliveries are resolved', () =>
    Effect.gen(function* rejectsResealWithOutboxWork() {
      const { adminDatabase, composition, domainEventId, messageId, tenantId } = yield* migratedFixture();
      yield* adminDatabase.insert(domainEvents).values({
        domainEventId,
        eventType: 'seal.fixture.created',
        payloadJson: {},
        producerModuleKey: 'seal.fixture',
        subjectModuleKey: 'seal.fixture',
        subjectResourceId: messageId,
        subjectResourceType: 'seal-fixture',
        tenantId,
      });
      yield* adminDatabase.insert(outboxMessages).values({
        domainEventId,
        outboxMessageId: messageId,
        payloadJson: {},
        producerModuleKey: 'seal.fixture',
        tenantId,
        topic: 'seal.fixture.created',
      });
      const authorityBefore = yield* adminDatabase.select().from(applicationCompositionAuthority);
      const messageBefore = yield* adminDatabase.select().from(outboxMessages);
      const unmatchedFailure = yield* adminDatabase
        .transaction((transaction) =>
          resealMigratedApplicationCompositionAuthority(
            transaction,
            composition.revision,
            CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
          ),
        )
        .pipe(Effect.flip);
      expect(Schema.is(ApplicationCompositionAuthorityError)(unmatchedFailure)).toBe(true);
      expect(yield* adminDatabase.select().from(applicationCompositionAuthority)).toEqual(authorityBefore);
      expect(yield* adminDatabase.select().from(outboxMessages)).toEqual(messageBefore);
      yield* adminDatabase
        .update(outboxMessages)
        .set({ matchedAt: yield* DateTime.nowAsDate })
        .where(eq(outboxMessages.outboxMessageId, messageId));
      yield* adminDatabase
        .insert(outboxDeliveries)
        .values({ consumerModuleKey: 'seal.consumer', outboxMessageId: messageId, workerKey: 'seal.consumer.worker' });
      for (const status of ['pending', 'processing', 'dead'] as const) {
        yield* adminDatabase
          .update(outboxDeliveries)
          .set({ status })
          .where(eq(outboxDeliveries.outboxMessageId, messageId));
        const deliveriesBefore = yield* adminDatabase.select().from(outboxDeliveries);
        const failure = yield* adminDatabase
          .transaction((transaction) =>
            resealMigratedApplicationCompositionAuthority(
              transaction,
              composition.revision,
              CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
            ),
          )
          .pipe(Effect.flip);
        expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
        expect(yield* adminDatabase.select().from(applicationCompositionAuthority)).toEqual(authorityBefore);
        expect(yield* adminDatabase.select().from(outboxDeliveries)).toEqual(deliveriesBefore);
      }
      yield* adminDatabase
        .update(outboxDeliveries)
        .set({ status: 'done' })
        .where(eq(outboxDeliveries.outboxMessageId, messageId));
      yield* adminDatabase.transaction((transaction) =>
        resealMigratedApplicationCompositionAuthority(
          transaction,
          composition.revision,
          CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
        ),
      );
      const [after] = yield* adminDatabase.select().from(applicationCompositionAuthority);
      expect(after).toMatchObject({ durableWorkAdmission: 'closed', phase: 'sealed', revision: composition.revision });
    }),
  );

  suite.effect('waits for the last old worker transaction before sealing and rejects every later old operation', () =>
    Effect.gen(function* sealsAfterOldWorkerCommit() {
      const { adminDatabase, composition, database, tenantId } = yield* fixture();
      const startSeal = yield* Deferred.make<null>();
      const sealing = yield* Deferred.await(startSeal).pipe(
        Effect.flatMap(() =>
          adminDatabase.transaction((transaction) =>
            sealApplicationCompositionAuthority(transaction, composition.revision, CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS),
          ),
        ),
        Effect.forkScoped,
      );
      yield* database.transaction(
        Effect.fn(function* completeOldWorker(transaction: CoreTransaction) {
          yield* lockApplicationCompositionAuthority(transaction, composition.revision, 'worker');
          yield* transaction
            .update(tenants)
            .set({ name: 'Old worker committed' })
            .where(eq(tenants.tenantId, tenantId));
          const [worker] = yield* transaction.execute<{ readonly pid: number }>(
            sql`select pg_backend_pid() as pid`,
            'objects',
          );
          const workerPid = Option.getOrThrow(Option.fromNullishOr(worker)).pid;
          yield* Deferred.succeed(startSeal, null);
          yield* expectPublicationWaiting(transaction, workerPid);
        }),
      );
      yield* Fiber.join(sealing);
      const [owner] = yield* database
        .select({ name: tenants.name })
        .from(tenants)
        .where(eq(tenants.tenantId, tenantId));
      expect(owner?.name).toBe('Old worker committed');
      for (const phase of ['sealed', 'migrated'] as const) {
        if (phase === 'migrated') {
          yield* adminDatabase.transaction((transaction) =>
            markApplicationCompositionMigrationComplete(
              transaction,
              composition.revision,
              CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
            ),
          );
        }
        for (const operation of ['read', 'write', 'match', 'worker'] as const) {
          const failure = yield* database
            .transaction((transaction) =>
              lockApplicationCompositionAuthority(transaction, composition.revision, operation),
            )
            .pipe(Effect.flip);
          expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
          expect(failure).toMatchObject({ reason: expect.stringMatching(/sealed/u) });
        }
      }
      expect(
        Exit.isFailure(
          yield* database.update(applicationCompositionAuthority).set({ phase: 'active' }).pipe(Effect.exit),
        ),
      ).toBe(true);
    }),
  );

  suite.effect(
    'closes new durable admission after admitted work commits while existing jobs retain active authority',
    () =>
      Effect.gen(function* closesDurableAdmissionWithoutStrandingWork() {
        const { adminDatabase, composition, database, rejectedWorkId, snapshot, workId } = yield* fixture(false);
        const startClose = yield* Deferred.make<null>();
        const closing = yield* Deferred.await(startClose).pipe(
          Effect.flatMap(() =>
            adminDatabase.transaction((transaction) =>
              closeApplicationCompositionDurableAdmission(transaction, composition.revision),
            ),
          ),
          Effect.forkScoped,
        );
        yield* adminDatabase.transaction(
          Effect.fn(function* admitsWorkBeforeClosure(transaction: CoreTransaction) {
            yield* transaction.execute(
              sql`select core.track_application_composition_durable_work('seal.fixture', ${composition.revision}, ${workId}, true)`,
              'objects',
            );
            const [holder] = yield* transaction.execute<{ readonly pid: number }>(
              sql`select pg_backend_pid() as pid`,
              'objects',
            );
            const holderPid = Option.getOrThrow(Option.fromNullishOr(holder)).pid;
            yield* Deferred.succeed(startClose, null);
            yield* expectPublicationWaiting(transaction, holderPid);
          }),
        );
        yield* Fiber.join(closing);
        expect(
          yield* adminDatabase.transaction((transaction) =>
            isApplicationCompositionDurableWorkDrained(transaction, composition.revision),
          ),
        ).toBe(false);
        expect(
          Exit.isFailure(
            yield* adminDatabase
              .execute(
                sql`select core.track_application_composition_durable_work('seal.fixture', ${composition.revision}, ${rejectedWorkId}, true)`,
                'objects',
              )
              .pipe(Effect.exit),
          ),
        ).toBe(true);
        yield* adminDatabase.execute(
          sql`select core.track_application_composition_durable_work('seal.fixture', ${composition.revision}, ${workId}, true)`,
          'objects',
        );
        yield* database.transaction((transaction) =>
          lockApplicationCompositionAuthority(transaction, composition.revision, 'write'),
        );
        yield* adminDatabase.transaction((transaction) =>
          publishApplicationCompositionAuthority(transaction, {
            ...snapshot,
            validUntil: DateTime.add(snapshot.validUntil, { minutes: 1 }),
          }),
        );
        const [closedAuthority] = yield* database
          .select({
            durableWorkAdmission: applicationCompositionAuthority.durableWorkAdmission,
            phase: applicationCompositionAuthority.phase,
          })
          .from(applicationCompositionAuthority);
        expect(closedAuthority).toEqual({ durableWorkAdmission: 'closed', phase: 'active' });
        const retainedWork = yield* database.select().from(applicationCompositionDurableWork);
        expect(retainedWork.map((work) => work.workId)).toEqual([workId]);
        yield* adminDatabase.execute(
          sql`select core.track_application_composition_durable_work('seal.fixture', ${composition.revision}, ${workId}, false)`,
          'objects',
        );
        expect(
          yield* adminDatabase.transaction((transaction) =>
            isApplicationCompositionDurableWorkDrained(transaction, composition.revision),
          ),
        ).toBe(true);
        yield* adminDatabase.update(applicationCompositionAuthority).set({
          validUntil: sql`clock_timestamp() - interval '1 second'`,
        });
        expect(
          Schema.is(ApplicationCompositionAuthorityError)(
            yield* adminDatabase
              .transaction((transaction) =>
                resumeApplicationCompositionDurableAdmission(transaction, composition.revision),
              )
              .pipe(Effect.flip),
          ),
        ).toBe(true);
        yield* adminDatabase.transaction((transaction) =>
          publishApplicationCompositionAuthority(transaction, snapshot),
        );
        yield* adminDatabase.transaction((transaction) =>
          resumeApplicationCompositionDurableAdmission(transaction, composition.revision),
        );
        yield* adminDatabase.execute(
          sql`select core.track_application_composition_durable_work('seal.fixture', ${composition.revision}, ${rejectedWorkId}, true)`,
          'objects',
        );
        yield* adminDatabase.execute(
          sql`select core.track_application_composition_durable_work('seal.fixture', ${composition.revision}, ${rejectedWorkId}, false)`,
          'objects',
        );
        yield* adminDatabase.transaction((transaction) =>
          drainApplicationCompositionAuthority(transaction, composition.revision),
        );
        expect(
          Schema.is(ApplicationCompositionAuthorityError)(
            yield* adminDatabase
              .transaction((transaction) =>
                resumeApplicationCompositionDurableAdmission(transaction, composition.revision),
              )
              .pipe(Effect.flip),
          ),
        ).toBe(true);
      }),
  );

  suite.effect('keeps the old schema admission draining until unmatched and unfinished deliveries are resolved', () =>
    Effect.gen(function* waitsForEveryOutboxState() {
      const { adminDatabase, composition, database, domainEventId, messageId, tenantId } = yield* fixture();
      yield* adminDatabase.insert(domainEvents).values({
        domainEventId,
        eventType: 'seal.fixture.created',
        payloadJson: {},
        producerModuleKey: 'seal.fixture',
        subjectModuleKey: 'seal.fixture',
        subjectResourceId: messageId,
        subjectResourceType: 'seal-fixture',
        tenantId,
      });
      yield* adminDatabase.insert(outboxMessages).values({
        domainEventId,
        outboxMessageId: messageId,
        payloadJson: {},
        producerModuleKey: 'seal.fixture',
        tenantId,
        topic: 'seal.fixture.created',
      });
      expect(
        yield* adminDatabase.transaction((transaction) =>
          isApplicationCompositionWorkDrained(transaction, composition.revision, CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS),
        ),
      ).toBe(false);
      expect(
        Schema.is(ApplicationCompositionAuthorityError)(
          yield* adminDatabase
            .transaction((transaction) =>
              sealApplicationCompositionAuthority(transaction, composition.revision, CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS),
            )
            .pipe(Effect.flip),
        ),
      ).toBe(true);
      yield* adminDatabase
        .update(outboxMessages)
        .set({ matchedAt: yield* DateTime.nowAsDate })
        .where(eq(outboxMessages.outboxMessageId, messageId));
      yield* adminDatabase.insert(outboxDeliveries).values({
        consumerModuleKey: 'seal.consumer',
        outboxMessageId: messageId,
        workerKey: 'seal.consumer.worker',
      });
      for (const status of ['pending', 'processing', 'dead'] as const) {
        yield* adminDatabase
          .update(outboxDeliveries)
          .set({ status })
          .where(eq(outboxDeliveries.outboxMessageId, messageId));
        expect(
          Schema.is(ApplicationCompositionAuthorityError)(
            yield* adminDatabase
              .transaction((transaction) =>
                sealApplicationCompositionAuthority(
                  transaction,
                  composition.revision,
                  CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
                ),
              )
              .pipe(Effect.flip),
          ),
        ).toBe(true);
        const [authority] = yield* database
          .select({ phase: applicationCompositionAuthority.phase })
          .from(applicationCompositionAuthority);
        expect(authority?.phase).toBe('draining');
      }
      yield* adminDatabase
        .update(outboxDeliveries)
        .set({ availableAt: sql`clock_timestamp() + interval '1 hour'`, status: 'pending' })
        .where(eq(outboxDeliveries.outboxMessageId, messageId));
      expect(
        yield* adminDatabase.transaction((transaction) =>
          isApplicationCompositionWorkDrained(transaction, composition.revision, CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS),
        ),
      ).toBe(true);
      yield* adminDatabase.transaction((transaction) =>
        sealApplicationCompositionAuthority(transaction, composition.revision, CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS),
      );
      const [scheduledWake] = yield* adminDatabase
        .select({ status: outboxDeliveries.status })
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxMessageId, messageId));
      expect(scheduledWake?.status).toBe('pending');
    }),
  );

  suite.effect(
    'preserves migration retirement through renewal and permits replacement only after successful migration',
    () =>
      Effect.gen(function* preservesSealedRenewal() {
        const { adminDatabase, composition, database, snapshot } = yield* fixture();
        yield* adminDatabase.transaction((transaction) =>
          sealApplicationCompositionAuthority(transaction, composition.revision, CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS),
        );
        const renewed = { ...snapshot, validUntil: DateTime.add(snapshot.validUntil, { minutes: 1 }) };
        yield* adminDatabase.transaction((transaction) => publishApplicationCompositionAuthority(transaction, renewed));
        const [authority] = yield* database
          .select({
            phase: applicationCompositionAuthority.phase,
            validUntil: applicationCompositionAuthority.validUntil,
          })
          .from(applicationCompositionAuthority);
        expect(authority?.phase).toBe('sealed');
        expect(authority?.validUntil.getTime()).toBe(DateTime.toEpochMillis(renewed.validUntil));
        expect(
          Schema.is(ApplicationCompositionAuthorityError)(
            yield* adminDatabase
              .transaction((transaction) => drainApplicationCompositionAuthority(transaction, composition.revision))
              .pipe(Effect.flip),
          ),
        ).toBe(true);
        const replacement = makeOutboxWorkerComposition([{ appId: 'seal-release-app', moduleId: 'seal.release' }]);
        const replacementSnapshot = {
          ...(yield* freshOutboxWorkerCompositionSnapshot(replacement)),
          validUntil: DateTime.add(renewed.validUntil, { minutes: 1 }),
        };
        expect(
          Schema.is(ApplicationCompositionAuthorityError)(
            yield* adminDatabase
              .transaction((transaction) => publishApplicationCompositionAuthority(transaction, replacementSnapshot))
              .pipe(Effect.flip),
          ),
        ).toBe(true);
        const [afterFailedReplacement] = yield* database
          .select({ phase: applicationCompositionAuthority.phase, revision: applicationCompositionAuthority.revision })
          .from(applicationCompositionAuthority);
        expect(afterFailedReplacement).toEqual({ phase: 'sealed', revision: composition.revision });
        yield* adminDatabase.transaction((transaction) =>
          markApplicationCompositionMigrationComplete(
            transaction,
            composition.revision,
            CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
          ),
        );
        yield* adminDatabase.transaction((transaction) => publishApplicationCompositionAuthority(transaction, renewed));
        const [renewedMigrated] = yield* database
          .select({ phase: applicationCompositionAuthority.phase })
          .from(applicationCompositionAuthority);
        expect(renewedMigrated?.phase).toBe('migrated');
        yield* adminDatabase.transaction((transaction) =>
          publishApplicationCompositionAuthority(transaction, replacementSnapshot),
        );
        const [replacementAuthority] = yield* database
          .select({
            durableWorkAdmission: applicationCompositionAuthority.durableWorkAdmission,
            phase: applicationCompositionAuthority.phase,
            revision: applicationCompositionAuthority.revision,
          })
          .from(applicationCompositionAuthority);
        expect(replacementAuthority).toEqual({
          durableWorkAdmission: 'open',
          phase: 'active',
          revision: replacement.revision,
        });
        yield* database.transaction((transaction) =>
          lockApplicationCompositionAuthority(transaction, replacement.revision, 'read'),
        );
        expect(
          Schema.is(ApplicationCompositionAuthorityError)(
            yield* database
              .transaction((transaction) =>
                lockApplicationCompositionAuthority(transaction, composition.revision, 'worker'),
              )
              .pipe(Effect.flip),
          ),
        ).toBe(true);
      }),
  );
});
