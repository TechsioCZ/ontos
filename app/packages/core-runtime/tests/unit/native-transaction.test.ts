import { registeredGatewayRecoveryPrincipal } from '../support/registered-gateway-recovery.ts';
import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Cause, Context, Deferred, DateTime, Effect, Exit, Fiber, Match, Predicate, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';

import type { ActionTransportMetadata } from '../../src/actions/context.ts';
import {
  ActionInvocationPersistenceError,
  ActionTransactionError,
  getActionInvocationPersistenceErrorCause,
} from '../../src/actions/errors.ts';
import { makeActionRepository, recoverSqlTransactionError } from '../../src/actions/repository.ts';
import { getActionTransactionErrorCause } from '../../src/actions/transaction-error.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { installOperationalScope } from '../../src/db/scoped-transaction.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../../src/db/types.ts';
import { makeOperationalScopeRepository } from '../../src/operations/context.ts';
import type { OperationContextUnavailable } from '../../src/operations/errors.ts';
import type { ReadEvidencePersistenceError } from '../../src/reads/errors.ts';
import { persistScopedReadEvidence } from '../../src/reads/repository.ts';
import { makeTestDatabase } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT, FIXTURE_REQUEST_IDENTITY } from '../support/database-identities.ts';

const installAndReadScopeSql =
  "select current_user::text as role, set_config('ontos.tenant_id', $1, true) as tenant_id, set_config('ontos.legal_entity_id', $2, true) as legal_entity_id";
/** A gateway-grant login: its first scope statement answers the connected role, whatever the script does after it. */
const makeGatewayTestDatabase = (execute: Parameters<typeof makeTestDatabase>[0]) =>
  makeTestDatabase(
    (statement, params) =>
      statement === installAndReadScopeSql
        ? Effect.succeed([{ legal_entity_id: params[1], role: FIXTURE_REQUEST_IDENTITY.role, tenant_id: params[0] }])
        : execute(statement, params),
    { currentRole: FIXTURE_REQUEST_IDENTITY.role },
  );

// Failures and defects a retained cause records, so a test can prove which SQL error recovery kept.
const retainedFailures = (cause: Cause.Cause<never> | undefined): readonly unknown[] =>
  (cause?.reasons ?? []).flatMap((reason) => {
    if (Cause.isFailReason(reason)) {
      return [reason.error];
    }
    return Cause.isDieReason(reason) ? [reason.defect] : [];
  });

/**
 * The binding columns and the issuing-company source one scope lookup must read for its audience. The
 * agent-key fence reads the acting principal's kind and takes the issuing company from the hardened
 * attestation routine for a gateway-grant role; the shared runtime cannot read that evidence itself,
 * so it derives the company from the binding's own successful creation audit.
 */
const expectScopeLookup = (
  lookup: { readonly params: readonly unknown[]; readonly sql: string } | undefined,
  principal: { readonly authBindingId: string | undefined; readonly principalId: string; readonly tenantId: string },
  gatewayGrant: boolean,
) => {
  expect(lookup?.sql).toContain('from "core"."tenants"');
  for (const column of [
    'authentication_namespace_id',
    'principal_id',
    'binding_revision',
    'revoked_at',
    'status',
    'subject_type',
    'tenant_id',
  ]) {
    expect(lookup?.sql).toContain(`"principal_auth_bindings"."${column}"`);
  }
  expect(lookup?.sql).toContain('"principals"."kind"');
  if (gatewayGrant) {
    expect(lookup?.sql).toContain('trust.auth_binding_issuing_legal_entity(');
    expect(lookup?.sql).not.toContain('"core"."audit_events"');
  } else {
    expect(lookup?.sql).not.toContain('trust.auth_binding_issuing_legal_entity(');
    expect(lookup?.sql).toContain('"core"."audit_events"');
  }
  const expectedParams = gatewayGrant
    ? [
        principal.authBindingId,
        principal.principalId,
        principal.principalId,
        '00000000-0000-0000-0000-000000000000',
        principal.tenantId,
        principal.authBindingId,
        '00000000-0000-0000-0000-000000000000',
        principal.tenantId,
        1,
      ]
    : [
        principal.principalId,
        '00000000-0000-0000-0000-000000000000',
        principal.tenantId,
        principal.authBindingId,
        'action.executed',
        'succeeded',
        '00000000-0000-0000-0000-000000000000',
        principal.tenantId,
        1,
      ];
  expect(lookup?.params).toEqual(expectedParams);
};

const establishGatewayScopeSql =
  "select established_tenant_id::text as tenant_id, coalesce(established_legal_entity_id::text, '') as legal_entity_id from trust.establish_gateway_scope($1)";
const readGatewayScopeSql =
  "select current_user::text as role, coalesce(trust.current_tenant_id()::text, '') as tenant_id, coalesce(trust.current_legal_entity_id()::text, '') as legal_entity_id";

const scopedPrincipal = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:sql-finalizer',
    authMethod: 'session',
    correlationId: 'sql-finalizer-test',
    principalId: '10000000-0000-4000-8000-000000000001',
    tenantId: '20000000-0000-4000-8000-000000000001',
  },
  'a'.repeat(64),
  { assertion: Redacted.make('verified-finalizer-test-assertion'), audience: 'party-registry' },
);

for (const [audience, role, gatewayGrant] of [
  ['party-registry', 'party_registry_runtime', true],
  ['catalog', 'ontos_runtime', false],
] as const) {
  it.effect(`scope admission uses the manifest authority and identity attestation for ${audience}`, () =>
    Effect.gen(function* audienceScopedAdmission() {
      const principal = trustVerifiedGatewayPrincipalContext(scopedPrincipal, 'a'.repeat(64), {
        assertion: Redacted.make('verified-audience-test-assertion'),
        audience,
      });
      const statements: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
      const executor = yield* makeTestDatabase(
        (statement, params) => {
          statements.push({ params, sql: statement });
          return Effect.succeed(
            statement.includes('from "core"."tenants"')
              ? []
              : [{ legal_entity_id: '', role, tenant_id: principal.tenantId }],
          );
        },
        { currentRole: role },
      );

      yield* makeOperationalScopeRepository({ executor }, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).load(principal);

      // A gateway grant establishes its scope, then reads the database-derived scope back; a session-setting
      // role installs its scope and reads back the connected role in one statement.
      expect(statements.slice(0, -2)).toEqual(
        gatewayGrant
          ? [
              { params: [], sql: 'BEGIN' },
              { params: [principal.tenantId, ''], sql: installAndReadScopeSql },
              { params: ['verified-audience-test-assertion'], sql: establishGatewayScopeSql },
              { params: [], sql: readGatewayScopeSql },
            ]
          : [
              { params: [], sql: 'BEGIN' },
              { params: [principal.tenantId, ''], sql: installAndReadScopeSql },
            ],
      );
      expect(statements).toHaveLength(gatewayGrant ? 6 : 4);
      expectScopeLookup(statements.at(-2), principal, gatewayGrant);
      expect(statements.at(-1)?.sql).toBe('COMMIT');
    }),
  );

  // Main's design: the shared runtime login installs a genuine gateway context with its own session authority
  // (scoped-transaction.test.ts), so only a foreign gateway login is a wrong authority role.
  for (const [refusal, installedRole, installedTenant, installedCompany] of [
    ...(gatewayGrant
      ? []
      : [['wrong authority role', 'party_registry_runtime', scopedPrincipal.tenantId, ''] as const]),
    ['unknown role', 'unknown_runtime', scopedPrincipal.tenantId, ''],
    ['foreign tenant', role, '20000000-0000-4000-8000-000000000002', ''],
    ['unexpected company', role, scopedPrincipal.tenantId, '30000000-0000-4000-8000-000000000002'],
  ] as const) {
    it.effect(`scope admission refuses ${refusal} before principal lookup for ${audience}`, () =>
      Effect.gen(function* refuseUnattestedScope() {
        const principal = trustVerifiedGatewayPrincipalContext(scopedPrincipal, 'a'.repeat(64), {
          assertion: Redacted.make('verified-audience-test-assertion'),
          audience,
        });
        const statements: string[] = [];
        const executor = yield* makeTestDatabase(
          (statement) => {
            statements.push(statement);
            return Effect.succeed([
              { legal_entity_id: installedCompany, role: installedRole, tenant_id: installedTenant },
            ]);
          },
          { currentRole: installedRole },
        );
        const failure = yield* makeOperationalScopeRepository({ executor }, FIXTURE_DATABASE_IDENTITY_ENROLLMENT)
          .load(principal)
          .pipe(Effect.flip);
        expect(Predicate.isTagged(failure, 'OperationContextUnavailable')).toBe(true);
        // The first statement answers the connected role with the settings: a login with another authority is refused
        // there, before any grant. The gateway grant then refuses its verification read; the session-setting role
        // refuses the row that first statement answered.
        const grantStatements =
          gatewayGrant && installedRole === role ? [establishGatewayScopeSql, readGatewayScopeSql] : [];
        expect(statements).toEqual(['BEGIN', installAndReadScopeSql, ...grantStatements, 'ROLLBACK']);
        expect(statements.some((statement) => statement.includes('from "core"."tenants"'))).toBe(false);
      }),
    );
  }
}

// The connected role, not the assertion's audience, picks the issuing-company source. Shell revalidates a Party
// assertion on the shared runtime login, which may not execute the attestation routine; only the dedicated
// gateway-grant role, which cannot read the audit evidence, uses it.
for (const [connectedRole, gatewayGrant] of [
  ['ontos_runtime', false],
  [FIXTURE_REQUEST_IDENTITY.role, true],
] as const) {
  it.effect(`a party-registry assertion on ${connectedRole} reads the issuing company its role is granted`, () =>
    Effect.gen(function* connectedRoleChoosesIssuingCompanySource() {
      const statements: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
      const executor = yield* makeTestDatabase(
        (statement, params) => {
          statements.push({ params, sql: statement });
          return Effect.succeed(
            statement.includes('from "core"."tenants"')
              ? []
              : [{ legal_entity_id: '', role: connectedRole, tenant_id: scopedPrincipal.tenantId }],
          );
        },
        { currentRole: connectedRole },
      );

      yield* makeOperationalScopeRepository({ executor }, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).load(scopedPrincipal);

      expect(statements.map(({ sql: statementSql }) => statementSql).slice(0, -2)).toEqual(
        gatewayGrant
          ? ['BEGIN', installAndReadScopeSql, establishGatewayScopeSql, readGatewayScopeSql]
          : ['BEGIN', installAndReadScopeSql],
      );
      expectScopeLookup(statements.at(-2), scopedPrincipal, gatewayGrant);
      expect(statements.at(-1)?.sql).toBe('COMMIT');
    }),
  );
}

for (const boundary of ['context', 'evidence'] as const) {
  const run = (
    executor: CoreDatabaseExecutor,
  ): Effect.Effect<void, OperationContextUnavailable | ReadEvidencePersistenceError> =>
    boundary === 'context'
      ? makeOperationalScopeRepository({ executor }, FIXTURE_DATABASE_IDENTITY_ENROLLMENT)
          .load(scopedPrincipal)
          .pipe(Effect.asVoid)
      : persistScopedReadEvidence(
          executor,
          {
            accessKind: 'list',
            captureMode: 'metadata_only',
            outcome: 'denied',
            outcomeCode: 'permission_denied',
            outcomeStage: 'authz',
            policyKey: 'test.read.v1',
            readKey: 'test.read',
            resultCount: 0,
            scope: scopedPrincipal,
            servingModuleKey: 'core.shell',
          },
          FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
        );

  for (const phase of ['BEGIN', 'COMMIT', 'ROLLBACK', 'RELEASE SAVEPOINT', 'ROLLBACK TO SAVEPOINT'] as const) {
    it.effect(`scoped ${boundary} maps native ${phase} failures to its declared persistence error`, () =>
      Effect.gen(function* classifyScopedSettlement() {
        const failure = new SqlError({ reason: new ConnectionError({ cause: new Error(`${phase} failed`) }) });
        const events: string[] = [];
        const executor = yield* makeGatewayTestDatabase((statement) => {
          events.push(statement);
          const failingControl = phase.includes('SAVEPOINT') ? statement.startsWith(phase) : statement === phase;
          const failingBody =
            phase.startsWith('ROLLBACK') &&
            (statement.includes('from "core"."tenants"') || statement.startsWith('insert into'));
          if (failingControl || failingBody) {
            return Effect.fail(failure);
          }
          return Effect.succeed(
            statement.includes('trust.')
              ? [
                  {
                    legal_entity_id: '',
                    operation_at: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
                    role: 'party_registry_runtime',
                    tenant_id: scopedPrincipal.tenantId,
                  },
                ]
              : [],
          );
        });
        const error = yield* Effect.flip(
          phase.includes('SAVEPOINT') ? executor.transaction(() => run(executor)) : run(executor),
        );
        expect(
          Predicate.isTagged(
            error,
            boundary === 'context' ? 'OperationContextUnavailable' : 'ReadEvidencePersistenceError',
          ),
        ).toBe(true);
        expect(events.some((statement) => statement.startsWith(phase))).toBe(true);
      }),
    );
  }

  it.effect(`scoped ${boundary} preserves unrelated settlement defects`, () =>
    Effect.gen(function* preserveUnrelatedSettlementDefect() {
      const defect = new Error('unexpected settlement defect');
      const executor = yield* makeGatewayTestDatabase((statement) => {
        if (statement === 'COMMIT') {
          return Effect.die(defect);
        }
        return Effect.succeed(
          statement.includes('trust.')
            ? [
                {
                  legal_entity_id: '',
                  operation_at: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
                  role: 'party_registry_runtime',
                  tenant_id: scopedPrincipal.tenantId,
                },
              ]
            : [],
        );
      });
      const exit = yield* Effect.exit(run(executor));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === defect)).toBe(true);
      }
    }),
  );

  it.effect(`scoped ${boundary} preserves unrelated rollback defects beside promoted SQL failures`, () =>
    Effect.gen(function* preserveUnrelatedRollbackDefect() {
      const defect = new Error('unexpected rollback defect');
      const sqlFailure = new SqlError({ reason: new ConnectionError({ cause: new Error('body query failed') }) });
      const events: string[] = [];
      const executor = yield* makeGatewayTestDatabase((statement) => {
        events.push(statement);
        if (statement === 'ROLLBACK') {
          return Effect.die(defect);
        }
        if (statement.includes('from "core"."tenants"') || statement.startsWith('insert into')) {
          return Effect.fail(sqlFailure);
        }
        return Effect.succeed(
          statement.includes('trust.')
            ? [
                {
                  legal_entity_id: '',
                  operation_at: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
                  role: 'party_registry_runtime',
                  tenant_id: scopedPrincipal.tenantId,
                },
              ]
            : [],
        );
      });
      const exit = yield* Effect.exit(run(executor));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === defect)).toBe(true);
      }
      expect(events).toContain('ROLLBACK');
    }),
  );
}

const ActionSettlementBoundarySchema = Schema.Literals([
  'create',
  'resolve',
  'permission-denial',
  'policy-denial',
  'recorded-rejection',
]);

it.layer(NodeCrypto.layer)('Action transaction settlement', (suite) => {
  for (const boundary of ActionSettlementBoundarySchema.literals) {
    for (const rollback of ['sql-failure', 'defect'] as const) {
      suite.effect(
        `Action ${boundary} with a query failure ${rollback === 'sql-failure' ? 'recovers SQL rollback failure' : 'preserves rollback defects'}`,
        () =>
          Effect.gen(function* classifyActionRollback() {
            const sqlFailure = new SqlError({ reason: new ConnectionError({ cause: new Error('query failed') }) });
            const rollbackFailure = new SqlError({
              reason: new ConnectionError({ cause: new Error('rollback failed') }),
            });
            const defect = new Error('unexpected rollback defect');
            const events: string[] = [];
            const executor = yield* makeGatewayTestDatabase((statement) => {
              events.push(statement);
              if (statement === 'BEGIN') {
                return Effect.succeed([]);
              }
              if (statement === 'ROLLBACK') {
                return rollback === 'sql-failure' ? Effect.fail(rollbackFailure) : Effect.die(defect);
              }
              return Effect.fail(sqlFailure);
            });
            const repository = makeActionRepository(yield* SecureRandom.SecureRandom);
            const transport: ActionTransportMetadata = { correlationId: 'settlement-test' };
            const input = {
              actionInvocationId: '30000000-0000-4000-8000-000000000001',
              actionKey: 'test.settlement',
              auditProfile: 'sensitive',
              principal: scopedPrincipal,
              transport,
            } as const;
            const loadRecordedRejection = (transaction: CoreTransaction) =>
              repository.loadRecordedRejection(transaction, input.actionInvocationId);
            const run = Match.value(boundary).pipe(
              Match.when('create', () =>
                repository.createOrResolveInvocation(executor, {
                  ...input,
                  idempotencyKey: transport.idempotencyKey,
                  requestHash: 'a'.repeat(64),
                }),
              ),
              Match.when('resolve', () =>
                repository.resolveInvocation(executor, {
                  invocationId: input.actionInvocationId,
                  principal: scopedPrincipal,
                }),
              ),
              Match.when('permission-denial', () => repository.rejectPermissionDenied(executor, input)),
              Match.when('policy-denial', () =>
                repository.finalizePolicyDenial(executor, {
                  ...input,
                  policy: { policyKey: 'test.policy.v1', scope: 'global' },
                  reasonCode: 'test_denied',
                }),
              ),
              Match.when('recorded-rejection', () =>
                executor.transaction(loadRecordedRejection).pipe(recoverSqlTransactionError),
              ),
              Match.exhaustive,
              Effect.asVoid,
            );
            if (rollback === 'sql-failure') {
              const error = yield* Effect.flip(run);
              if (boundary === 'recorded-rejection') {
                expect(error).toBe(rollbackFailure);
              } else if (boundary === 'permission-denial') {
                expect(Schema.is(ActionTransactionError)(error)).toBe(true);
                if (Schema.is(ActionTransactionError)(error)) {
                  const failures = error.pipe(getActionTransactionErrorCause, retainedFailures);
                  expect(failures).toHaveLength(1);
                  expect(failures[0]).toBe(rollbackFailure);
                }
              } else {
                expect(Schema.is(ActionInvocationPersistenceError)(error)).toBe(true);
                if (Schema.is(ActionInvocationPersistenceError)(error)) {
                  const failures = error.pipe(getActionInvocationPersistenceErrorCause, retainedFailures);
                  expect(failures).toHaveLength(1);
                  expect(failures[0]).toBe(rollbackFailure);
                }
              }
            } else {
              const exit = yield* Effect.exit(run);
              expect(Exit.isFailure(exit)).toBe(true);
              if (Exit.isFailure(exit)) {
                expect(exit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === defect)).toBe(
                  true,
                );
              }
            }
            expect(events).toContain('ROLLBACK');
            expect(
              events.some((statement) =>
                statement.includes(
                  boundary === 'recorded-rejection' ? '"core"."audit_events"' : '"core"."action_invocations"',
                ),
              ),
            ).toBe(true);
          }),
      );
    }
  }
});

it.effect('scoped evidence recovers failed scope installation beside a failed rollback', () =>
  Effect.gen(function* classifyScopeRollback() {
    const failure = new SqlError({ reason: new ConnectionError({ cause: new Error('scope and rollback failed') }) });
    const events: string[] = [];
    const executor = yield* makeGatewayTestDatabase((statement) => {
      events.push(statement);
      return statement === 'BEGIN' ? Effect.succeed([]) : Effect.fail(failure);
    });
    const error = yield* Effect.flip(
      executor
        .transaction((transaction) =>
          installOperationalScope(transaction, scopedPrincipal, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
        )
        .pipe(recoverSqlTransactionError),
    );
    expect(error).toBe(failure);
    expect(events).toContain('ROLLBACK');
    expect(events.some((statement) => statement.includes('trust.establish_gateway_scope'))).toBe(true);
  }),
);

const harness = Effect.fn(function* makeHarness(
  settle: (statement: string) => Effect.Effect<void, SqlError> = () => Effect.void,
) {
  const events: string[] = [];
  const executor = yield* makeGatewayTestDatabase((statement) =>
    Effect.gen(function* execute() {
      events.push(statement);
      yield* settle(statement);
      return [];
    }),
  );
  return { events, executor };
});

it.effect('native transactions preserve caller services and execute the body once', () =>
  Effect.gen(function* preserveCallerServices() {
    class Service extends Context.Service<Service, { readonly value: object }>()(
      '@app/core-runtime/tests/unit/native-transaction.test/Service',
    ) {}
    const service = { value: {} };
    const h = yield* harness();
    let calls = 0;
    const value = yield* h.executor
      .transaction(() => {
        calls += 1;
        return Service.pipe(Effect.map((current) => current.value));
      })
      .pipe(Effect.provideService(Service, service));
    expect(value).toBe(service.value);
    expect(calls).toBe(1);
    expect(h.events).toEqual(['BEGIN', 'COMMIT']);
  }),
);

it.effect('native isolation configuration precedes transaction queries', () =>
  Effect.gen(function* configureIsolation() {
    const h = yield* harness();
    yield* h.executor.transaction((transaction) =>
      Effect.gen(function* snapshot() {
        yield* transaction.setTransaction({
          accessMode: 'read only',
          isolationLevel: 'repeatable read',
        });
        yield* transaction.execute(sql`select 1`, 'objects');
      }),
    );
    expect(h.events).toEqual([
      'BEGIN',
      'set transaction isolation level repeatable read read only',
      'select 1',
      'COMMIT',
    ]);
  }),
);

for (const [name, cause] of [
  ['typed failure', Cause.fail({ _tag: 'ExpectedFailure', identity: {} })],
  ['defect', Cause.die(new Error('body defect'))],
] as const) {
  it.effect(`native ${name} rolls back with the original cause`, () =>
    Effect.gen(function* rollbackOriginalCause() {
      const h = yield* harness();
      const exit = yield* Effect.exit(h.executor.transaction(() => Effect.failCause(cause)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) {
        throw new Error('Expected assertion to hold');
      }
      expect(exit.cause).toEqual(cause);
      expect(h.events).toEqual(['BEGIN', 'ROLLBACK']);
    }),
  );
}

it.effect('a synchronous body construction throw rolls back', () =>
  Effect.gen(function* rollbackConstructionThrow() {
    const h = yield* harness();
    const defect = new Error('construction defect');
    const exit = yield* Effect.exit(
      h.executor.transaction((): Effect.Effect<never> => {
        throw defect;
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) {
      throw new Error('Expected assertion to hold');
    }
    expect(exit.cause).toEqual(Cause.die(defect));
    expect(h.events).toEqual(['BEGIN', 'ROLLBACK']);
  }),
);

// Effect SQL keeps a failed COMMIT as its typed SqlError and turns a failed ROLLBACK into a defect.
const surfacesSettlementFailure = (cause: Cause.Cause<unknown>, phase: string, failure: SqlError): boolean =>
  cause.reasons.some((reason) =>
    phase === 'COMMIT'
      ? Cause.isFailReason(reason) && reason.error === failure
      : Cause.isDieReason(reason) && reason.defect === failure,
  );

for (const phase of ['COMMIT', 'ROLLBACK']) {
  it.effect(`native ${phase} failure surfaces the SQL error`, () =>
    Effect.gen(function* surfaceSettlementFailure() {
      const failure = new SqlError({
        reason: new ConnectionError({ cause: new Error(`${phase} failed`) }),
      });
      const h = yield* harness((statement) => (statement === phase ? Effect.fail(failure) : Effect.void));
      const exit = yield* Effect.exit(
        h.executor.transaction(() => (phase === 'COMMIT' ? Effect.succeed(42) : Effect.fail('body failure'))),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) {
        throw new Error('Expected assertion to hold');
      }
      expect(surfacesSettlementFailure(exit.cause, phase, failure)).toBe(true);
      expect(h.events).toEqual(['BEGIN', phase]);
    }),
  );
}

it.effect(
  'interruption waits for body finalizers and native rollback settlement',
  () =>
    Effect.gen(function* waitForRollback() {
      const started = yield* Deferred.make<null>();
      const finalizing = yield* Deferred.make<null>();
      const releaseFinalizer = yield* Deferred.make<null>();
      const rollingBack = yield* Deferred.make<null>();
      const releaseRollback = yield* Deferred.make<null>();
      const h = yield* harness((statement) =>
        statement === 'ROLLBACK'
          ? Deferred.succeed(rollingBack, null).pipe(Effect.andThen(Deferred.await(releaseRollback)))
          : Effect.void,
      );
      const fiber = yield* h.executor
        .transaction(() =>
          Deferred.succeed(started, null).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(finalizing, null).pipe(Effect.andThen(Deferred.await(releaseFinalizer)))),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const interrupt = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
      yield* Deferred.await(finalizing);
      expect(fiber.pollUnsafe()).toBe(undefined);
      expect(h.events).toEqual(['BEGIN']);
      yield* Deferred.succeed(releaseFinalizer, null);
      yield* Deferred.await(rollingBack);
      expect(fiber.pollUnsafe()).toBe(undefined);
      yield* Deferred.succeed(releaseRollback, null);
      yield* Fiber.join(interrupt);
      const result = { events: h.events, exit: yield* Fiber.await(fiber) };
      expect(Exit.isFailure(result.exit)).toBe(true);
      if (!Exit.isFailure(result.exit)) {
        throw new Error('Expected assertion to hold');
      }
      expect(Cause.hasInterrupts(result.exit.cause)).toBe(true);
      expect(result.events).toEqual(['BEGIN', 'ROLLBACK']);
    }),
  2000,
);

for (const phase of ['COMMIT', 'ROLLBACK']) {
  it.effect(
    `interruption waits for native ${phase} and preserves a later SQL failure`,
    () =>
      Effect.gen(function* preserveSettlementFailure() {
        const failure = new SqlError({
          reason: new ConnectionError({
            cause: new Error(`${phase} rejected`),
          }),
        });
        const started = yield* Deferred.make<null>();
        const release = yield* Deferred.make<null>();
        const h = yield* harness((statement) =>
          statement === phase
            ? Deferred.succeed(started, null).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.fail(failure)),
              )
            : Effect.void,
        );
        const fiber = yield* h.executor
          .transaction(() => (phase === 'COMMIT' ? Effect.succeed(42) : Effect.fail('domain failure')))
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const interrupt = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(fiber.pollUnsafe()).toBe(undefined);
        yield* Deferred.succeed(release, null);
        yield* Fiber.join(interrupt);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) {
          throw new Error('Expected assertion to hold');
        }
        // Native settlement failures take precedence over pending interruption.
        expect(surfacesSettlementFailure(exit.cause, phase, failure)).toBe(true);
      }),
    2000,
  );
}

it.layer(NodeCrypto.layer)('Signed historical commit lookup', (suite) => {
  suite.effect('queries every signed original command fact using the distinct reader scope without a write lock', () =>
    Effect.gen(function* signedOriginalCommandLookup() {
      const writerId = '40000000-0000-4000-8000-000000000009';
      const invocationId = '60000000-0000-4000-8000-000000000004';
      const reader = registeredGatewayRecoveryPrincipal({
        declarationKey: 'core.shell.receipt.read',
        entrypointKey: 'core.shell.receipt.read',
        originalPrincipalId: writerId,
        principalId: scopedPrincipal.principalId,
        requestHash: 'a'.repeat(64),
        tenantId: scopedPrincipal.tenantId,
        workloadKey: 'core.shell.receipt-recovery',
      });
      const statements: string[] = [];
      const parameters: (readonly unknown[])[] = [];
      const executor = yield* makeGatewayTestDatabase((statement, values) => {
        statements.push(statement);
        if (statement.includes('action_invocations')) {
          parameters.push(values);
          return Effect.succeed([
            { actionInvocationId: invocationId, completedAt: null, requestHash: 'b'.repeat(64), status: 'running' },
          ]);
        }
        return Effect.succeed([]);
      });
      const repository = makeActionRepository(yield* SecureRandom.SecureRandom);
      const row = yield* repository.resolveInvocation(executor, { invocationId, principal: reader });
      expect(row.actionInvocationId).toBe(invocationId);
      expect(parameters).toHaveLength(1);
      expect(parameters[0]).toEqual([
        invocationId,
        reader.tenantId,
        writerId,
        'owner.source.apply',
        'b'.repeat(64),
        'exact-permanent-owner-command',
        'job:receipt-recovery:run:60000000-0000-4000-8000-000000000002',
        1,
      ]);
      const query = statements.find((statement) => statement.includes('action_invocations')) ?? '';
      for (const column of [
        'action_invocation_id',
        'tenant_id',
        'principal_id',
        'action_key',
        'request_hash',
        'idempotency_key',
        'auth_context_ref',
      ]) {
        expect(query).toContain(`"${column}" =`);
      }
      expect(query).not.toContain('for update');
      expect(statements.filter((statement) => /^(?:update|insert|delete)/iu.test(statement))).toHaveLength(0);
      const mismatch = yield* Effect.flip(
        repository.resolveInvocation(executor, { invocationId: writerId, principal: reader }),
      );
      expect(Predicate.isTagged(mismatch, 'ActionInvocationNotFound')).toBe(true);
      expect(parameters).toHaveLength(1);
    }),
  );
});
