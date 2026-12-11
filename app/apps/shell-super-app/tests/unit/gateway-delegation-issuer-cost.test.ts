import { GatewayDelegatedContextRequestSchema } from '@app/shared-contracts';
import {
  GatewayScopeGrantRegistrar,
  PrincipalResolverLive,
  TenantModuleStateServiceLive,
  makeOperationalScopeRepository,
  makeOperationalScopeResolver,
} from '@app/core-runtime';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { AuthenticationNamespaceRegistry } from '@app/core-runtime/auth/external-identity-admission';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { OperationalScopeResolver } from '@app/core-runtime/operations/context';
import { makeGatewayScopeGrantRegistrar } from '@app/core-runtime/testing/gateway-scope-grant';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeEffectDrizzleAuthAdapter } from '@app/better-auth-effect-drizzle/server';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import {
  Cause,
  ConfigProvider,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Schema,
  Scope,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { SignJWT, exportJWK, generateKeyPair, jwtVerify } from 'jose';

import { AuthDatabase } from '../../api/auth/db/client.ts';
import { authDatabaseSchema, authRelations } from '../../api/auth/db/schema.ts';
import type { AuthDatabaseExecutor } from '../../api/auth/db/types.ts';
import { GatewayDelegationError } from '../../api/auth/gateway-delegation-errors.ts';
import {
  GATEWAY_DELEGATION_RESERVATION_TIMEOUT,
  GATEWAY_DELEGATION_RETENTION_SECONDS,
  GATEWAY_DELEGATION_SWEEP_BATCH,
  GATEWAY_DELEGATION_SWEEP_BATCHES_PER_PASS,
  GATEWAY_DELEGATION_SWEEP_INTERVAL,
  GatewayDelegationExchangeLedger,
  GatewayDelegationExchangeLedgerLive,
  makeGatewayDelegationExchangeLedger,
  sweepGatewayDelegationExchangeBacklog,
} from '../../api/auth/gateway-delegation-exchanges.service.ts';
import { issueDelegatedGatewayContextAssertion } from '../../api/auth/gateway-delegation-issuer.ts';
import { delegationNamespaceRegistryEffect } from '../../api/auth/gateway-delegation-namespaces.ts';
import { GatewayDelegationVerificationLive } from '../../api/auth/gateway-delegation-verification.ts';
import { GatewayOriginatorEvidence } from '../../api/auth/gateway-originator-evidence.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { parseGatewayIssuerConfig } from '../../api/auth/gateway-issuer-config.ts';
import {
  ShellInstalledModuleCatalog,
  makeInstalledModuleCatalogLoader,
} from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { delegationUnitNow, delegationUnitPrincipal } from '../support/gateway-delegation-test.ts';

/*
 * The cost of one Shell delegation mint, recorded at the statement level on the real Drizzle/Effect SQL path of every
 * pool it touches: the Shell authentication pool (an in-memory model of `auth.apikey` and
 * `auth.gateway_relay_exchanges` with its own database clock), the Core pool behind the live principal resolver,
 * tenant module states and operational scope resolver (an in-memory model of the Core identity rows), and the
 * issuer's own grant pool behind the real scope grant registrar. Each pool records every statement it receives.
 */

const issuer = 'https://delegation-cost.example.test';
const callerKeyId = 'source-workload-key';
const subjectKeyId = 'original-key';
const sourceJti = '80000000-0000-4000-8000-000000000001';
const firstExchange = '90000000-0000-4000-8000-000000000001';
const secondExchange = '90000000-0000-4000-8000-000000000002';
const partyRegistry = 'party-registry';
const marketCatalog = 'commerce-market-catalog';
const relayTable = '"auth"."gateway_relay_exchanges"';
const callerBindingId = '10000000-0000-4000-8000-000000000003';
const callerPrincipalId = '60000000-0000-4000-8000-000000000001';
const bindingCreatedAt = '2023-11-01T00:00:00.000Z';
/** The login of the Shell's shared runtime Core pool; it installs scope through transaction-local settings. */
const runtimeRole = 'ontos_runtime';
const scopeReadBack = "select current_user::text as role, current_setting('ontos.tenant_id', true) as tenant_id";
/**
 * Core round trips of one Assertion-subject mint as recorded today, transaction control included: the caller's
 * binding, the subject's binding, the operational scope transaction (begin, connected role, scope install, scope
 * read-back, scope row, commit) and the module states.
 */
const MINT_CORE_ROUND_TRIPS = 9;
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const millisOfSeconds = (seconds: number) => Duration.toMillis(Duration.seconds(seconds));
const normalize = (sql: string) => sql.replaceAll(/\s+/gu, ' ').trim();

interface RelaySlot {
  readonly exchangeId: string;
  readonly expiresAtMs: number;
  readonly sourceJti: string;
}

interface RecordedStatement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

/** Shell auth statements that change durable state; each one outside a transaction is one commit. */
const writesOf = (statements: readonly string[]) =>
  statements.filter((statement) => /^(?:insert|update|delete) /u.test(statement));
const transactionControlsOf = (statements: readonly string[]) =>
  statements.filter((statement) => /^(?:begin|commit|rollback|savepoint|release)/iu.test(statement));
const grantRegistrationsOf = (statements: readonly string[]) =>
  statements.filter((statement) => statement.startsWith('select trust.register_gateway_scope_grant('));

/** The parameter a `$n` placeholder inside `token` binds. */
const parameterOf = (token: string, params: readonly unknown[]) => {
  const placeholder = /\$(?<index>\d+)/u.exec(token)?.groups?.['index'];
  return placeholder === undefined ? undefined : params[Number(placeholder) - 1];
};

/** The only reservation statement the model accepts: admitted and confirmed by the database clock. */
const reservationStatement =
  /^insert into "auth"\."gateway_relay_exchanges" \((?<columns>[^)]*)\) select (?<values>.+) where clock_timestamp\(\) < to_timestamp\((?<admit>\$\d+)::double precision\) on conflict \(source_jti, exchange_id\) do nothing returning exchange_id, clock_timestamp\(\) < expires_at as accepted$/u;

/** The id predicate of a key read and the placeholder it binds. */
const keyIdPredicate =
  /^select .* from "auth"\."apikey" where "auth"\."apikey"\."id" = (?<id>\$\d+)(?: limit \$\d+)?$/u;

/** The Shell authentication store a mint touches, with every statement it receives and its own database clock. */
const makeAuthStore = () => {
  const statements: string[] = [];
  const slots: RelaySlot[] = [];
  /** The `auth.apikey` rows by key id: the calling module's key and the assertion subject's key. */
  const keys = new Map([
    [callerKeyId, { enabled: true }],
    [subjectKeyId, { enabled: true }],
  ]);
  /** The key id each key read bound in its id predicate, in order. */
  const keyReads: string[] = [];
  /** The database clock: independent of the Shell's TestClock, it alone admits, confirms and sweeps slots. */
  const database = { nowMs: millisOfSeconds(delegationUnitNow) };
  /**
   * How the next reservation and sweep run: `databaseDelay` moves the database clock between admission and
   * confirmation, `delay` moves the Shell clock before the answer arrives, `stall` never answers, `sweepFailure`
   * makes the next sweep statement fail with an SqlError or die with a non-SQL defect.
   */
  const control = {
    databaseDelay: Option.none<Duration.Duration>(),
    delay: Option.none<Duration.Duration>(),
    stall: false,
    sweepFailure: Option.none<'defect' | 'sql'>(),
  };

  const reserveSlot = Effect.fn('DelegationCostTest.reserveSlot')(function* reserveSlot(
    statement: string,
    params: readonly unknown[],
  ) {
    const parts = reservationStatement.exec(statement)?.groups;
    if (parts === undefined) {
      return yield* Effect.die(`Unexpected reservation statement: ${statement}`);
    }
    const columns = (parts['columns'] ?? '').split(', ');
    const values = (parts['values'] ?? '').split(', ');
    const column = (name: string) => parameterOf(values[columns.indexOf(name)] ?? '', params);
    const slot = {
      exchangeId: String(column('exchange_id')),
      expiresAtMs: millisOfSeconds(Number(column('expires_at'))),
      sourceJti: String(column('source_jti')),
    };
    const admittedUntilMs = millisOfSeconds(Number(parameterOf(parts['admit'] ?? '', params)));
    if (
      database.nowMs >= admittedUntilMs ||
      slots.some((held) => held.sourceJti === slot.sourceJti && held.exchangeId === slot.exchangeId)
    ) {
      return [];
    }
    slots.push(slot);
    if (Option.isSome(control.databaseDelay)) {
      database.nowMs += Duration.toMillis(control.databaseDelay.value);
    }
    if (Option.isSome(control.delay)) {
      yield* TestClock.adjust(control.delay.value);
    }
    return [{ accepted: database.nowMs < slot.expiresAtMs, exchange_id: slot.exchangeId }];
  });

  const sweepSlots = (params: readonly unknown[]) => {
    const [retentionSeconds, limit] = params.map(Number);
    const cutoff = database.nowMs - millisOfSeconds(retentionSeconds ?? 0);
    const removed = slots
      .filter((slot) => slot.expiresAtMs < cutoff)
      .toSorted((left, right) => left.expiresAtMs - right.expiresAtMs)
      .slice(0, limit);
    for (const slot of removed) {
      slots.splice(slots.indexOf(slot), 1);
    }
    return removed.map((slot) => ({ exchange_id: slot.exchangeId }));
  };

  /** Answers a key read from the row its id predicate binds; a read without that predicate dies. */
  const readKey = (statement: string, params: readonly unknown[]) => {
    const bound = keyIdPredicate.exec(statement)?.groups?.['id'];
    if (bound === undefined) {
      return Effect.die(`Key read without an id predicate: ${statement}`);
    }
    const keyId = String(parameterOf(bound, params));
    keyReads.push(keyId);
    const row = keys.get(keyId);
    return Effect.succeed(row === undefined ? [] : [{ enabled: row.enabled, expires_at: null }]);
  };

  const failSweep = (failure: 'defect' | 'sql') => {
    control.sweepFailure = Option.none();
    return failure === 'sql'
      ? Effect.fail(
          new SqlError({
            reason: new ConnectionError({ cause: 'Controlled sweep failure', message: 'Controlled sweep failure' }),
          }),
        )
      : Effect.die('Controlled non-SQL sweep defect');
  };

  const connection = testSqlConnection((sql, params) =>
    Effect.gen(function* answer() {
      const statement = normalize(sql);
      statements.push(statement);
      if (statement.startsWith('select ') && statement.includes('"auth"."apikey"')) {
        return yield* readKey(statement, params);
      }
      if (statement.startsWith(`insert into ${relayTable}`)) {
        return control.stall ? yield* Effect.never : yield* reserveSlot(statement, params);
      }
      if (statement.startsWith(`delete from ${relayTable}`)) {
        return Option.isSome(control.sweepFailure) ? yield* failSweep(control.sweepFailure.value) : sweepSlots(params);
      }
      return yield* Effect.die(`Unexpected Shell authentication statement: ${statement}`);
    }),
  );
  const executor = Effect.gen(function* makeExecutor() {
    const client = yield* PgClient.PgClient;
    return yield* makeWithDefaults({ relations: authRelations }).pipe(Effect.provideService(PgClient.PgClient, client));
  }).pipe(Effect.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))));
  return { control, database, executor, keyReads, keys, slots, statements };
};

/** A Core column value as the PostgreSQL driver returns it. */
type CoreColumnValue = number | string | null;

/** One result row in the column order of the statement's select list, each column read by name from `values`. */
const selectRow = (statement: string, values: Readonly<Record<string, CoreColumnValue>>) => {
  const columns = statement
    .slice('select '.length, statement.indexOf(' from '))
    .split(', ')
    .map((item) =>
      [...item.matchAll(/"(?<name>[^"]+)"/gu)]
        .map((match) => match.groups?.['name'] ?? '')
        .join('.')
        .replace(/^core\./u, ''),
    );
  const missing = columns.filter((name) => !Object.hasOwn(values, name));
  return missing.length === 0
    ? Effect.succeed(Object.fromEntries(columns.map((name, index) => [`c${index}`, values[name]])))
    : Effect.die(`Unanswered Core columns: ${missing.join(', ')}`);
};

const isPrincipalBindingRead = (statement: RecordedStatement) =>
  statement.sql.startsWith('select ') && statement.sql.includes(' from "core"."principal_auth_bindings"');
const isCallerBindingRead = (statement: RecordedStatement) =>
  isPrincipalBindingRead(statement) && statement.params.includes(callerKeyId);
const isModuleStateRead = (statement: RecordedStatement) =>
  statement.sql.startsWith('select ') && statement.sql.includes(' from "core"."tenant_module_states"');
const isScopeRead = (statement: RecordedStatement) =>
  statement.sql.startsWith('select ') && statement.sql.includes(' from "core"."tenants"');

/**
 * The Core identity rows a mint reads: the calling module's service binding, the subject's API key binding, their
 * tenant and company, and the module states. Only the statements of the live principal resolver, tenant module states
 * and operational scope resolver are answered; anything else dies.
 */
const makeCoreStore = (moduleKeys: readonly string[]) => {
  const statements: RecordedStatement[] = [];
  const caller = { revokedAt: Option.none<string>() };
  /** The transaction-local scope settings the shared runtime login installs before it reads the scope. */
  const session = { legalEntityId: Option.none<string>(), tenantId: Option.none<string>() };
  const tenant = {
    'tenants.name': 'Delegation cost tenant',
    'tenants.status': 'active',
    'tenants.tenant_id': delegationUnitPrincipal.tenantId,
  };
  const bindingOf = (input: {
    readonly bindingId: string;
    readonly displayName: string;
    readonly kind: string;
    readonly principalId: string;
    readonly revokedAt: string | null;
  }) => ({
    ...tenant,
    'principal_auth_bindings.created_at': bindingCreatedAt,
    'principal_auth_bindings.principal_auth_binding_id': input.bindingId,
    'principal_auth_bindings.revoked_at': input.revokedAt,
    'principal_auth_bindings.status': input.revokedAt === null ? 'active' : 'revoked',
    'principals.display_name': input.displayName,
    'principals.kind': input.kind,
    'principals.principal_id': input.principalId,
    'principals.status': 'active',
  });
  const bindingsFor = (params: readonly unknown[]) => {
    if (params.includes(callerKeyId)) {
      return [
        bindingOf({
          bindingId: callerBindingId,
          displayName: 'Catalog module credential',
          kind: 'service',
          principalId: callerPrincipalId,
          revokedAt: Option.getOrNull(caller.revokedAt),
        }),
      ];
    }
    return params.includes(subjectKeyId)
      ? [
          bindingOf({
            bindingId: delegationUnitPrincipal.authBindingId ?? '',
            displayName: 'Controlled original actor',
            kind: 'human',
            principalId: delegationUnitPrincipal.principalId,
            revokedAt: null,
          }),
        ]
      : [];
  };
  const scope = {
    ...tenant,
    'impersonators.status': null,
    'impersonators.tenant_id': null,
    'legal_entities.status': 'active',
    'legal_entities.tenant_id': delegationUnitPrincipal.tenantId,
    'principal_auth_bindings.authentication_namespace_id': delegationUnitPrincipal.authenticationNamespaceId ?? null,
    'principal_auth_bindings.binding_revision': 1,
    'principal_auth_bindings.principal_id': delegationUnitPrincipal.principalId,
    'principal_auth_bindings.revoked_at': null,
    'principal_auth_bindings.status': 'active',
    'principal_auth_bindings.subject_type': 'api_key',
    'principal_auth_bindings.tenant_id': delegationUnitPrincipal.tenantId,
    'principals.status': 'active',
    'principals.tenant_id': delegationUnitPrincipal.tenantId,
  };

  const connection = testSqlConnection((sql, params) =>
    Effect.gen(function* answer() {
      const statement = { params, sql: normalize(sql) };
      statements.push(statement);
      if (transactionControlsOf([statement.sql]).length === 1) {
        session.legalEntityId = Option.none();
        session.tenantId = Option.none();
        return [];
      }
      if (statement.sql === 'select current_user::text as role') {
        return [{ role: runtimeRole }];
      }
      if (statement.sql.startsWith("select set_config('ontos.tenant_id', ")) {
        const [tenantId, legalEntityId] = params.map(String);
        session.legalEntityId = Option.fromUndefinedOr(legalEntityId);
        session.tenantId = Option.fromUndefinedOr(tenantId);
        return [{ set_config: Option.getOrNull(session.legalEntityId) }];
      }
      if (statement.sql.startsWith(scopeReadBack)) {
        return [
          {
            legal_entity_id: Option.getOrNull(session.legalEntityId),
            role: runtimeRole,
            tenant_id: Option.getOrNull(session.tenantId),
          },
        ];
      }
      if (isPrincipalBindingRead(statement)) {
        return yield* Effect.forEach(bindingsFor(params), (row) => selectRow(statement.sql, row));
      }
      if (isScopeRead(statement)) {
        return [yield* selectRow(statement.sql, scope)];
      }
      if (isModuleStateRead(statement)) {
        return yield* Effect.forEach(
          moduleKeys.filter((moduleKey) => params.includes(moduleKey)),
          (moduleKey) => selectRow(statement.sql, { module_key: moduleKey, state: 'active' }),
        );
      }
      return yield* Effect.die(`Unexpected Core statement: ${statement.sql}`);
    }),
  );
  return { caller, connection, statements };
};
type CoreStore = ReturnType<typeof makeCoreStore>;

/** The issuer's own grant pool on the `shell_gateway_issuer` login, recording every statement it receives. */
const makeIssuerPool = () => {
  const statements: string[] = [];
  const connection = testSqlConnection((sql) =>
    Effect.sync(() => {
      const statement = normalize(sql);
      statements.push(statement);
      return [{ register_gateway_scope_grant: null }];
    }),
  );
  return { connection, statements };
};
type IssuerPool = ReturnType<typeof makeIssuerPool>;

const scriptedPool = (connection: ReturnType<typeof testSqlConnection>) =>
  scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer));

const makeFixture = Effect.fn('DelegationCostTest.fixture')(function* makeFixture() {
  yield* TestClock.setTime(millisOfSeconds(delegationUnitNow));
  const snapshot = yield* makeCompositionSnapshot([
    makeModuleContractFixture({ appId: 'catalog', moduleId: 'commerce.catalog' }),
    makeModuleContractFixture({ appId: partyRegistry, moduleId: 'party.registry' }),
    makeModuleContractFixture({ appId: marketCatalog, moduleId: 'commerce.market-catalog' }),
  ]);
  const installed = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  const { revision } = snapshot.composition;
  const { privateKey, publicKey } = yield* Effect.promise(() =>
    generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
  );
  const privateJwk = yield* Effect.promise(() => exportJWK(privateKey));
  const publicJwk = yield* Effect.promise(() => exportJWK(publicKey));
  const keyFields = { alg: 'EdDSA', kid: 'delegation-cost', use: 'sig' };
  const sourceAssertion = yield* Effect.promise(() =>
    new SignJWT({
      aud: 'catalog',
      compositionRevision: revision,
      exp: delegationUnitNow + 280,
      iat: delegationUnitNow - 20,
      iss: issuer,
      jti: sourceJti,
      principal: delegationUnitPrincipal,
      sub: delegationUnitPrincipal.principalId,
      targetBuildMarker: 'catalog-build',
      ver: 2,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: keyFields.kid, typ: 'JWT' })
      .sign(privateKey),
  );
  const signerConfiguration = yield* parseGatewayIssuerConfig({
    ONTOS_GATEWAY_ISSUER: issuer,
    ONTOS_GATEWAY_PRIVATE_JWK: encodeJson({ ...privateJwk, ...keyFields }),
  });
  const moduleKeys = installed.contracts.map((contract) => contract.manifest.module.id);
  return { installed, keyFields, moduleKeys, publicJwk, publicKey, revision, signerConfiguration, sourceAssertion };
});
type Fixture = Effect.Success<ReturnType<typeof makeFixture>>;

/** Every pool of one mint: the Shell auth store, the Core identity rows and the issuer's grant pool. */
const makePools = (fixture: Fixture) => ({
  auth: makeAuthStore(),
  core: makeCoreStore(fixture.moduleKeys),
  issuer: makeIssuerPool(),
});
type Pools = ReturnType<typeof makePools>;

/** The collaborators that never reach a database, counting what each one is asked. */
const makeCounters = () => ({ catalogLoads: 0, jtis: 0 });
type Counters = ReturnType<typeof makeCounters>;

/** The access gate is the only scripted Core authority: the subject may select the company its assertion names. */
const scopeAccess = {
  decide: () => Effect.die('A delegated mint never decides a support impersonation'),
  selectableLegalEntities: () =>
    Effect.succeed([LegalEntityIdSchema.make(delegationUnitPrincipal.legalEntityId ?? '')]),
};

const authDatabaseLayer = (executor: AuthDatabaseExecutor) =>
  Layer.effect(
    AuthDatabase,
    makeEffectDrizzleAuthAdapter(executor, authDatabaseSchema).pipe(Effect.map((adapter) => ({ adapter, executor }))),
  );

const mintLayers = (input: {
  readonly core: CoreStore;
  readonly counters: Counters;
  readonly executor: AuthDatabaseExecutor;
  readonly fixture: Fixture;
  readonly issuerPool: IssuerPool;
}) => {
  const { core, counters, executor, fixture, issuerPool } = input;
  const audiences = new Map(
    fixture.installed.contracts.map(({ deployment }) => [deployment.appId, deployment.buildMarker]),
  );
  const registrar = Layer.effect(
    GatewayScopeGrantRegistrar,
    PgClient.PgClient.pipe(Effect.map(makeGatewayScopeGrantRegistrar)),
  ).pipe(Layer.provide(scriptedPool(issuerPool.connection)));
  const signer = makeGatewayIssuerLayer({
    currentTimeSeconds: Effect.succeed(delegationUnitNow),
    generateJti: Effect.sync(() => {
      counters.jtis += 1;
      return `a0000000-0000-4000-8000-${String(counters.jtis).padStart(12, '0')}`;
    }),
    loadAdmission: Effect.succeed({ audiences, revision: fixture.revision }),
    loadConfig: Effect.succeed(fixture.signerConfiguration),
  }).pipe(Layer.provide(registrar));
  const coreDatabase = Layer.effect(
    CoreDatabase,
    testCoreDatabase.pipe(Effect.map((coreExecutor) => ({ executor: coreExecutor }))),
  ).pipe(Layer.provide(scriptedPool(core.connection)));
  const coreAuthorities = Layer.mergeAll(
    PrincipalResolverLive({ authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID }),
    TenantModuleStateServiceLive,
    Layer.effect(
      OperationalScopeResolver,
      CoreDatabase.pipe(
        Effect.flatMap((database) =>
          makeOperationalScopeResolver(makeOperationalScopeRepository(database), scopeAccess),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(coreDatabase), Layer.provide(SecureRandom.layerWebCrypto));
  const provider = ConfigProvider.fromUnknown({
    ONTOS_GATEWAY_ISSUER: issuer,
    ONTOS_GATEWAY_MODULE_BINDINGS: encodeJson([
      {
        compositionRevision: fixture.revision,
        providerKeyId: callerKeyId,
        sourceAppId: 'catalog',
        sourceBuildMarker: 'catalog-build',
      },
    ]),
    ONTOS_GATEWAY_PUBLIC_JWKS: encodeJson({ keys: [{ ...fixture.publicJwk, ...fixture.keyFields }] }),
  });
  return Layer.mergeAll(
    signer,
    coreAuthorities,
    GatewayDelegationVerificationLive,
    Layer.effect(AuthenticationNamespaceRegistry, delegationNamespaceRegistryEffect),
    Layer.mock(AccessDecisionGate, { decide: () => Effect.die('A live mint never decides access') }),
    Layer.mock(GatewayOriginatorEvidence, {}),
    Layer.succeed(ShellInstalledModuleCatalog, {
      load: Effect.sync(() => {
        counters.catalogLoads += 1;
        return fixture.installed;
      }),
    }),
    authDatabaseLayer(executor),
    Layer.succeed(GatewayDelegationExchangeLedger, makeGatewayDelegationExchangeLedger(executor)),
  ).pipe(Layer.provideMerge(ConfigProvider.layer(provider)));
};

/** One delegation through the real issuer, ledger, Core authorities and grant registrar, sliced per pool. */
const mint = Effect.fn('DelegationCostTest.mint')(function* mint(
  fixture: Fixture,
  pools: Pools,
  request: { readonly audience: string; readonly exchangeId: string },
) {
  const counters = makeCounters();
  const executor = yield* pools.auth.executor;
  const before = {
    auth: pools.auth.statements.length,
    core: pools.core.statements.length,
    issuer: pools.issuer.statements.length,
    keyReads: pools.auth.keyReads.length,
  };
  const payload = yield* Schema.decodeUnknownEffect(GatewayDelegatedContextRequestSchema)({
    audience: request.audience,
    compositionRevision: fixture.revision,
    exchangeId: request.exchangeId,
    legalEntityScope: 'subject',
    subject: { _tag: 'Assertion', sourceAssertion: fixture.sourceAssertion },
  });
  const result = yield* Effect.exit(
    issueDelegatedGatewayContextAssertion({
      payload,
      requestCorrelation: 'cost-correlation',
      verifiedProviderKeyId: callerKeyId,
    }).pipe(Effect.provide(mintLayers({ core: pools.core, counters, executor, fixture, issuerPool: pools.issuer }))),
  );
  return {
    auth: pools.auth.statements.slice(before.auth),
    core: pools.core.statements.slice(before.core),
    counters,
    issuer: pools.issuer.statements.slice(before.issuer),
    keyReads: pools.auth.keyReads.slice(before.keyReads),
    result,
  };
});
type Minted = Effect.Success<ReturnType<typeof mint>>;

/** Durable writes of one mint on every pool: auth slot inserts, issuer grant registrations and Core writes. */
const durableWritesOf = (minted: Minted) =>
  writesOf(minted.auth).length +
  grantRegistrationsOf(minted.issuer).length +
  writesOf(minted.core.map((statement) => statement.sql)).length;

/** The recorded bound of one admitted Assertion-subject mint, pool by pool. */
const expectMintCost = (minted: Minted, enrolledAudience: boolean) => {
  expect(Exit.isFailure(minted.result) ? Cause.pretty(minted.result.cause) : '').toBe('');
  // Shell auth pool: the subject key, then the slot, each one autocommit statement.
  expect(minted.auth).toHaveLength(2);
  expect(minted.auth[0]).toMatch(/^select .*"auth"\."apikey"/u);
  expect(minted.keyReads).toEqual([subjectKeyId]);
  expect(minted.auth[1]).toMatch(/^insert into "auth"\."gateway_relay_exchanges"/u);
  expect(writesOf(minted.auth)).toHaveLength(1);
  expect(transactionControlsOf(minted.auth)).toEqual([]);
  // Issuer pool: one durable grant for an audience enrolled for gateway scope grants, nothing otherwise.
  expect(grantRegistrationsOf(minted.issuer)).toHaveLength(enrolledAudience ? 1 : 0);
  expect(minted.issuer).toHaveLength(enrolledAudience ? 1 : 0);
  // Core pool: reads only, the caller's binding and the module states once each, within the recorded round trips.
  const coreSql = minted.core.map((statement) => statement.sql);
  expect(writesOf(coreSql)).toEqual([]);
  expect(minted.core.filter(isCallerBindingRead)).toHaveLength(1);
  expect(minted.core.filter(isModuleStateRead)).toHaveLength(1);
  expect(minted.core.length).toBeLessThanOrEqual(MINT_CORE_ROUND_TRIPS);
  expect(durableWritesOf(minted)).toBe(enrolledAudience ? 2 : 1);
  expect(minted.counters).toEqual({ catalogLoads: 1, jtis: 1 });
};

const refusalCode = (exit: Exit.Exit<unknown, unknown>) => {
  const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
  return Schema.is(GatewayDelegationError)(failure) ? failure.code : null;
};

const verifiesFor = (fixture: Fixture, token: string, audience: string) =>
  Effect.promise(() =>
    jwtVerify(token, fixture.publicKey, {
      audience,
      currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(millisOfSeconds(delegationUnitNow))),
      issuer,
    })
      .then(() => true)
      .catch(() => false),
  );

const reservationOf = (exchangeId: string, expiresAtEpochSeconds: number) => ({
  exchangeId,
  expiresAtEpochSeconds,
  requestFingerprint: 'a'.repeat(64),
  sourceJti,
});

const replayTag = 'GatewayDelegationExchangeReplay';

/** The candidate subselect of a sweep statement: from its `in (` to the closing parenthesis before `returning`. */
const candidatesOf = (statement: string) =>
  statement.slice(statement.indexOf(' in ( select '), statement.lastIndexOf(' ) returning '));

it.effect('mints through two Shell auth statements, one issuer grant call and Core reads only', () =>
  Effect.gen(function* oneMint() {
    const fixture = yield* makeFixture();
    const pools = makePools(fixture);
    const minted = yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: firstExchange });
    expectMintCost(minted, true);
    expect(minted.auth[1]).toContain('on conflict');
    expect(minted.auth.some((statement) => statement.startsWith('delete'))).toBe(false);
    expect(pools.auth.slots).toHaveLength(1);
  }),
);

it.effect('refuses a caller whose Core binding was revoked, with no write on any pool and nothing signed', () =>
  Effect.gen(function* revokedCaller() {
    const fixture = yield* makeFixture();
    const pools = makePools(fixture);
    expectMintCost(yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: firstExchange }), true);
    pools.core.caller.revokedAt = Option.some(bindingCreatedAt);
    const revoked = yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: secondExchange });
    expect(refusalCode(revoked.result)).toBe('forbidden');
    expect(durableWritesOf(revoked)).toBe(0);
    expect(revoked.auth).toEqual([]);
    expect(revoked.issuer).toEqual([]);
    expect(revoked.core.filter(isCallerBindingRead)).toHaveLength(1);
    expect(revoked.counters.jtis).toBe(0);
    expect(pools.auth.slots).toHaveLength(1);
  }),
);

it.effect('expired slots never block, slow or get touched by a mint; the bounded background pass removes them', () =>
  Effect.gen(function* expiredBacklog() {
    const fixture = yield* makeFixture();
    const pools = makePools(fixture);
    const store = pools.auth;
    const { nowMs } = store.database;
    const retentionMs = millisOfSeconds(GATEWAY_DELEGATION_RETENTION_SECONDS);
    const backlog = GATEWAY_DELEGATION_SWEEP_BATCH * GATEWAY_DELEGATION_SWEEP_BATCHES_PER_PASS + 100;
    store.slots.push(
      ...Array.from({ length: backlog }, (_, index) => ({
        exchangeId: `b0000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        expiresAtMs: nowMs - retentionMs - 1000 - index,
        sourceJti,
      })),
    );
    // Ended, but still inside the skew plus in-flight margin: a reservation may still be compared with it.
    const retained = {
      exchangeId: 'c0000000-0000-4000-8000-000000000001',
      expiresAtMs: nowMs - retentionMs + 1000,
      sourceJti,
    };
    store.slots.push(retained);
    const minted = yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: firstExchange });
    expectMintCost(minted, true);
    expect(store.slots).toHaveLength(backlog + 2);

    const executor = yield* store.executor;
    const before = store.statements.length;
    const firstPass = yield* sweepGatewayDelegationExchangeBacklog(executor);
    const passStatements = store.statements.slice(before);
    expect(passStatements).toHaveLength(GATEWAY_DELEGATION_SWEEP_BATCHES_PER_PASS);
    expect(firstPass).toBe(GATEWAY_DELEGATION_SWEEP_BATCH);
    expect(
      passStatements.every((statement) => {
        const candidates = candidatesOf(statement);
        return (
          statement.startsWith(`delete from ${relayTable}`) &&
          candidates.includes('now() - make_interval') &&
          candidates.includes(' limit ') &&
          candidates.endsWith(' for update skip locked') &&
          candidates.indexOf(' limit ') < candidates.indexOf(' for update skip locked')
        );
      }),
    ).toBe(true);
    const secondPass = yield* sweepGatewayDelegationExchangeBacklog(executor);
    expect(secondPass).toBe(100);
    expect(store.statements.slice(before)).toHaveLength(GATEWAY_DELEGATION_SWEEP_BATCHES_PER_PASS + 1);
    expect(store.slots.map((slot) => slot.exchangeId).toSorted()).toEqual(
      [firstExchange, retained.exchangeId].toSorted(),
    );
  }),
);

it.effect('refuses a replay of a slot swept on the database clock while the Shell clock still lags its expiry', () =>
  Effect.gen(function* sweptReplay() {
    const fixture = yield* makeFixture();
    const pools = makePools(fixture);
    expectMintCost(yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: firstExchange }), true);
    const [slot] = pools.auth.slots;
    expect(slot?.exchangeId).toBe(firstExchange);
    pools.auth.database.nowMs = (slot?.expiresAtMs ?? 0) + millisOfSeconds(GATEWAY_DELEGATION_RETENTION_SECONDS) + 1000;
    expect(yield* sweepGatewayDelegationExchangeBacklog(yield* pools.auth.executor)).toBe(1);
    expect(pools.auth.slots).toEqual([]);

    // The Shell clock has not moved: it still sees the exchange as live.
    const replay = yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: firstExchange });
    expect(refusalCode(replay.result)).toBe('forbidden');
    expect(replay.auth).toHaveLength(2);
    expect(writesOf(replay.auth)).toHaveLength(1);
    expect(pools.auth.slots).toEqual([]);
    // The reservation is the last step before signing: the replay was prepared, never signed or registered.
    expect(replay.counters.jtis).toBe(1);
    expect(replay.issuer).toEqual([]);
  }),
);

it.effect('refuses a replayed exchange after one insert attempt, without signing or registering a grant', () =>
  Effect.gen(function* replayRefused() {
    const fixture = yield* makeFixture();
    const pools = makePools(fixture);
    expectMintCost(yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: firstExchange }), true);
    const replay = yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: firstExchange });
    expect(refusalCode(replay.result)).toBe('forbidden');
    expect(replay.auth).toHaveLength(2);
    expect(writesOf(replay.auth)).toHaveLength(1);
    expect(transactionControlsOf(replay.auth)).toEqual([]);
    expect(replay.issuer).toEqual([]);
    expect(writesOf(replay.core.map((statement) => statement.sql))).toEqual([]);
    // Prepared up to the reservation, never signed: no grant above, no token below.
    expect(replay.counters.jtis).toBe(1);
    expect(pools.auth.slots).toHaveLength(1);
  }),
);

it.effect('rechecks the subject key at use: a key disabled after a mint refuses the next one before any slot', () =>
  Effect.gen(function* revokedAtUse() {
    const fixture = yield* makeFixture();
    const pools = makePools(fixture);
    expectMintCost(yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: firstExchange }), true);
    pools.auth.keys.set(subjectKeyId, { enabled: false });
    expect(pools.auth.keys.get(callerKeyId)).toEqual({ enabled: true });
    const revoked = yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: secondExchange });
    expect(refusalCode(revoked.result)).toBe('forbidden');
    expect(revoked.auth).toHaveLength(1);
    expect(revoked.keyReads).toEqual([subjectKeyId]);
    expect(writesOf(revoked.auth)).toEqual([]);
    expect(revoked.issuer).toEqual([]);
    expect(durableWritesOf(revoked)).toBe(0);
    expect(revoked.counters.jtis).toBe(0);
    expect(pools.auth.slots).toHaveLength(1);
  }),
);

it.effect('mints one audience-bound context per exchange: each verifies only for its own audience', () =>
  Effect.gen(function* audienceSeparation() {
    const fixture = yield* makeFixture();
    const pools = makePools(fixture);
    const registry = yield* mint(fixture, pools, { audience: partyRegistry, exchangeId: firstExchange });
    const market = yield* mint(fixture, pools, { audience: marketCatalog, exchangeId: secondExchange });
    // Party Registry is enrolled for gateway scope grants; Market Catalog has no gateway-grant identity.
    expectMintCost(registry, true);
    expectMintCost(market, false);
    const registryToken = Exit.isSuccess(registry.result) ? registry.result.value.token : '';
    const marketToken = Exit.isSuccess(market.result) ? market.result.value.token : '';
    expect(registryToken).not.toBe('');
    expect(marketToken).not.toBe('');
    expect(yield* verifiesFor(fixture, registryToken, partyRegistry)).toBe(true);
    expect(yield* verifiesFor(fixture, registryToken, marketCatalog)).toBe(false);
    expect(yield* verifiesFor(fixture, marketToken, marketCatalog)).toBe(true);
    expect(yield* verifiesFor(fixture, marketToken, partyRegistry)).toBe(false);
  }),
);

it.effect('reserves in one statement the database clock admits before the insert and confirms after it', () =>
  Effect.gen(function* databaseClockReservation() {
    yield* TestClock.setTime(millisOfSeconds(delegationUnitNow));
    const store = makeAuthStore();
    const ledger = makeGatewayDelegationExchangeLedger(yield* store.executor);
    const accepted = yield* Effect.exit(ledger.reserve(reservationOf(firstExchange, delegationUnitNow + 60)));
    expect(Exit.isSuccess(accepted)).toBe(true);
    expect(store.statements).toHaveLength(1);
    const [statement = ''] = store.statements;
    expect(statement.startsWith(`insert into ${relayTable}`)).toBe(true);
    const where = statement.slice(statement.indexOf(' where '), statement.indexOf(' on conflict '));
    const returning = statement.slice(statement.indexOf(' returning '));
    expect(where).toContain('clock_timestamp()');
    expect(returning).toContain('clock_timestamp()');
    expect(statement).toContain('on conflict');

    // The slot lands after its expiry on the database clock while the Shell clock is still before it.
    store.control.databaseDelay = Option.some(Duration.seconds(2));
    const lateOnDatabase = yield* Effect.flip(ledger.reserve(reservationOf(secondExchange, delegationUnitNow + 1)));
    expect(Predicate.isTagged(lateOnDatabase, replayTag)).toBe(true);
  }),
);

it.effect('refuses a slot that lands after its exchange ended and reports a stalled insert as unavailable', () =>
  Effect.gen(function* lateReservation() {
    yield* TestClock.setTime(millisOfSeconds(delegationUnitNow));
    const store = makeAuthStore();
    const ledger = makeGatewayDelegationExchangeLedger(yield* store.executor);
    const reservation = reservationOf(firstExchange, delegationUnitNow + 1);
    store.control.delay = Option.some(Duration.seconds(2));
    const late = yield* Effect.flip(ledger.reserve(reservation));
    expect(Predicate.isTagged(late, replayTag)).toBe(true);

    yield* TestClock.setTime(millisOfSeconds(delegationUnitNow));
    store.control.delay = Option.none();
    store.control.stall = true;
    const stalled = yield* Effect.forkChild(
      Effect.flip(ledger.reserve(reservationOf(secondExchange, delegationUnitNow + 60))),
    );
    yield* TestClock.adjust(GATEWAY_DELEGATION_RESERVATION_TIMEOUT);
    const unavailable = yield* Fiber.join(stalled);
    expect(Predicate.isTagged(unavailable, 'GatewayDelegationExchangeUnavailable')).toBe(true);

    const expired = yield* Effect.flip(ledger.reserve({ ...reservation, expiresAtEpochSeconds: delegationUnitNow }));
    expect(Predicate.isTagged(expired, replayTag)).toBe(true);
  }),
);

it.effect(
  'the Live ledger sweeps on its own fiber at build and every interval, past failures, until its scope closes',
  () =>
    Effect.gen(function* liveSweep() {
      yield* TestClock.setTime(millisOfSeconds(delegationUnitNow));
      const store = makeAuthStore();
      const executor = yield* store.executor;
      const sweeps = () => store.statements.filter((statement) => statement.startsWith(`delete from ${relayTable}`));
      const nextPass = Effect.andThen(TestClock.adjust(GATEWAY_DELEGATION_SWEEP_INTERVAL), Effect.yieldNow);
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(
        GatewayDelegationExchangeLedgerLive.pipe(Layer.provide(authDatabaseLayer(executor))),
        scope,
      );
      yield* Effect.yieldNow;
      expect(sweeps()).toHaveLength(1);

      const before = store.statements.length;
      yield* Context.get(context, GatewayDelegationExchangeLedger).reserve(
        reservationOf(firstExchange, delegationUnitNow + 60),
      );
      const reservation = store.statements.slice(before);
      expect(reservation).toHaveLength(1);
      expect(reservation[0]?.startsWith(`insert into ${relayTable}`)).toBe(true);

      yield* nextPass;
      expect(sweeps()).toHaveLength(2);
      store.control.sweepFailure = Option.some('sql');
      yield* nextPass;
      expect(sweeps()).toHaveLength(3);
      yield* nextPass;
      expect(sweeps()).toHaveLength(4);
      store.control.sweepFailure = Option.some('defect');
      yield* nextPass;
      expect(sweeps()).toHaveLength(5);
      yield* nextPass;
      expect(sweeps()).toHaveLength(6);

      yield* Scope.close(scope, Exit.void);
      yield* nextPass;
      yield* nextPass;
      expect(sweeps()).toHaveLength(6);
    }),
);
