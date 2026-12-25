import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Cause, Context, DateTime, Effect, Exit, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { SqlError, UnknownError } from 'effect/sql/SqlError';

import type { AccessIntentSource } from '../../src/access/decision/authority.ts';
import { makeDrizzleAccessPrincipalKinds } from '../../src/access/enforcement/actor.ts';
import { makeDrizzleAccessDecisionLog } from '../../src/access/enforcement/decision-log.ts';
import { makeDrizzleLegalEntityCandidates } from '../../src/access/enforcement/legal-entities.ts';
import { makeReleasedFieldPaths } from '../../src/access/enforcement/released-field-paths.ts';
import { makeAccessDecisionService } from '../../src/access/enforcement/service.ts';
import { callerTransactions } from '../../src/access/intent/persistence.ts';
import { makeDrizzleAccessWorkloadBindings } from '../../src/access/workloads/bindings.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { installOperationalScope, outsideScopeAdmission } from '../../src/db/scoped-transaction.ts';
import type { CoreTransaction } from '../../src/db/types.ts';
import { enterGovernedTransaction } from '../../src/modules/application-composition-authority.ts';
import type { GovernedTransactionEntry } from '../../src/modules/application-composition-authority.ts';
import { defineOntosModuleManifest } from '../../src/modules/manifest.ts';
import { defineSystemModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineVerticalRuntimeRegistration } from '../../src/modules/runtime-registration.ts';
import { bindAccessGate } from '../../src/operations/access-gate.ts';
import { makeOperationalScopeRepository, makeOperationalScopeResolver } from '../../src/operations/context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { OperationContextDenied, OperationContextUnavailable } from '../../src/operations/errors.ts';
import type { ContextAccessService } from '../../src/permissions/context-access.ts';
import { defineRead } from '../../src/reads/definition.ts';
import { makeReadRuntime } from '../../src/reads/runtime.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { fixtureReadAccess } from '../support/access-declaration-fixtures.ts';
import { makeTestDatabase } from '../support/database.ts';
import { openModuleEntrypointGateway } from '../support/open-module-entrypoint-gateway.ts';
import { makeAuthority } from './access-decision-support.ts';

/**
 * The statements a governed Read issues around its owner's query, on a scripted PostgreSQL that models the
 * transaction-local scope settings and their savepoints: a rolled back savepoint restores the settings it
 * started with, a released one keeps its own.
 */
const tenantId = '10000000-0000-4000-8000-00000000000a';
const otherTenantId = '10000000-0000-4000-8000-00000000000b';
const legalEntityId = '20000000-0000-4000-8000-00000000000a';
const otherLegalEntityId = '20000000-0000-4000-8000-00000000000b';
const principalId = '30000000-0000-4000-8000-00000000000a';
const authBindingId = '40000000-0000-4000-8000-00000000000a';
const revision = 'a'.repeat(64);
const sessionRole = 'ontos_runtime';
const gatewayAudience = 'party-registry';
const gatewayRole = 'party_registry_runtime';
const workloadKey = 'core.shell.storefront-client';
const moduleKey = 'core.shell';
const operationTime = DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-25T09:00:00.000Z'));

interface ScopeSettings {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

type ColumnValue = Date | boolean | number | string | null;

/** One result row in the column order of the statement's select list, each column read by name. */
const selectRow = (statement: string, values: Readonly<Record<string, ColumnValue>>) => {
  const columns = statement
    .slice('select '.length, statement.indexOf(' from '))
    .split(', ')
    .map((item) =>
      [...item.matchAll(/"(?<name>[^"]+)"/gu)]
        .map((match) => match.groups?.['name'] ?? '')
        .join('.')
        .replace(/^core\./u, ''),
    );
  return Object.fromEntries(columns.map((name, index) => [`c${index}`, values[name] ?? null]));
};

/** What each statement is, in the words of the governed Read's steps. */
const STEPS = [
  ['pg_advisory_xact_lock_shared', 'fence'],
  ['"application_composition_authority"', 'authority'],
  ['set_config', 'install'],
  ['establish_gateway_scope', 'install'],
  ['statement_timestamp()', 'read-back + time'],
  ["current_setting('ontos.tenant_id'", 'read-back'],
  ['trust.current_tenant_id()', 'read-back'],
  ['current_user', 'role'],
  ['from "core"."tenants"', 'identity'],
  ['from "core"."legal_entities"', 'companies'],
  ['from "core"."principals"', 'kind'],
  ['from "core"."access_workload_bindings"', 'bindings'],
  ['insert into "core"."access_decision_logs"', 'decision log'],
  ['insert into "core"."data_access_events"', 'evidence'],
  ['"access_catalog_snapshots"', 'released fields'],
] as const;

const stepOf = (statement: string): string =>
  STEPS.find(([part]) => statement.includes(part))?.[1] ?? statement.replace(/ effect_sql_\d+$/u, '');

interface ModelOptions {
  /** Fails the statements this accepts, as PostgreSQL refusing them. */
  readonly fails?: (statement: string) => boolean;
  readonly principalKind?: 'human' | 'integration';
  /** The role a read-back reports, when it is not the one the fence reported. */
  readonly readBackRole?: string;
  readonly role?: string;
}

const refused = () => new SqlError({ reason: new UnknownError({ cause: 'refused', message: 'refused' }) });

const makeModel = Effect.fnUntraced(function* makeScopeModel(options: ModelOptions = {}) {
  const role = options.role ?? sessionRole;
  const statements: string[] = [];
  const savepoints: ScopeSettings[] = [];
  let settings: ScopeSettings = { legalEntityId: '', tenantId: '' };
  const identity = {
    'legal_entities.status': 'active',
    'legal_entities.tenant_id': tenantId,
    'principal_auth_bindings.binding_revision': 1,
    'principal_auth_bindings.principal_id': principalId,
    'principal_auth_bindings.status': 'active',
    'principal_auth_bindings.tenant_id': tenantId,
    'principals.kind': options.principalKind ?? 'human',
    'principals.status': 'active',
    'principals.tenant_id': tenantId,
    'tenants.status': 'active',
  };
  const control = (statement: string) => {
    if (statement === 'BEGIN') {
      settings = { legalEntityId: '', tenantId: '' };
    } else if (statement.startsWith('SAVEPOINT')) {
      savepoints.push(settings);
    } else if (statement.startsWith('ROLLBACK TO')) {
      settings = savepoints.at(-1) ?? settings;
    } else if (statement.startsWith('RELEASE')) {
      savepoints.pop();
    }
  };
  const install = (statement: string, params: readonly unknown[]) => {
    settings = statement.includes('set_config')
      ? { legalEntityId: String(params[1]), tenantId: String(params[0]) }
      : { legalEntityId: '', tenantId };
    return [];
  };
  const readBack = () => ({
    legal_entity_id: settings.legalEntityId,
    role: options.readBackRole ?? role,
    tenant_id: settings.tenantId,
  });
  const answers = new Map<string, (statement: string, params: readonly unknown[]) => readonly object[]>([
    ['authority', () => [{ phase: 'active', revision, unexpired: true }]],
    ['bindings', () => [{ workloadKey }]],
    ['companies', () => [{ legalEntityId, projectionToken: 'projection-token' }]],
    ['fence', () => [{ isolation: 'read committed', role }]],
    ['identity', (statement) => [selectRow(statement, identity)]],
    ['install', install],
    ['kind', () => [{ kind: options.principalKind ?? 'human' }]],
    ['read-back', () => [readBack()]],
    ['read-back + time', () => [{ ...readBack(), operation_at: operationTime }]],
    ['role', () => [{ role }]],
  ]);
  const executor = yield* makeTestDatabase(
    (statement, params) =>
      Effect.suspend(() => {
        statements.push(statement);
        if (options.fails?.(statement) === true) {
          return Effect.fail(refused());
        }
        control(statement);
        return Effect.succeed(answers.get(stepOf(statement))?.(statement, params) ?? []);
      }),
    { currentRole: null },
  );
  return { executor, settings: () => settings, statements, steps: () => statements.map(stepOf) };
});
type Model = Effect.Success<ReturnType<typeof makeModel>>;

const scopeOf = (
  overrides: { readonly legalEntityId?: string; readonly tenantId?: string } = {},
): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId,
    authContextRef: 'better-auth-session:read-scope-admission',
    authMethod: 'session',
    principalId,
    tenantId,
    ...overrides,
  }),
  correlationId: 'read-scope-admission',
});
const companyScope = scopeOf({ legalEntityId });

/** Runs `use` as the admission of one governed read transaction, as a governed Read does. */
const admit = <A, E>(
  model: Model,
  use: (transaction: CoreTransaction, entry: GovernedTransactionEntry) => Effect.Effect<A, E>,
) =>
  model.executor.transaction((transaction) =>
    enterGovernedTransaction(
      transaction,
      { expectedRevision: revision, kind: 'read' },
      (entry) => use(transaction, entry),
      model.executor.$client.transactionService,
    ),
  );

/** The steps between the authority read and the end of the transaction. */
const admissionSteps = (model: Model) => model.steps().slice(3, -1);

it.effect('one admission installs one scope once, and another company or tenant always again', () =>
  Effect.gen(function* oneInstallPerScope() {
    const model = yield* makeModel();
    yield* admit(model, (transaction) =>
      Effect.gen(function* installs() {
        yield* installOperationalScope(transaction, companyScope);
        const again = yield* installOperationalScope(transaction, companyScope);
        expect(again.scope).toEqual({ legalEntityId, tenantId });
        expect(model.steps().slice(3)).toEqual(['install', 'read-back']);
        for (const next of [
          scopeOf({ legalEntityId: otherLegalEntityId }),
          scopeOf(),
          scopeOf({ tenantId: otherTenantId }),
          companyScope,
        ]) {
          const before = model.statements.length;
          yield* installOperationalScope(transaction, next);
          expect(model.steps().slice(before)).toEqual(['install', 'read-back']);
          expect(model.settings()).toEqual({
            legalEntityId: next.legalEntityId ?? '',
            tenantId: next.tenantId,
          });
        }
      }),
    );
    expect(model.steps()).not.toContain('role');
  }),
);

/** Installs `scope` in a savepoint, where it is then known, and ends the savepoint as asked. */
const installInside = Effect.fnUntraced(function* installInside(
  model: Model,
  inner: CoreTransaction,
  scope: OperationalScope,
  rollsBack: boolean,
) {
  yield* installOperationalScope(inner, scope);
  const known = model.statements.length;
  yield* installOperationalScope(inner, scope);
  expect(model.statements).toHaveLength(known);
  return yield* rollsBack ? Effect.fail('roll back') : Effect.void;
});

it.effect('a scope installed inside a savepoint is never trusted after it, rolled back or released', () =>
  Effect.gen(function* savepointScopes() {
    const other = scopeOf({ legalEntityId: otherLegalEntityId });
    for (const rollsBack of [true, false]) {
      const model = yield* makeModel();
      yield* admit(model, (transaction) =>
        Effect.gen(function* installsAroundSavepoint() {
          yield* installOperationalScope(transaction, companyScope);
          yield* Effect.exit(transaction.transaction((inner) => installInside(model, inner, other, rollsBack)));
          // PostgreSQL restored the outer scope or kept the inner one: neither is assumed.
          expect(model.settings().legalEntityId).toBe(rollsBack ? legalEntityId : otherLegalEntityId);
          for (const next of [other, companyScope]) {
            const before = model.statements.length;
            yield* installOperationalScope(transaction, next);
            expect(model.steps().slice(before)).toEqual(['install', 'read-back']);
            expect(model.settings().legalEntityId).toBe(next.legalEntityId);
          }
        }),
      );
    }
  }),
);

it.effect('a scope of the governed transaction itself holds in and after a savepoint that installed none', () =>
  Effect.gen(function* inheritedScope() {
    const model = yield* makeModel();
    yield* admit(model, (transaction) =>
      Effect.gen(function* inheritsScope() {
        yield* installOperationalScope(transaction, companyScope);
        const before = model.statements.length;
        yield* Effect.exit(
          transaction.transaction((inner) =>
            installOperationalScope(inner, companyScope).pipe(Effect.andThen(Effect.fail('roll back'))),
          ),
        );
        yield* installOperationalScope(transaction, companyScope);
        expect(model.steps().slice(before)).toEqual(['SAVEPOINT', 'ROLLBACK TO SAVEPOINT', 'RELEASE SAVEPOINT']);
        expect(model.settings()).toEqual({ legalEntityId, tenantId });
      }),
    );
  }),
);

it.effect('a read-back that reports another role fails closed', () =>
  Effect.gen(function* roleMismatch() {
    // Another role with the same scope authority: only the exact role of the fence is accepted.
    const model = yield* makeModel({ readBackRole: 'another_session_role' });
    const failure = yield* admit(model, (transaction) =>
      Effect.flip(installOperationalScope(transaction, companyScope)),
    );
    expect(failure).toBeInstanceOf(OperationContextUnavailable);
    const gatewayReadBack = yield* makeModel({ readBackRole: gatewayRole });
    expect(
      yield* admit(gatewayReadBack, (transaction) => Effect.flip(installOperationalScope(transaction, companyScope))),
    ).toBeInstanceOf(OperationContextUnavailable);
  }),
);

it.effect('the opener reads the admitted scope back before the body, and refuses a scope changed underneath it', () =>
  Effect.gen(function* openerReadsBack() {
    const model = yield* makeModel();
    const opening = yield* admit(model, (transaction, entry) =>
      installOperationalScope(transaction, companyScope).pipe(Effect.andThen(entry.open(companyScope))),
    );
    expect(opening.executor.scope).toEqual({ legalEntityId, tenantId });
    expect(admissionSteps(model)).toEqual(['install', 'read-back', 'read-back + time']);

    const changed = yield* makeModel();
    const failure = yield* admit(changed, (transaction, entry) =>
      installOperationalScope(transaction, companyScope).pipe(
        Effect.andThen(
          transaction.execute(
            sql`select set_config('ontos.tenant_id', ${otherTenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
          ),
        ),
        Effect.andThen(Effect.flip(entry.open(companyScope))),
      ),
    );
    expect(failure).toBeInstanceOf(OperationContextUnavailable);

    // Another company than the admitted one is installed by the opener itself.
    const switched = yield* makeModel();
    yield* admit(switched, (transaction, entry) =>
      installOperationalScope(transaction, companyScope).pipe(
        Effect.andThen(entry.open(scopeOf({ legalEntityId: otherLegalEntityId }))),
      ),
    );
    expect(admissionSteps(switched)).toEqual(['install', 'read-back', 'install', 'read-back + time']);
  }),
);

it.effect('nothing is known once the body opened, outside the admission, or on another connection', () =>
  Effect.gen(function* onlyDuringAdmission() {
    const full = ['role', 'install', 'read-back'];
    const model = yield* makeModel();
    yield* admit(model, (transaction, entry) =>
      Effect.gen(function* afterOpening() {
        yield* installOperationalScope(transaction, companyScope);
        // Owner code neither uses the admission nor leaves a scope the admission would trust.
        const owner = model.statements.length;
        yield* outsideScopeAdmission(installOperationalScope(transaction, companyScope));
        yield* installOperationalScope(transaction, companyScope);
        expect(model.steps().slice(owner)).toEqual([...full, 'install', 'read-back']);
        // A transaction of its own on the pool installs its own scope and is unknown to the admission.
        const pooled = model.statements.length;
        yield* model.executor
          .transaction((separate) => installOperationalScope(separate, companyScope))
          .pipe(
            Effect.updateContext((context: Context.Context<never>) =>
              Context.omit(model.executor.$client.transactionService)(context),
            ),
          );
        expect(model.steps().slice(pooled)).toEqual(['BEGIN', ...full, 'COMMIT']);
        yield* entry.open(companyScope);
        const body = model.statements.length;
        yield* installOperationalScope(transaction, companyScope);
        yield* installOperationalScope(transaction, companyScope);
        expect(model.steps().slice(body)).toEqual([...full, ...full]);
      }),
    );
  }),
);

it.effect('a gateway-grant role reads its role and installs its grant every time', () =>
  Effect.gen(function* gatewayGrantUnchanged() {
    const model = yield* makeModel({ role: gatewayRole });
    const scope = trustVerifiedGatewayPrincipalContext(scopeOf(), revision, {
      assertion: Redacted.make('eyJhbGciOiJub25lIn0.eyJ0ZW5hbnRfaWQiOiJ0In0.c2lnbmF0dXJl'),
      audience: gatewayAudience,
    });
    yield* admit(model, (transaction, entry) =>
      installOperationalScope(transaction, scope).pipe(
        Effect.andThen(installOperationalScope(transaction, scope)),
        Effect.andThen(entry.open(scope)),
      ),
    );
    expect(admissionSteps(model)).toEqual([
      'role',
      'install',
      'read-back',
      'role',
      'install',
      'read-back',
      'install',
      'read-back + time',
    ]);
  }),
);

const noContextAccess: ContextAccessService = {
  contextPermissions: () => Effect.succeed([]),
  legalEntities: () => Effect.succeed([]),
  modules: () => Effect.succeed([]),
  resources: () => Effect.succeed([]),
  tenants: () => Effect.succeed([]),
};

const readOwner = (() => {
  const base = makeModuleContractFixture({ appId: 'core-shell', moduleId: moduleKey }).manifest;
  const manifest = defineOntosModuleManifest({
    ...base,
    publicSurface: { ...base.publicSurface, actions: [], api: {}, components: {} },
  });
  return defineVerticalRuntimeRegistration({ actions: [], manifest, outboxWorkers: [] });
})();

const BODY = 'owner query';
const INTENT = ['scopes', 'memberships', 'projection token'] as const;

const entrypoint = defineSystemModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'core.shell.scope-admission',
  moduleKey,
  role: 'api',
});

const descriptorOf = (legalEntityScope: 'forbidden' | 'required') => ({
  accessKind: 'detail' as const,
  entrypoint,
  evidencePolicy: { captureMode: 'metadata_only' as const, policyKey: 'core.shell.scope-admission.v1' },
  inputSchema: Schema.Struct({}),
  legalEntityScope,
  owningModuleKey: moduleKey,
  policies: [],
  readKey: 'core.shell.scope-admission',
  resultSchema: Schema.String,
  schemaVersion: '1',
});

/** A Read a registered workload runs in the tenant: the smallest governed Read. */
const workloadRead = (model: Model) =>
  defineRead(
    {
      ...descriptorOf('forbidden'),
      accessWorkload: { reason: 'The registered client reads.', workloads: [workloadKey] },
    },
    () =>
      model.executor
        .execute(sql.raw(BODY))
        .pipe(Effect.orDie, Effect.as({ evidence: { resultCount: 1 }, result: 'row' })),
    () => Effect.succeed({}),
  );

/** A Read a module makes for a person in one company: the common governed Read. */
const personRead = (model: Model) =>
  defineRead(
    {
      ...descriptorOf('required'),
      accessActor: {
        callers: ['commerce-storefront-api'],
        reason: 'The storefront reads for its signed-in customer.',
        subject: 'identity',
      },
      accessDeclaration: fixtureReadAccess(moduleKey),
    },
    () =>
      model.executor
        .execute(sql.raw(BODY))
        .pipe(Effect.orDie, Effect.as({ evidence: { resultCount: 1 }, result: 'row' })),
    () => Effect.succeed({}),
  );

/** The gate's scope read in the governed transaction, as the live intent loader issues it. */
const intentReads = (transaction: CoreTransaction, scope: OperationalScope) =>
  callerTransactions(transaction)
    .scopedRead(scope, new Set(), (opened) =>
      Effect.forEach(INTENT, (read) => opened.execute(sql.raw(read)), { concurrency: 1, discard: true }),
    )
    .pipe(Effect.orDie);

/** The real Read runtime, scope resolver, gate and Core readers over the model; only the engine answers are scripted. */
const makeRuntime = Effect.fnUntraced(function* makeModelRuntime(model: Model) {
  const database = { executor: model.executor };
  const crypto = yield* SecureRandom.SecureRandom;
  const authority = makeAuthority({ cells: [] });
  const intent: AccessIntentSource = {
    authorityFor: () => authority.port,
    joined: (transaction) => ({
      authorityFor: (scope) => ({
        ...authority.port,
        readScope: (query) => intentReads(transaction, scope).pipe(Effect.andThen(authority.port.readScope(query))),
      }),
    }),
  };
  const ports = {
    candidates: makeDrizzleLegalEntityCandidates(database),
    check: {
      checkBulk: (items: readonly object[]) => Effect.succeed(items.map(() => ({ permissionship: 'has' as const }))),
    },
    decisionLog: makeDrizzleAccessDecisionLog(database, crypto),
    intent,
    principalKinds: makeDrizzleAccessPrincipalKinds(database),
    workloadBindings: makeDrizzleAccessWorkloadBindings(database),
  };
  const gate = bindAccessGate(
    makeAccessDecisionService({
      authorityFor: intent.authorityFor,
      check: ports.check,
      decisionLog: ports.decisionLog,
      legalEntities: ports.candidates,
      principalKinds: ports.principalKinds,
      workloadBindings: ports.workloadBindings,
    }),
    ports,
  );
  return makeReadRuntime(
    database,
    {
      ...openModuleEntrypointGateway,
      prepareSnapshot: (principal, entrypoints) =>
        model.executor
          .execute(sql.raw('module state'))
          .pipe(Effect.orDie, Effect.andThen(openModuleEntrypointGateway.prepareSnapshot(principal, entrypoints))),
    },
    yield* makeOperationalScopeResolver(makeOperationalScopeRepository(database), gate),
    noContextAccess,
    {
      accessDecision: gate,
      ownerAuthorizationOverlay: { authorize: () => Effect.succeed('allowed') },
      ownerRegistration: readOwner,
      releasedFieldPaths: makeReleasedFieldPaths(database),
    },
  );
});

const assertion = { assertion: Redacted.make('eyJhbGciOiJub25lIn0.eyJ0Ijoi In0.c2ln'), audience: 'core-shell' };
const workloadPrincipal = trustVerifiedGatewayPrincipalContext(scopeOf(), revision, assertion);
const personPrincipal = trustVerifiedGatewayPrincipalContext(companyScope, revision, assertion, {
  appId: 'commerce-storefront-api',
  buildMarker: 'storefront-release',
  principalId: '30000000-0000-4000-8000-00000000000f',
});
const transport = { correlationId: 'read-scope-admission' };

it.layer(NodeCrypto.layer)('the round trips of one governed Read', (suite) => {
  suite.effect('a workload Read proves one scope and runs in 14 statements', () =>
    Effect.gen(function* workloadReadCost() {
      const model = yield* makeModel({ principalKind: 'integration' });
      const runtime = yield* makeRuntime(model);
      expect(
        yield* runtime.runRead({
          input: {},
          principal: workloadPrincipal,
          registration: workloadRead(model),
          transport,
        }),
      ).toBe('row');
      expect(model.steps()).toEqual([
        'BEGIN',
        'fence',
        'authority',
        'install',
        'read-back',
        'identity',
        'module state',
        'bindings',
        'SAVEPOINT',
        'read-back + time',
        BODY,
        'evidence',
        'RELEASE SAVEPOINT',
        'COMMIT',
      ]);
    }),
  );

  suite.effect('a person Read in a company proves one scope and keeps every authorization step', () =>
    Effect.gen(function* personReadCost() {
      const model = yield* makeModel();
      const runtime = yield* makeRuntime(model);
      expect(
        yield* runtime.runRead({ input: {}, principal: personPrincipal, registration: personRead(model), transport }),
      ).toBe('row');
      expect(model.steps()).toEqual([
        'BEGIN',
        'fence',
        'authority',
        'install',
        'read-back',
        'identity',
        'companies',
        'module state',
        ...INTENT,
        'decision log',
        'released fields',
        'SAVEPOINT',
        'read-back + time',
        BODY,
        'evidence',
        'RELEASE SAVEPOINT',
        'COMMIT',
      ]);
      expect(model.settings()).toEqual({ legalEntityId, tenantId });
    }),
  );

  for (const failing of ['identity', 'companies'] as const) {
    suite.effect(`a refused ${failing} read rolls the empty transaction back with the resolution failure`, () =>
      Effect.gen(function* resolutionFailure() {
        const model = yield* makeModel({ fails: (statement) => stepOf(statement) === failing });
        const runtime = yield* makeRuntime(model);
        const exit = yield* Effect.exit(
          runtime.runRead({ input: {}, principal: personPrincipal, registration: personRead(model), transport }),
        );
        expect(Exit.isFailure(exit) && exit.cause.pipe(Cause.squash, Schema.is(OperationContextUnavailable))).toBe(
          true,
        );
        expect(model.steps().slice(-2)).toEqual([failing, 'ROLLBACK']);
        expect(model.steps()).not.toContain('decision log');
      }),
    );
  }

  suite.effect('a support impersonation, whose resolution may write, keeps its savepoints and its commit', () =>
    Effect.gen(function* impersonationKeepsSavepoints() {
      const model = yield* makeModel();
      const runtime = yield* makeRuntime(model);
      const principal = trustVerifiedGatewayPrincipalContext(
        {
          ...companyScope,
          authMethod: 'support_impersonation' as const,
          impersonatedByPrincipalId: '30000000-0000-4000-8000-00000000000e',
        },
        revision,
        assertion,
      );
      const exit = yield* Effect.exit(
        runtime.runRead({ input: {}, principal, registration: personRead(model), transport }),
      );
      expect(Exit.isFailure(exit) && exit.cause.pipe(Cause.squash, Schema.is(OperationContextDenied))).toBe(true);
      expect(model.steps().slice(3)).toEqual([
        'SAVEPOINT',
        'install',
        'read-back',
        'identity',
        'RELEASE SAVEPOINT',
        'COMMIT',
      ]);
    }),
  );

  suite.effect('a gateway-grant role keeps every savepoint, role read, install and identity read', () =>
    Effect.gen(function* gatewayGrantRead() {
      const model = yield* makeModel({ principalKind: 'integration', role: gatewayRole });
      const runtime = yield* makeRuntime(model);
      const principal = trustVerifiedGatewayPrincipalContext(scopeOf(), revision, {
        ...assertion,
        audience: gatewayAudience,
      });
      expect(yield* runtime.runRead({ input: {}, principal, registration: workloadRead(model), transport })).toBe(
        'row',
      );
      const proof = ['role', 'install', 'read-back'];
      expect(model.steps()).toEqual([
        'BEGIN',
        'fence',
        'authority',
        'SAVEPOINT',
        ...proof,
        'identity',
        'RELEASE SAVEPOINT',
        'module state',
        ...proof,
        'kind',
        ...proof,
        'bindings',
        'SAVEPOINT',
        'install',
        'read-back + time',
        BODY,
        'evidence',
        'RELEASE SAVEPOINT',
        'COMMIT',
      ]);
      expect(model.statements).toHaveLength(25);
    }),
  );
});
