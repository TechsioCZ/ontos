// Operator migration command over real pending Privacy debt. The owner is Symmy because it is the one
// execution owner here that can report SUCCEEDED; a rejected measure blocks promotion instead.
import { randomUUID } from 'node:crypto';

import { CoreDatabase, DATABASE_POOLS, makeCoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import {
  applicationCompositionAuthority,
  applicationCompositionDurableWork,
  outboxDeliveries,
  outboxMessages,
} from '../../packages/core-runtime/src/db/schema.ts';
import { LegacyCompletionRetainedObservationSchema } from '@app/core-runtime/legacy-completion-publication';
import { executeDispatchPrivacyMeasureWithAuthorization } from '@app/privacy/api/client';
import type { PrivacyMeasureHandoff } from '@app/privacy/domain/privacy-measure-handoff';
import { seedMeasureExecutionNativeFixture } from '@app/privacy/testing/measure-execution-native';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq, notInArray, sql } from 'drizzle-orm';
import { ConfigProvider, Effect, Fiber, FileSystem, Layer, Option, Ref, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { runApplicationCompositionMigration } from '../application-composition-authority-publication.mts';
import { ApplicationCompositionLegacyOwnersLive } from '../application-composition-legacy-owners.mts';
import { buildProductWorker, startProductWorker } from './support/symmy-c14-product-runtime.mts';
import {
  makePrivacyDispatchNativeFixture,
  observePrivacyDispatchUntil,
  PrivacyDispatchNativeFailure,
} from './support/symmy-privacy-dispatch-fixture.mts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);
const migratedColumn = 'operator_drain_fixture_migrated';

it.live(
  'INTERNAL operator migration waits for admitted Privacy debt and reaches seal and DDL only after the owner succeeds',
  () =>
    Effect.scoped(
      Effect.gen(function* operatorDrainsActualDebt() {
        // Party and Commerce Customer Context also subscribe to the dispatch topic. Leaving them out keeps
        // every delivery of this Composition ownable by a worker this fixture really runs.
        const fixture = yield* makePrivacyDispatchNativeFixture(['party-registry', 'commerce-customer-context']);
        yield* fixture.isolated.restoreCoreMigrationJournal();
        yield* fixture.grantHuman(true);
        const database = yield* makeCoreDatabase(fixture.isolated.connections.admin, DATABASE_POOLS.operator);
        const { revision } = fixture.snapshot.composition;
        const authority = database.executor
          .select({
            durableWorkAdmission: applicationCompositionAuthority.durableWorkAdmission,
            phase: applicationCompositionAuthority.phase,
          })
          .from(applicationCompositionAuthority)
          .pipe(Effect.map((rows) => rows[0]));
        const trackedWork = database.executor
          .select({ workId: applicationCompositionDurableWork.workId })
          .from(applicationCompositionDurableWork)
          .where(eq(applicationCompositionDurableWork.ownerModuleKey, 'privacy.core'))
          .pipe(Effect.map((rows) => rows.map((row) => row.workId)));
        const dispatchMessages = database.executor
          .select({ id: outboxMessages.outboxMessageId })
          .from(outboxMessages)
          .where(
            and(eq(outboxMessages.tenantId, fixture.tenantId), eq(outboxMessages.topic, 'privacy.measure.dispatched')),
          );

        const submitted = yield* fixture.submit('INTERNAL_OPERATOR_DRAIN');
        const { jobId } = submitted.receipt;
        yield* observePrivacyDispatchUntil(
          'The source owner command did not settle before dispatch',
          fixture.admin<{ settled: boolean }>`select count(*)>0 and bool_and(state='settled') as settled
            from symmy_integration.job_effects where tenant_id=${fixture.tenantId} and job_id=${jobId}`,
          (rows) => rows[0]?.settled === true,
        );
        const seed = (resourceRef: string) =>
          seedMeasureExecutionNativeFixture({
            connections: fixture.isolated.connections,
            contentScopeRef: `${resourceRef}#integration.symmy.job-intent`,
            governancePrincipalId: fixture.human.principalId,
            legalEntityId: fixture.legalEntityId,
            resourceRef,
            tenantId: fixture.tenantId,
          });
        const accepted = yield* seed(`integration.symmy.job:${jobId}`);
        const late = yield* seed(`integration.symmy.job:${randomUUID()}`);
        const dispatch = Effect.fn('OperatorDrain.dispatch')(function* dispatch(
          handoff: PrivacyMeasureHandoff,
          idempotencyKey: string,
        ) {
          const gateway = yield* fixture.shell.issueFixtureSetupGateway({
            audience: 'privacy',
            legalEntityId: fixture.legalEntityId,
          });
          return yield* executeDispatchPrivacyMeasureWithAuthorization(
            { handoff },
            `Bearer ${gateway.token}`,
            idempotencyKey,
            {
              baseUrl: new URL('/privacy-api', `http://127.0.0.1:${fixture.ports.get('privacy')}/`),
              compositionRevision: revision,
              idempotencyKey,
            },
          );
        });

        // The owner is down, so the admitted measure stays unfinished.
        yield* fixture.worker.child.kill();
        yield* fixture.worker.child.exitCode;
        yield* dispatch(accepted.handoff, 'INTERNAL_OPERATOR_DRAIN_ACCEPTED');
        const [message] = yield* dispatchMessages;
        if (message === undefined) {
          return yield* new PrivacyDispatchNativeFailure({ reason: 'The accepted dispatch has no message' });
        }
        const debt = `outbox:${message.id}:integration.symmy`;
        expect(yield* trackedWork).toEqual([debt]);

        const fs = yield* FileSystem.FileSystem;
        const evidenceDirectory = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-operator-drain-' });
        yield* fs.chmod(evidenceDirectory, 0o700);
        const configuration = ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            DATABASE_ADMIN_URL: fixture.isolated.connections.admin.connectionString,
            DATABASE_URL: fixture.isolated.connections.runtime.connectionString,
            ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY: evidenceDirectory,
          }),
        );
        const quiescencePhases = yield* Ref.make<readonly (string | undefined)[]>([]);
        const ddlPhases = yield* Ref.make<readonly (string | undefined)[]>([]);
        const migrating = yield* runApplicationCompositionMigration(
          Effect.gen(function* incompatibleChange() {
            const current = yield* authority;
            yield* Ref.update(ddlPhases, (phases) => [...phases, current?.phase]);
            yield* database.executor.execute(
              sql`alter table ${applicationCompositionAuthority} add column ${sql.identifier(migratedColumn)} boolean`,
              'objects',
            );
          }),
          // Stand-in for the provider inventory of retired executables; records when the command asks.
          authority.pipe(
            Effect.flatMap((current) => Ref.update(quiescencePhases, (phases) => [...phases, current?.phase])),
          ),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              ApplicationCompositionLegacyOwnersLive.pipe(Layer.provide(configuration)),
              configuration,
              Layer.succeed(CoreDatabase, database),
            ),
          ),
          Effect.forkScoped,
        );
        yield* observePrivacyDispatchUntil(
          'The operator command did not close durable admission',
          authority,
          (current) => current?.durableWorkAdmission === 'closed',
        );
        const refused = yield* dispatch(late.handoff, 'INTERNAL_OPERATOR_DRAIN_LATE').pipe(Effect.flip);
        expect(refused).toMatchObject({ code: 'action_transaction_failed' });
        expect(yield* dispatchMessages).toHaveLength(1);

        // Privacy's own routing watchdog settles first; the owner's debt alone must keep the command waiting.
        const privacyContract = fixture.contracts.find(({ deployment }) => deployment.appId === 'privacy');
        const privacyKey = fixture.keys.get('privacy');
        if (privacyContract === undefined || privacyKey === undefined) {
          return yield* new PrivacyDispatchNativeFailure({ reason: 'The actual Privacy deployment is missing' });
        }
        yield* startProductWorker(yield* buildProductWorker(privacyContract), {
          ...fixture.environment,
          ONTOS_C14_WORKER_CLAIM_OWNER: `INTERNAL_OPERATOR_DRAIN_PRIVACY_${randomUUID()}`,
          ONTOS_GATEWAY_MODULE_API_KEY: privacyKey,
        });
        yield* observePrivacyDispatchUntil(
          'The Privacy watchdog delivery did not finish',
          database.executor
            .select({ status: outboxDeliveries.status })
            .from(outboxDeliveries)
            .where(
              and(
                eq(outboxDeliveries.outboxMessageId, message.id),
                eq(outboxDeliveries.consumerModuleKey, 'privacy.core'),
              ),
            ),
          (rows) => rows[0]?.status === 'done',
        );
        // Longer than the command's three second drain poll.
        yield* Effect.sleep('4 seconds');
        expect(yield* authority).toEqual({ durableWorkAdmission: 'closed', phase: 'active' });
        expect(yield* trackedWork).toEqual([debt]);
        expect(yield* Ref.get(quiescencePhases)).toEqual([]);
        expect(yield* Ref.get(ddlPhases)).toEqual([]);

        // Privacy records the owner's outcome, but the owner never learns that it did.
        yield* fixture.reportRelay.lose(true);
        const unacknowledged = yield* fixture.startWorker();
        yield* observePrivacyDispatchUntil(
          'The owner outcome report did not reach Privacy',
          fixture.reportRelay.reports,
          (reports) => reports.length > 0,
        );
        yield* unacknowledged.child.kill();
        yield* unacknowledged.child.exitCode;
        const lostReports = yield* fixture.reportRelay.reports;
        expect(lostReports.every(({ lost }) => lost)).toBe(true);
        expect(lostReports[0]?.status).toBe(200);
        expect((yield* accepted.observe()).outcomes).toMatchObject([{ status: 'SUCCEEDED' }]);
        // Longer than the command's drain poll: a recorded outcome alone releases neither the debt nor the seal.
        yield* Effect.sleep('4 seconds');
        expect(yield* authority).toEqual({ durableWorkAdmission: 'closed', phase: 'active' });
        expect(yield* trackedWork).toEqual([debt]);
        expect(yield* Ref.get(ddlPhases)).toEqual([]);

        // A restarted worker repeats the report from the owner's saved receipt.
        yield* fixture.reportRelay.lose(false);
        yield* fixture.startWorker();
        yield* Fiber.join(migrating).pipe(
          Effect.timeoutOrElse({
            duration: '150 seconds',
            orElse: () =>
              database.executor
                .select({ consumer: outboxDeliveries.consumerModuleKey, status: outboxDeliveries.status })
                .from(outboxDeliveries)
                .where(notInArray(outboxDeliveries.status, ['done', 'released']))
                .pipe(
                  Effect.tap((unfinished) => Effect.logError({ unfinished })),
                  Effect.andThen(
                    new PrivacyDispatchNativeFailure({ reason: 'The operator command did not finish the drain' }),
                  ),
                ),
          }),
        );

        const delivered = yield* accepted.observe();
        expect(delivered.outcomes).toMatchObject([{ status: 'SUCCEEDED' }]);
        expect((yield* fixture.reportRelay.reports).at(-1)).toEqual({ lost: false, status: 200 });
        const [effects] = yield* fixture.admin<{ executions: number }>`select count(*)::integer as executions
          from symmy_integration.privacy_measure_executions where tenant_id=${fixture.tenantId}`;
        expect(effects?.executions).toBe(1);
        expect(yield* trackedWork).toEqual([]);
        // Retired executables are observed while still active and again after the drain, before the seal.
        expect(yield* Ref.get(quiescencePhases)).toEqual(['active', 'draining']);
        expect(yield* Ref.get(ddlPhases)).toEqual(['sealed']);
        expect((yield* authority)?.phase).toBe('migrated');
        const retained = yield* fs.readDirectory(evidenceDirectory);
        expect(retained.length).toBeGreaterThan(0);
        for (const name of retained) {
          const observation = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.toCodecJson(LegacyCompletionRetainedObservationSchema)),
          )(yield* fs.readFileString(`${evidenceDirectory}/${name}`));
          expect(observation.status).toBe('VERIFIED_ABSENT');
          expect(observation.binding.expectedRevision).toEqual(Option.some(revision));
        }
        return yield* Effect.void;
      }),
    ).pipe(Effect.provide(services)),
  360_000,
);
