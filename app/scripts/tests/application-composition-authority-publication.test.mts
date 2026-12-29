import { fileURLToPath } from 'node:url';
import { NodeServices } from '@effect/platform-node';
import { FileSystem, ConfigProvider, Deferred, Effect, Fiber, Layer, Ref, Schema } from 'effect';
import { scanAccessCatalogSource } from '../authorization-catalog.mts';
import { withOwnerLocalImportSources } from '../stage-access-catalog.mts';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { ApplicationCompositionAuthorityError } from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import {
  LegacyCompletionPublication,
  LegacyCompletionPublicationError,
} from '../../packages/core-runtime/src/modules/legacy-completion-publication.ts';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { executeSymmyJobWorker } from '../../verticals/symmy-integration/src/workers/execute-symmy-job.worker.ts';
import {
  ApplicationCompositionAuthorityAdminDatabaseLive,
  DEMO_IMPORT_WORKER,
  runApplicationCompositionMigration,
  withApplicationCompositionPublicationLock,
  withApplicationCompositionPublicationProgress,
  withApplicationCompositionReadinessDeadline,
} from '../application-composition-authority-publication.mts';

const runtimeUrl = 'postgresql://ontos_runtime:runtime-test-secret@127.0.0.1:5432/publication';
const adminUrl = 'postgresql://ontos_admin:admin-test-secret@127.0.0.1:5432/publication';
const DURABLE_DRAIN_PHASE = 'drain durable workflows';

it.effect('requires explicit distinct valid runtime and admin identities without retaining a cause', () =>
  Effect.gen(function* requiresNativeAdminConfiguration() {
    for (const environment of [
      {},
      { DATABASE_URL: runtimeUrl },
      { DATABASE_ADMIN_URL: adminUrl },
      { DATABASE_ADMIN_URL: runtimeUrl, DATABASE_URL: runtimeUrl },
      { DATABASE_ADMIN_URL: adminUrl, DATABASE_URL: adminUrl },
      {
        DATABASE_ADMIN_URL: adminUrl,
        DATABASE_URL: 'https://ontos_runtime:runtime-test-secret@example.test/publication',
      },
      { DATABASE_ADMIN_URL: 'not-a-url-admin-test-secret', DATABASE_URL: runtimeUrl },
    ]) {
      const failure = yield* Layer.build(ApplicationCompositionAuthorityAdminDatabaseLive).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
        Effect.scoped,
        Effect.flip,
      );
      expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
      expect(failure.reason).toMatch(/database (?:configuration|identities)/u);
      expect(failure.reason).not.toContain('admin-test-secret');
      expect(failure.reason).not.toContain('runtime-test-secret');
      expect(failure.cause).toBeUndefined();
    }
  }),
);

it('interrupts only a worker that notices, and hands its job on after every owner call it left has expired', () => {
  const { leaseDurationMs, maxClaimDurationMs, workerKey } = executeSymmyJobWorker.descriptor;
  expect(workerKey).toBe(DEMO_IMPORT_WORKER);
  // Without a renewal bound Core never renews, and a handler would run on beside the next release's.
  expect(maxClaimDurationMs).toBeGreaterThan(leaseDurationMs);
  // The handler can still begin an owner call until its next renewal, a third of the lease after the last one. That
  // call's own lease (two minutes, `symmy_integration` claim routine) must end before the job can be claimed again.
  const EFFECT_LEASE_MS = 120_000;
  expect(leaseDurationMs / 3 + EFFECT_LEASE_MS).toBeLessThanOrEqual(leaseDurationMs);
});

it.effect('runs progress every 30 seconds until publication succeeds', () =>
  Effect.gen(function* publicationHeartbeatLifecycle() {
    const ticks = yield* Ref.make(0);
    const finished = yield* Deferred.make<string>();
    const fiber = yield* withApplicationCompositionPublicationProgress(
      DURABLE_DRAIN_PHASE,
      Deferred.await(finished),
      Ref.update(ticks, (count) => count + 1),
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust('29 seconds');
    expect(yield* Ref.get(ticks)).toBe(0);
    yield* TestClock.adjust('1 second');
    expect(yield* Ref.get(ticks)).toBe(1);
    yield* TestClock.adjust('30 seconds');
    expect(yield* Ref.get(ticks)).toBe(2);
    yield* Deferred.succeed(finished, 'published');
    expect(yield* Fiber.join(fiber)).toBe('published');
    yield* TestClock.adjust('60 seconds');
    expect(yield* Ref.get(ticks)).toBe(2);
  }),
);

it.effect(
  'guards verify-only callbacks under the existing lock without changing authority or initializing owners',
  () =>
    Effect.gen(function* guardedVerificationCallback() {
      const baselineRevision = 'a'.repeat(64);
      const unrelatedRevision = 'b'.repeat(64);
      const targetRevision = 'c'.repeat(64);
      const scenarios = [
        { allowed: true, current: null, target: targetRevision },
        { allowed: true, baseline: null, current: null, target: targetRevision },
        {
          allowed: false,
          baseline: null,
          current: { phase: 'active', revision: baselineRevision },
          target: targetRevision,
        },
        { allowed: false, baseline: baselineRevision, current: null, target: targetRevision },
        {
          allowed: false,
          baseline: unrelatedRevision,
          current: { phase: 'active', revision: baselineRevision },
          target: targetRevision,
        },
        {
          allowed: true,
          baseline: unrelatedRevision,
          current: { phase: 'active', revision: targetRevision },
          target: targetRevision,
        },
        {
          allowed: false,
          baseline: unrelatedRevision,
          current: { phase: 'draining', revision: targetRevision },
          target: targetRevision,
        },
        ...['active', 'draining', 'sealed', 'migrated'].map((phase) => ({
          allowed: true,
          baseline: baselineRevision,
          current: { phase, revision: baselineRevision },
          target: baselineRevision,
        })),
      ];
      for (const scenario of scenarios) {
        const events: string[] = [];
        const statements: string[] = [];
        let calls = 0;
        const executor = yield* makeTestDatabase((statement) =>
          Effect.sync(() => {
            statements.push(statement);
            const query = statement.toLowerCase();
            if (query.includes('pg_advisory_unlock(')) {
              events.push('unlock');
              return [{ unlocked: true }];
            }
            if (query.includes('pg_advisory_lock(')) {
              events.push('lock');
            } else if (query.includes('from "core"."application_composition_authority"')) {
              events.push('read');
              return scenario.current === null ? [] : [scenario.current];
            }
            return [];
          }),
        );
        const precondition =
          scenario.baseline === undefined
            ? undefined
            : { baselineRevision: scenario.baseline, targetRevision: scenario.target };
        const verification = withApplicationCompositionPublicationLock(
          Effect.sync(() => {
            calls += 1;
            events.push('callback');
            return 'verified';
          }),
          precondition,
        ).pipe(Effect.provideService(CoreDatabase, { executor }));
        if (scenario.allowed) {
          expect(yield* verification).toBe('verified');
          expect(calls).toBe(1);
        } else {
          const failure = yield* verification.pipe(Effect.flip);
          expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
          expect(failure).toMatchObject({
            reason: 'The native publication authority no longer matches the captured baseline or active target',
          });
          expect(calls).toBe(0);
        }
        expect(events).toEqual([
          'lock',
          ...(precondition === undefined ? [] : ['read']),
          ...(scenario.allowed ? ['callback'] : []),
          'unlock',
        ]);
        expect(statements.some((statement) => /^(?:begin|insert|update|delete|alter|create)\b/iu.test(statement))).toBe(
          false,
        );
      }
    }),
);

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'failed owner lease acquisition settles Core before returning the original failure without publishing authority',
    () =>
      Effect.gen(function* failedOwnerAcquisition() {
        const statements: string[] = [];
        const events: string[] = [];
        let transactionOpen = false;
        let authorityLocked = false;
        let sessionLocked = false;
        let migrationExecuted = false;
        const original = new LegacyCompletionPublicationError({ reason: 'Scripted owner lease acquisition failed' });
        const executor = yield* makeTestDatabase((statement) =>
          Effect.sync(() => {
            statements.push(statement);
            const query = statement.toLowerCase();
            if (query === 'begin') {
              transactionOpen = true;
            } else if (query === 'rollback' || query === 'commit') {
              transactionOpen = false;
              authorityLocked = false;
              events.push(query);
            } else if (query.includes('pg_advisory_unlock(')) {
              sessionLocked = false;
              events.push('session unlocked');
              return [{ unlocked: true }];
            } else if (query.includes('pg_advisory_lock(')) {
              sessionLocked = true;
            } else if (query.includes('pg_advisory_xact_lock(')) {
              authorityLocked = true;
              return [{ isolation: 'read committed' }];
            } else if (query.includes('as initialized')) {
              return [{ initialized: true }];
            } else if (query.includes('completionschemainstalled')) {
              return [{ completionSchemaInstalled: true }];
            } else if (query.includes('from "core"."application_composition_authority"')) {
              return [
                { phase: 'sealed', revision: 'sealed-fixture-revision', validUntil: new Date('2027-01-01T00:00:00Z') },
              ];
            } else if (query.includes('as blocked')) {
              return [{ blocked: false }];
            }
            return [];
          }),
        );
        const failure = yield* runApplicationCompositionMigration(
          Effect.sync(() => {
            migrationExecuted = true;
          }),
          Effect.void,
          [],
        ).pipe(
          Effect.provideService(CoreDatabase, { executor }),
          Effect.provideService(LegacyCompletionPublication, {
            owners: [
              {
                producerModuleKey: 'scripted.owner',
                topic: 'scripted.topic',
                withLease: () =>
                  Effect.sync(() => {
                    expect(transactionOpen).toBe(true);
                    expect(authorityLocked).toBe(true);
                    events.push('owner acquisition failed');
                  }).pipe(Effect.andThen(Effect.fail(original))),
              },
            ],
            retainEvidence: () => Effect.void,
            runtimeTarget: { databaseName: 'publication_test', host: '127.0.0.1', port: 5432, user: 'ontos_runtime' },
            runtimeUser: 'ontos_runtime',
          }),
          Effect.flip,
          Effect.timeout('2 seconds'),
        );
        expect(failure).toBe(original);
        expect({ authorityLocked, migrationExecuted, sessionLocked, transactionOpen }).toEqual({
          authorityLocked: false,
          migrationExecuted: false,
          sessionLocked: false,
          transactionOpen: false,
        });
        expect(events).toEqual(['owner acquisition failed', 'rollback', 'session unlocked']);
        expect(statements.some((statement) => /^(?:insert|update|delete) /iu.test(statement))).toBe(false);
      }),
  );
});

it.effect('preserves failures and stops progress on failure or interruption', () =>
  Effect.gen(function* failedPublicationHeartbeat() {
    const ticks = yield* Ref.make(0);
    const progress = Ref.update(ticks, (count) => count + 1);
    const failure = new ApplicationCompositionAuthorityError({
      code: 'application_composition_authority_unavailable',
      reason: 'publication failed',
    });
    const result = yield* withApplicationCompositionPublicationProgress(
      'provider write',
      Effect.fail(failure),
      progress,
    ).pipe(Effect.flip);
    expect(result).toBe(failure);
    const fiber = yield* withApplicationCompositionPublicationProgress('publication lock', Effect.never, progress).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust('30 seconds');
    expect(yield* Ref.get(ticks)).toBe(1);
    yield* Fiber.interrupt(fiber);
    yield* TestClock.adjust('60 seconds');
    expect(yield* Ref.get(ticks)).toBe(1);
  }),
);

it.effect('returns only sanitized unknown evidence when a readiness dependency fails', () =>
  Effect.gen(function* unavailableReadinessDoesNotLeak() {
    const failure = new ApplicationCompositionAuthorityError({
      code: 'application_composition_authority_unavailable',
      reason: 'synthetic credential-like diagnostic that must not escape',
    });
    const result = yield* withApplicationCompositionReadinessDeadline(Effect.fail(failure));
    expect(result).toEqual({ advisoryOnly: true, reason: 'diagnostic-unavailable', status: 'unknown' });
  }),
);

const ACTIONS_WITHOUT_ROLE_GRANT = {
  'commerce.channel-publication.admit-owner-refresh':
    'verticals/channel-publication/src/actions/admit-owner-refresh.action.ts',
  'commerce.channel-publication.admit-scheduled-refresh':
    'verticals/channel-publication/src/actions/admit-scheduled-refresh.action.ts',
  'commerce.channel-publication.issue-revision': 'verticals/channel-publication/src/actions/issue-revision.action.ts',
  'commerce.channel-publication.record-invalidation':
    'verticals/channel-publication/src/actions/record-invalidation.action.ts',
  'commerce.channel-publication.withdraw-target': 'verticals/channel-publication/src/actions/withdraw-target.action.ts',
  'commerce.customer-context.relay-counterparty-invitation-communication':
    'verticals/commerce-customer-context/src/actions/relay-counterparty-invitation-communication.action.ts',
  'commerce.customer-context.relay-portal-auth-communication-request':
    'verticals/commerce-customer-context/src/actions/relay-portal-auth-communication-request.action.ts',
  'integration.symmy.admit-symmy-job': 'verticals/symmy-integration/src/actions/admit-symmy-job.action.ts',
  'integration.symmy.admit-symmy-sync': 'verticals/symmy-integration/src/actions/admit-symmy-sync.action.ts',
};

/**
 * Why no role can run them: a role is made of the capabilities that declarations name, and each of these
 * actions declares a workload instead. The access gate refuses a person on a workload carrier with
 * `deny.workload_only`, whatever roles that person holds (`access-enforcement-gate.test.ts`).
 */
const expectWorkloadOnlyActions = Effect.gen(function* readsWorkloadOnlyCarriers() {
  const fileSystem = yield* FileSystem.FileSystem;
  const appRoot = fileURLToPath(new URL('../../', import.meta.url));
  for (const [actionKey, file] of Object.entries(ACTIONS_WITHOUT_ROLE_GRANT)) {
    const source = yield* fileSystem.readFileString(`${appRoot}${file}`);
    const sources = yield* withOwnerLocalImportSources(appRoot, [{ file, source }]);
    const moduleSources = new Map(sources.map((read) => [read.file, read.source] as const));
    const { carriers } = scanAccessCatalogSource(source, file, moduleSources);
    expect(
      carriers.map(({ accessDeclaration, accessWorkload, entrypoint }) => ({
        declaresCapability: accessDeclaration !== null,
        declaresWorkload: accessWorkload !== null,
        entrypointKey: entrypoint.entrypointKey,
      })),
    ).toEqual([{ declaresCapability: false, declaresWorkload: true, entrypointKey: actionKey }]);
  }
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('admits the published workload-only actions without a role grant', () => expectWorkloadOnlyActions);
});
