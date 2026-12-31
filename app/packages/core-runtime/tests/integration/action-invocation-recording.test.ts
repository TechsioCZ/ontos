/**
 * Recording an Action invocation under row-level security: the dedicated Party request login, whose scope only a
 * registered gateway grant establishes, through two PostgreSQL sessions.
 */
import { NodeCrypto } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Deferred, Effect, Fiber, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { ActionInvocationPersistenceError } from '../../src/actions/errors.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { makeActionRepository } from '../../src/actions/repository.ts';
import type { ActionInvocationScopeExecutor } from '../../src/actions/repository.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { loadDatabaseConnectionPair, loadDatabaseIdentityConnections } from '../../src/db/config.ts';
import { actionInvocations, coreRelations } from '../../src/db/schema.ts';
import { installOperationalScope } from '../../src/db/scoped-transaction.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import {
  addTestGatewayScopeGrantCleanup,
  registerTestGatewayScopeGrant,
} from '../../src/testing/gateway-scope-grant.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';
import {
  FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
  FIXTURE_REQUEST_IDENTITY,
  testDatabaseIdentityConnection,
} from '../support/database-identities.ts';
import { makeObservedRecording, observeBlocked } from '../support/observed-recording.ts';

const audience = 'party-registry';
const actionKey = 'party.registry.invocation-recording-fixture';
const idempotencyKey = 'invocation-recording-race';
const requestHash = 'a'.repeat(64);
const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const sessionWaitsFor = (admin: PgClient.PgClient, blocker: number, waiter: number) => () =>
  admin
    .unsafe<{ readonly blocked: boolean }>('select $1::integer = any(pg_blocking_pids($2::integer)) as blocked', [
      blocker,
      waiter,
    ])
    .pipe(Effect.map(([status]) => status?.blocked === true));

const fixture = Effect.gen(function* invocationRecordingFixture() {
  const party = yield* loadDatabaseConnectionPair({ identity: FIXTURE_REQUEST_IDENTITY });
  const identities = yield* loadDatabaseIdentityConnections({ enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT });
  const admin = yield* makeTestPgClient(party.admin.connectionString);
  const issuer = yield* makeTestPgClient(
    testDatabaseIdentityConnection(identities, 'shell_gateway_issuer').connectionString,
  );
  const database = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(party.runtime.connectionString, { maxConnections: 2 }),
    coreRelations,
  );
  const tenantId = yield* nextUuid;
  const principalId = yield* nextUuid;
  const authBindingId = yield* nextUuid;
  const companyId = yield* nextUuid;
  const otherCompanyId = yield* nextUuid;
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanFixture() {
      yield* admin.unsafe('delete from core.action_invocations where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.principal_auth_bindings where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.principals where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.legal_entities where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.tenants where tenant_id = $1', [tenantId]);
    }).pipe(Effect.orDie),
  );
  yield* addTestGatewayScopeGrantCleanup(admin, [tenantId]);
  yield* admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Recording tenant', 'active', 'en')`,
    [tenantId, `recording-${tenantId}`],
  );
  yield* admin.unsafe(
    `insert into core.principals (principal_id, tenant_id, kind, display_name, status) values ($1, $2, 'human', 'Recording principal', 'active')`,
    [principalId, tenantId],
  );
  yield* admin.unsafe(
    `insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, provider_subject_id, subject_type, status) values ($1, $2, $3, 'recording.fixture', 'better_auth', $4, 'user', 'active')`,
    [authBindingId, tenantId, principalId, authBindingId],
  );
  for (const id of [companyId, otherCompanyId]) {
    yield* admin.unsafe(
      `insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status) values ($1, $2, 'Recording company', 'CZ', $3, 'active')`,
      [id, tenantId, `recording-${id}`],
    );
  }

  /** The operational scope of one company, established by its own registered grant. */
  const companyScope = Effect.fn(function* companyScope(legalEntityId: string) {
    const { assertion } = yield* registerTestGatewayScopeGrant(
      issuer,
      { audience, legalEntityId, principalId, tenantId },
      FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
    );
    const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId,
      authContextRef: `better-auth-session:${authBindingId}`,
      authMethod: 'session',
      legalEntityId,
      principalId,
      tenantId,
    });
    // Provenance is attached to the exact scope object, so the gateway marking comes last.
    const scope: OperationalScope = trustVerifiedGatewayPrincipalContext(
      { ...principal, correlationId: 'invocation-recording' },
      'a'.repeat(64),
      { assertion, audience },
    );
    return scope;
  });

  const repository = makeActionRepository(yield* SecureRandom.SecureRandom);
  const scopedExecutor = (scope: OperationalScope): ActionInvocationScopeExecutor => ({
    transaction: (body) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
          Effect.andThen(body(transaction)),
        ),
      ),
  });
  /** Records the one request in a session of its own, which commits only after `beforeCommit`. */
  const record = Effect.fn(function* startRecording(scope: OperationalScope, beforeCommit: Effect.Effect<unknown>) {
    const { observe, signalsOf } = yield* makeObservedRecording(beforeCommit);
    const fiber = yield* repository
      .createOrResolveInvocation(observe(scopedExecutor(scope)), {
        actionKey,
        idempotencyKey,
        principal: scope,
        requestHash,
        transport: { correlationId: 'invocation-recording' },
      })
      .pipe(Effect.forkScoped);
    return { ...signalsOf(fiber), fiber };
  });
  /** The invocations the request login itself sees in a scope, asked without any filter. */
  const visibleIn = (scope: OperationalScope) =>
    database.transaction((transaction) =>
      installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
        Effect.andThen(
          transaction
            .select({ actionInvocationId: actionInvocations.actionInvocationId })
            .from(actionInvocations)
            .orderBy(actionInvocations.actionInvocationId),
        ),
      ),
    );
  return { admin, companyId, companyScope, otherCompanyId, record, tenantId, visibleIn };
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('Recording an Action invocation under RLS', (suite) => {
  suite.effect('answers the invocation a concurrent session commits, and shows it to no other company', () =>
    Effect.gen(function* concurrentRecordingUnderRls() {
      const { admin, companyId, companyScope, otherCompanyId, record, tenantId, visibleIn } = yield* fixture;
      const scope = yield* companyScope(companyId);
      const release = yield* Deferred.make<null>();
      yield* Effect.gen(function* raceTwoSessions() {
        const winner = yield* record(scope, Deferred.await(release));
        yield* winner.inserted;
        const loser = yield* record(scope, Effect.void);
        const [winnerPid, loserPid] = [yield* winner.session, yield* loser.session];
        expect(loserPid).not.toBe(winnerPid);
        const blocked = yield* observeBlocked(sessionWaitsFor(admin, winnerPid, loserPid));
        expect(blocked).toBe(true);

        yield* Deferred.succeed(release, null);
        const recorded = yield* Fiber.join(winner.fiber);
        expect(recorded).toMatchObject({ completedAt: null, requestHash, status: 'received' });
        // Its own insert found the conflict; the row it answers is the committed one, read under its own scope.
        expect(yield* Fiber.join(loser.fiber)).toEqual(recorded);
        // A later retry finds it in the first statement.
        const retry = yield* record(scope, Effect.void);
        expect(yield* Fiber.join(retry.fiber)).toEqual(recorded);
        expect(yield* visibleIn(scope)).toEqual([{ actionInvocationId: recorded.actionInvocationId }]);

        // The key is unique for the principal in the whole tenant, so another company of the same principal meets
        // the conflict too. Its scope cannot see the row: it fails and is never answered with it.
        const otherScope = yield* companyScope(otherCompanyId);
        expect(yield* visibleIn(otherScope)).toEqual([]);
        const refused = yield* record(otherScope, Effect.void);
        const refusal = yield* refused.fiber.pipe(Fiber.join, Effect.flip);
        expect(Schema.is(ActionInvocationPersistenceError)(refusal)).toBe(true);
        const rows = yield* admin.unsafe(
          'select action_invocation_id::text as id, legal_entity_id::text as company from core.action_invocations where tenant_id = $1',
          [tenantId],
        );
        expect(rows).toEqual([{ company: companyId, id: recorded.actionInvocationId }]);
      }).pipe(Effect.ensuring(Deferred.succeed(release, null)));
    }),
  );
});
