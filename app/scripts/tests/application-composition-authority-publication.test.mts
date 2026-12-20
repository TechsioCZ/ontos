import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { PublisherConnection, authorityTransaction } from '../application-composition-publication-backend.mts';
import { fileURLToPath } from 'node:url';
import { NodeServices } from '@effect/platform-node';
import { FileSystem, ConfigProvider, Deferred, Effect, Exit, Fiber, Layer, Logger, Schema } from 'effect';
import { scanAccessCatalogSource } from '../authorization-catalog.mts';
import { withOwnerLocalImportSources } from '../stage-access-catalog.mts';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { ApplicationCompositionAuthorityError } from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import {
  ApplicationCompositionAuthorityAdminDatabaseLive,
  runPublicationMigrator,
  withApplicationCompositionRelease,
  withApplicationCompositionPublicationProgress,
  withApplicationCompositionPublicationLock,
  withApplicationCompositionReadinessDeadline,
} from '../application-composition-authority-publication.mts';

const runtimeUrl = 'postgresql://ontos_runtime:runtime-test-secret@127.0.0.1:5432/publication';
const adminUrl = 'postgresql://ontos_admin:admin-test-secret@127.0.0.1:5432/publication';
const DURABLE_DRAIN_PHASE = 'drain durable workflows';
const DRAIN_IDENTIFIERS_MESSAGE = 'drain identifiers';

it.effect('requires explicit distinct valid runtime and admin identities without leaking credentials', () =>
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
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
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

it.effect('reports the exact waiting phase and blockers every 30 seconds, then stops after success', () =>
  Effect.gen(function* publicationHeartbeatLifecycle() {
    const messages: unknown[] = [];
    const logger = Logger.layer([Logger.make(({ message }) => messages.push(message))]);
    const finished = yield* Deferred.make<string>();
    const fiber = yield* withApplicationCompositionPublicationProgress(
      DURABLE_DRAIN_PHASE,
      Deferred.await(finished),
      Effect.logInfo(DRAIN_IDENTIFIERS_MESSAGE, { workId: 'test-work-id' }),
    ).pipe(Effect.provide(logger), Effect.forkChild);
    yield* TestClock.adjust('29 seconds');
    expect(messages).toEqual([['Application Composition publication started', { phase: DURABLE_DRAIN_PHASE }]]);
    yield* TestClock.adjust('1 second');
    expect(messages).toContainEqual(['Application Composition publication waiting', { phase: DURABLE_DRAIN_PHASE }]);
    expect(messages).toContainEqual([DRAIN_IDENTIFIERS_MESSAGE, { workId: 'test-work-id' }]);
    yield* TestClock.adjust('30 seconds');
    expect(
      messages.filter((message) => Array.isArray(message) && message[0] === DRAIN_IDENTIFIERS_MESSAGE),
    ).toHaveLength(2);
    yield* Deferred.succeed(finished, 'published');
    expect(yield* Fiber.join(fiber)).toBe('published');
    expect(messages.at(-1)).toEqual(['Application Composition publication completed', { phase: DURABLE_DRAIN_PHASE }]);
    const count = messages.length;
    yield* TestClock.adjust('60 seconds');
    expect(messages).toHaveLength(count);
  }),
);

it.effect('preserves publication failures and cancels heartbeats without claiming completion', () =>
  Effect.gen(function* failedPublicationHeartbeat() {
    const messages: unknown[] = [];
    const logger = Logger.layer([Logger.make(({ message }) => messages.push(message))]);
    const failure = new ApplicationCompositionAuthorityError({
      code: 'application_composition_authority_unavailable',
      reason: 'publication failed',
    });
    const result = yield* withApplicationCompositionPublicationProgress('provider write', Effect.fail(failure)).pipe(
      Effect.provide(logger),
      Effect.flip,
    );
    expect(result).toBe(failure);
    const fiber = yield* withApplicationCompositionPublicationProgress('publication lock', Effect.never).pipe(
      Effect.provide(logger),
      Effect.forkChild,
    );
    yield* TestClock.adjust('30 seconds');
    expect(messages).toContainEqual(['Application Composition publication waiting', { phase: 'publication lock' }]);
    yield* Fiber.interrupt(fiber);
    const count = messages.length;
    yield* TestClock.adjust('60 seconds');
    expect(messages).toHaveLength(count);
    expect(
      messages.some(
        (message) => Array.isArray(message) && message[0] === 'Application Composition publication completed',
      ),
    ).toBe(false);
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

it.effect('admits the published workload-only actions without a role grant', () =>
  expectWorkloadOnlyActions.pipe(Effect.provide(NodeServices.layer)),
);

for (const outcome of ['rollback', 'uncertain commit', 'successful commit'] as const) {
  it.effect(`retains the ${outcome} outcome when publication unlock fails`, () =>
    Effect.gen(function* publicationUnlockFailure() {
      const statements: string[] = [];
      const unlock = new SqlError({ reason: new UnknownError({ cause: adminUrl }) });
      const commit = new SqlError({ reason: new UnknownError({ cause: runtimeUrl }) });
      const rejected = new ApplicationCompositionAuthorityError({
        code: 'application_composition_authority_unavailable',
        reason: 'rejected',
      });
      const executor = yield* makeTestDatabase((sql) => {
        if (sql.includes('1879048192') || sql.includes('pg_catalog.pg_locks')) {
          return Effect.succeed([{ ok: true }]);
        }
        if (sql.includes('from pg_locks')) {
          return Effect.succeed([{ held: true }]);
        }
        if (sql.includes('pg_advisory_unlock')) {
          statements.push('unlock');
          return Effect.fail(unlock);
        }

        if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) {
          statements.push(sql);
        }
        if (sql === 'COMMIT' && outcome === 'uncertain commit') {
          return Effect.fail(commit);
        }
        return Effect.succeed([]);
      });
      const failure = yield* withApplicationCompositionPublicationLock(
        authorityTransaction(executor, () => (outcome === 'rollback' ? Effect.fail(rejected) : Effect.void)),
      ).pipe(
        Effect.provideService(PublisherConnection, (client) =>
          Effect.acquireRelease(client.reserve, () =>
            Effect.sync(() => {
              statements.push('dispose');
            }),
          ),
        ),
        Effect.provideService(CoreDatabase, { executor }),
        Effect.flip,
      );
      expect(statements).toEqual(['BEGIN', outcome === 'rollback' ? 'ROLLBACK' : 'COMMIT', 'unlock', 'dispose']);
      expect(failure).toBeInstanceOf(ApplicationCompositionAuthorityError);
      if (!Schema.is(ApplicationCompositionAuthorityError)(failure)) {
        return;
      }
      expect(failure.reason).not.toContain('test-secret');
      if (outcome === 'successful commit') {
        expect(failure.cause).toBe(unlock);
        expect(failure.reason).not.toContain('publication failed');
      } else {
        expect(failure.cause).toMatchObject({
          cleanup: { cause: unlock },
          primary: { reasons: [outcome === 'rollback' ? { error: rejected } : { error: commit }] },
        });
      }
    }),
  );
}

const DRAIN_FAILURE = 'drain failure';
const REVOCATION_FAILURE = 'revocation failure';
for (const outcome of ['success', 'child failure', DRAIN_FAILURE, REVOCATION_FAILURE]) {
  it.effect(`fences the release child and disposes its publisher on ${outcome}`, () =>
    Effect.gen(function* fencedRelease() {
      const events: string[] = [];
      const executor = yield* makeTestDatabase((statement) =>
        Effect.sync(() => {
          if (statement.includes('pg_advisory_lock(')) {
            events.push('lock');
          }
          if (statement.includes('pg_catalog.pg_locks')) {
            events.push('check');
            return [{ held: outcome !== DRAIN_FAILURE }];
          }
          if (statement.includes('pg_advisory_unlock(1879048193,')) {
            events.push('revoke');
            return [{ released: outcome !== REVOCATION_FAILURE }];
          }
          if (statement.includes('pg_advisory_unlock(hashtextextended')) {
            events.push('unlock');
          }
          return [{ ok: true }];
        }),
      );
      const success = yield* withApplicationCompositionRelease('release')((session) =>
        runPublicationMigrator(session, (attempt) =>
          Effect.gen(function* child() {
            expect(/^[a-f0-9]{32}$/u.test(attempt)).toBe(true);
            events.push('child');
            return yield* outcome === 'child failure' ? Effect.fail('child failed') : Effect.void;
          }),
        ).pipe(Effect.tap(() => Effect.sync(() => events.push('promote')))),
      ).pipe(
        Effect.provideService(PublisherConnection, (client) =>
          Effect.acquireRelease(client.reserve, () =>
            Effect.sync(() => {
              events.push('dispose');
            }),
          ),
        ),
        Effect.provideService(CoreDatabase, { executor }),
        Effect.exit,
      );
      expect(Exit.isSuccess(success)).toBe(outcome === 'success');
      expect(events).toEqual(
        outcome === DRAIN_FAILURE
          ? ['lock', 'check', 'dispose']
          : [
              'lock',
              'check',
              'check',
              'child',
              'revoke',
              ...(outcome === 'success' ? ['promote'] : []),
              ...(outcome === REVOCATION_FAILURE ? [] : ['unlock']),
              'dispose',
            ],
      );
    }),
  );
}
