import { v1 } from '@authzed/authzed-node';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import {
  ActionRuntime,
  ActiveApplicationCompositionService,
  ContextAccess,
  ContextAccessLive,
  CorePersistenceLive,
  DatabaseConfig,
  DatabaseIdentityEnrollmentContext,
  ModuleEntrypointGateway,
  ModuleStateGate,
  OperationalScopeResolver,
  ModuleStateDeniedError,
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  ReadRuntime,
  TenantModuleStateServiceLive,
  TrustedPrincipalContextSchema,
  makeReadRuntimeLive,
  parseDatabaseConfig,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  toContextPermissionAccessObjectId,
  toLegalEntityAccessObjectId,
  toModuleAccessObjectId,
  trustVerifiedGatewayPrincipalContext,
  makeActiveApplicationCompositionService,
  DATABASE_POOLS,
  CoreDatabasePool,
} from '@app/core-runtime';
import {
  ActionPermission,
  ActionPermissionLive,
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
} from '@app/core-runtime/actions/runtime-wiring';
import {
  STAFF_AUTHENTICATION_NAMESPACE_ID,
  staffAuthenticationNamespaceRegistryLayer,
} from '@app/core-runtime/auth/staff-authentication-namespace';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { Config, ConfigProvider, Context, Data, Effect, Layer, Schema, pipe } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { Client } from 'pg';

import { ActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { FinalizeOrderTaxResultSchema } from '../../shared/actions/order-tax-finalization.ts';
import { makeSellerScopedAccessGate } from '../support/scoped-access-gate.ts';
import { declareSellerVatRegimeAction } from '../../src/actions/declare-seller-vat-regime.action.ts';
import { finalizeOrderTaxAction } from '../../src/actions/finalize-order-tax.action.ts';
import { finalOrderTaxRead } from '../../src/api/final-order-tax.read.ts';
import { taxEvaluationRead } from '../../src/api/tax-evaluation.read.ts';
import { taxRegistration } from '../../vertical.registration.ts';
import { publishedTaxComposition } from '../support/published-tax-composition.ts';
import { purchaseBindingInput } from '../unit/tax-domain-fixtures.ts';
import { evaluationRequestInput } from '../unit/tax-evaluation-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const T = '2026-06-01T10:00:00.000Z';
const MODULE = 'commerce.tax';
const MessageSchema = Schema.Struct({ message: Schema.String });
const LocalHostSchema = Schema.Literals(['localhost', '127.0.0.1']);
const services = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);

class HistoricalAccessFixtureError extends Data.TaggedError('HistoricalAccessFixtureError')<{
  readonly cause?: unknown;
  readonly reason: string;
}> {
  override get message(): string {
    return `${this.reason}: ${Schema.is(MessageSchema)(this.cause) ? this.cause.message : String(this.cause)}`;
  }
}

const attempt = <Value>(reason: string, operation: () => PromiseLike<Value>) =>
  Effect.tryPromise({ catch: (cause) => new HistoricalAccessFixtureError({ cause, reason }), try: operation });

const requiredEnvironment = (key: string) =>
  Config.schema(Schema.String.check(Schema.isMinLength(1)), key).parse(ConfigProvider.fromEnv());

const relationship = (
  resourceType: string,
  resourceId: string,
  relation: string,
  subjectType: string,
  subjectId: string,
) =>
  v1.Relationship.create({
    relation,
    resource: { objectId: resourceId, objectType: resourceType },
    subject: { object: { objectId: subjectId, objectType: subjectType } },
  });

const AuthoritySchema = Schema.Struct({
  durable_work_admission: Schema.String,
  phase: Schema.String,
  revision: Schema.String,
  subscriptions_json: Schema.Unknown,
  updated_at: Schema.String,
  valid_until: Schema.String,
});

/** Native pg rows cross an unvalidated database boundary before TAX fixture schemas establish their shapes. */
interface HistoricalFixtureDatabaseResult {
  readonly rows: readonly unknown[];
}

/**
 * Native infrastructure bootstrap only: disposable records and exact SpiceDB relationships are admin-created and
 * cleaned up. Authenticated session and validated release publication are fixtures, not a signed/redeemed gateway
 * test. Business operations use the real Core runner, PostgreSQL/RLS and TAX handlers. The company-scope
 * capability gate is explicitly scripted; this suite does not prove persisted v2 authorization currentness.
 * Foreign purchase inputs remain the named CALLER_SUPPLIED_UNVERIFIED receiving doubles; no owner integration is claimed.
 */
const fixture = Effect.fn('TaxHistoricalAccess.fixture')(function* fixtureEffect() {
  const crypto = yield* SecureRandom.SecureRandom;
  const nextUuid = crypto.uuidV4();
  const transport = Effect.all({ correlationId: nextUuid, idempotencyKey: nextUuid });
  const adminUrl = yield* requiredEnvironment('DATABASE_ADMIN_URL');
  const runtimeUrl = yield* requiredEnvironment('DATABASE_URL');
  const endpoint = yield* requiredEnvironment('SPICEDB_ENDPOINT');
  const key = yield* requiredEnvironment('SPICEDB_PRESHARED_KEY');
  const ca = yield* requiredEnvironment('SPICEDB_CA_CERT');
  const addresses = yield* Effect.forEach([adminUrl, runtimeUrl, `https://${endpoint}`], (address) =>
    Schema.decodeEffect(Schema.URLFromString)(address),
  );
  if (addresses.some((address) => !Schema.is(LocalHostSchema)(address.hostname))) {
    return yield* new HistoricalAccessFixtureError({ reason: 'Native fixture bootstrap requires localhost services' });
  }
  const admin = yield* Effect.acquireRelease(
    Effect.sync(() => new Client({ connectionString: adminUrl })),
    (client) => attempt('Close historical-access fixture database', () => client.end()).pipe(Effect.orDie),
  );
  yield* attempt('Connect historical-access fixture database', () => admin.connect());
  const query = (statement: string, values: readonly unknown[] = []) =>
    attempt(`Historical-access fixture SQL ${statement.slice(0, 120)}`, () => admin.query(statement, [...values])).pipe(
      // pg does not validate row shapes. Keep them unknown until the owning schema decodes the database boundary.
      Effect.map(({ rows }): HistoricalFixtureDatabaseResult => ({ rows })),
    );
  const spice = yield* Effect.acquireRelease(
    Effect.sync(() => v1.NewClientWithCustomCert(key, endpoint, Buffer.from(ca))),
    (client) => Effect.sync(() => client.close()),
  );
  const changeRelationships = (items: readonly v1.Relationship[], operation: v1.RelationshipUpdate_Operation) =>
    attempt('Historical-access fixture authorization bootstrap', () =>
      spice.promises.writeRelationships(
        v1.WriteRelationshipsRequest.create({
          updates: items.map((item) => v1.RelationshipUpdate.create({ operation, relationship: item })),
        }),
      ),
    );
  // Share the publication lock used by Core's native suites, and release it even if fixture restoration fails.
  yield* Effect.acquireRelease(
    query("SELECT pg_advisory_lock(hashtextextended('ontos.search-test-authority', 0))"),
    () => query("SELECT pg_advisory_unlock(hashtextextended('ontos.search-test-authority', 0))").pipe(Effect.orDie),
  );
  const { deployment, snapshot } = yield* publishedTaxComposition;
  const previousRows = yield* query('SELECT row_to_json(a) AS authority FROM core.application_composition_authority a');
  const previous = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ authority: AuthoritySchema })))(
    previousRows.rows,
  );
  const [
    tenantId,
    otherTenantId,
    sellerId,
    otherSellerId,
    foreignSellerId,
    principalId,
    foreignPrincipalId,
    authBindingId,
    foreignAuthBindingId,
  ] = yield* Effect.all([nextUuid, nextUuid, nextUuid, nextUuid, nextUuid, nextUuid, nextUuid, nextUuid, nextUuid]);
  const ownedRelations: v1.Relationship[] = [];
  let relationshipsWritten = false;
  const tenantIds = [tenantId, otherTenantId];
  // Separate finalizers guarantee tuple cleanup even when database restoration fails.
  yield* Effect.addFinalizer(() =>
    (relationshipsWritten
      ? changeRelationships(ownedRelations, v1.RelationshipUpdate_Operation.DELETE)
      : Effect.void
    ).pipe(Effect.orDie),
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* releaseHistoricalAccessFixture() {
      yield* query('BEGIN');
      yield* query('SET LOCAL session_replication_role = replica');
      // Disable append-only/FK triggers only for cleanup of these two fixture tenants, as existing DB tests do.
      const tables = yield* query(
        "SELECT table_schema, table_name FROM information_schema.columns WHERE column_name = 'tenant_id' AND table_schema IN ('core', 'tax')",
      );
      const decoded = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ table_name: Schema.String, table_schema: Schema.String })),
      )(tables.rows);
      yield* Effect.forEach(
        decoded,
        (table) =>
          query(`DELETE FROM "${table.table_schema}"."${table.table_name}" WHERE tenant_id = ANY($1::uuid[])`, [
            tenantIds,
          ]),
        { discard: true },
      );
      yield* query('DELETE FROM core.application_composition_authority WHERE revision = $1', [
        snapshot.composition.revision,
      ]);
      yield* Effect.forEach(
        previous,
        ({ authority }) =>
          query(
            'INSERT INTO core.application_composition_authority (revision, phase, durable_work_admission, valid_until, subscriptions_json, updated_at) VALUES ($1,$2,$3,$4,$5,$6)',
            [
              authority.revision,
              authority.phase,
              authority.durable_work_admission,
              authority.valid_until,
              JSON.stringify(authority.subscriptions_json),
              authority.updated_at,
            ],
          ),
        { discard: true },
      );
      yield* query('COMMIT');
    }).pipe(Effect.orDie),
  );
  yield* query(
    "INSERT INTO core.application_composition_authority (revision,phase,valid_until,subscriptions_json) VALUES ($1,'active',now()+interval '1 hour','[]') ON CONFLICT (authority_key) DO UPDATE SET revision=EXCLUDED.revision,phase='active',durable_work_admission='open',valid_until=EXCLUDED.valid_until,subscriptions_json='[]'",
    [snapshot.composition.revision],
  );
  for (const id of tenantIds) {
    yield* query(
      "INSERT INTO core.tenants (tenant_id,slug,name,status,default_locale) VALUES ($1,$2,'Historical TAX fixture','active','en')",
      [id, `tax-history-${id}`],
    );
    yield* query("INSERT INTO core.tenant_module_states (tenant_id,module_key,state) VALUES ($1,$2,'active')", [
      id,
      MODULE,
    ]);
  }
  const actorScopes = [
    { authBindingId, legalEntityId: sellerId, principalId, tenantId },
    { authBindingId, legalEntityId: otherSellerId, principalId, tenantId },
    {
      authBindingId: foreignAuthBindingId,
      legalEntityId: foreignSellerId,
      principalId: foreignPrincipalId,
      tenantId: otherTenantId,
    },
  ];
  for (const actor of [actorScopes[0], actorScopes[2]]) {
    if (actor === undefined) {
      return yield* new HistoricalAccessFixtureError({ reason: 'Missing fixture actor' });
    }
    yield* query(
      "INSERT INTO core.principals (principal_id,tenant_id,kind,display_name,status) VALUES ($1,$2,'human','Historical TAX fixture','active')",
      [actor.principalId, actor.tenantId],
    );
    yield* query(
      "INSERT INTO core.principal_auth_bindings (principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status) VALUES ($1::uuid,$2,$3,$4,'better-auth','user',$1::text,'active')",
      [actor.authBindingId, actor.tenantId, actor.principalId, STAFF_AUTHENTICATION_NAMESPACE_ID],
    );
    ownedRelations.push(relationship('tenant', actor.tenantId, 'member', 'principal', actor.principalId));
  }
  for (const actor of actorScopes) {
    yield* query(
      "INSERT INTO core.legal_entities (legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status) VALUES ($1::uuid,$2,'Historical TAX fixture','CZ',$1::text,'active')",
      [actor.legalEntityId, actor.tenantId],
    );
    const entity = toLegalEntityAccessObjectId(actor.tenantId, actor.legalEntityId);
    const module = toModuleAccessObjectId(actor.tenantId, actor.legalEntityId, MODULE);
    const permission = toContextPermissionAccessObjectId(actor.tenantId, actor.legalEntityId, {
      moduleId: MODULE,
      permission: 'tax.governed.read',
    });
    if (entity === undefined || module === undefined || permission === undefined) {
      return yield* new HistoricalAccessFixtureError({ reason: 'Invalid fixture scope' });
    }
    ownedRelations.push(
      relationship('legal_entity', entity, 'tenant', 'tenant', actor.tenantId),
      relationship('legal_entity', entity, 'member', 'principal', actor.principalId),
      relationship('module_access', module, 'legal_entity', 'legal_entity', entity),
      relationship('module_access', module, 'accessor', 'principal', actor.principalId),
      relationship('context_permission', permission, 'tenant', 'tenant', actor.tenantId),
      relationship('context_permission', permission, 'grantee', 'principal', actor.principalId),
    );
  }
  // The runner re-decides every protected Action under its access scope's shared fence. Seed each
  // tenant's context scope and every Selling Legal Entity scope with a Ready fence, as Core bootstrap does.
  const accessScopes = [
    ...tenantIds.map((id) => ({ legalEntityId: null, tenantContextId: id, tenantId: id })),
    ...actorScopes.map((actor) => ({
      legalEntityId: actor.legalEntityId,
      tenantContextId: null,
      tenantId: actor.tenantId,
    })),
  ];
  for (const scope of accessScopes) {
    const scopeId = yield* nextUuid;
    yield* query(
      'INSERT INTO core.access_scopes (scope_id,tenant_id,tenant_context_id,legal_entity_id) VALUES ($1,$2,$3,$4)',
      [scopeId, scope.tenantId, scope.tenantContextId, scope.legalEntityId],
    );
    yield* query("INSERT INTO core.access_scope_fences (scope_id,tenant_id,state,revision) VALUES ($1,$2,'Ready',1)", [
      scopeId,
      scope.tenantId,
    ]);
  }
  for (const registration of [declareSellerVatRegimeAction, finalizeOrderTaxAction]) {
    ownedRelations.push(
      relationship(
        'action',
        `ak_${Buffer.from(registration.descriptor.actionKey).toString('base64url')}`,
        'executor',
        'principal',
        principalId,
      ),
    );
  }
  relationshipsWritten = true;
  yield* changeRelationships(ownedRelations, v1.RelationshipUpdate_Operation.TOUCH);
  const moduleStates = TenantModuleStateServiceLive.pipe(
    Layer.provide(
      CorePersistenceLive.pipe(Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest))),
    ),
  );
  const stateGate = ModuleStateGateLive.pipe(Layer.provide(moduleStates));
  const gateway = ModuleEntrypointGatewayLive.pipe(Layer.provide(stateGate));
  // The one access gate decides every protected read and Action (CUTOVER-PLAN §3.1): this fixture
  // grants the capability in each actor's own Selling Legal Entity scope and nowhere else.
  const accessGate = makeSellerScopedAccessGate(actorScopes.map((actor) => actor.legalEntityId));
  const resolver = OperationalScopeResolverLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        CorePersistenceLive.pipe(Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest))),
        ContextAccessLive,
        accessGate.layer,
      ),
    ),
  );
  const dependencies = Layer.mergeAll(
    CorePersistenceLive.pipe(Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest))),
    ContextAccessLive,
    gateway,
    resolver,
    accessGate.layer,
  );
  const compositionSource = Effect.succeed(snapshot).pipe(
    makeActiveApplicationCompositionService,
    Layer.succeed(ActiveApplicationCompositionService),
  );
  // Keep the declared scripted gate already bound: a live authority preparation cannot rebind a double.
  // The production runner still owns the real module gates, composition lock and access fence.
  const actionRuntime = Layer.effect(
    ActionRuntime,
    Effect.gen(function* historicalActionRuntime() {
      return makeActionRuntime(
        yield* CoreDatabase,
        yield* ActionRepository,
        yield* ActionPermission,
        yield* OperationalScopeResolver,
        {
          accessDecision: accessGate.bound,
          applicationComposition: yield* ActiveApplicationCompositionService,
          contextAccess: yield* ContextAccess,
          databaseIdentities: yield* DatabaseIdentityEnrollmentContext,
          expectedDeployment: deployment,
          moduleEntrypointGateway: yield* ModuleEntrypointGateway,
          moduleStateGate: yield* ModuleStateGate,
          ownerRegistration: taxRegistration,
        },
      );
    }),
  );
  const runtimes = Layer.mergeAll(
    makeReadRuntimeLive(deployment, taxRegistration).pipe(
      Layer.provide(dependencies),
      Layer.provide(compositionSource),
      // The module also hosts reads that call other modules; none of them runs here.
      Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer)))),
    ),
    actionRuntime.pipe(
      Layer.provide(
        Layer.mergeAll(dependencies, stateGate, ActionPermissionLive, ActionRepositoryLive, compositionSource),
      ),
    ),
  ).pipe(
    Layer.provide(Layer.succeed(DatabaseConfig, yield* parseDatabaseConfig({ DATABASE_URL: runtimeUrl }))),
    Layer.provideMerge(staffAuthenticationNamespaceRegistryLayer(['tax'])),
    Layer.provideMerge(makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
    Layer.provide(NodeServices.layer),
  );
  const context = yield* Layer.build(runtimes);
  const reads = Context.get(context, ReadRuntime);
  const actions = Context.get(context, ActionRuntime);
  const principals = yield* pipe(
    actorScopes,
    Effect.forEach((actor) =>
      Schema.decodeEffect(TrustedPrincipalContextSchema)({
        ...actor,
        authContextRef: `better-auth-session:${actor.authBindingId}`,
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'session',
      }).pipe(
        // Fixture the already-authenticated boundary. Cryptographic assertion verification/redemption is outside this test.
        Effect.map((principal) => trustVerifiedGatewayPrincipalContext(principal, snapshot.composition.revision)),
      ),
    ),
  );
  const [principal] = principals;
  if (principal === undefined) {
    return yield* new HistoricalAccessFixtureError({ reason: 'Missing primary fixture principal' });
  }
  yield* actions
    .runAction({
      audience: 'tax',
      payload: {
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        expectedCurrentRevision: 0,
        reason: 'Disposable historical-access declaration',
        regime: 'NON_PAYER',
      },
      principal,
      registration: declareSellerVatRegimeAction,
      transport: yield* transport,
    })
    .pipe(Effect.provide(context));
  const input = evaluationRequestInput(
    {
      catalog: [],
      purchase: purchaseBindingInput(['o1'], { sellingLegalEntityRef: sellerId, tenantId }),
      taxRelevantTime: T,
    },
    ['o1'],
  );
  const { taxRelevantTime: _time, ...candidate } = input;
  const payload = {
    candidate,
    orderCommitmentTime: T,
    provenanceRef: 'fixture:historical-access',
    reason: 'Disposable historical-access final',
    submissionRef: `history-${yield* nextUuid}`,
  };
  const final = yield* actions
    .runAction({
      audience: 'tax',
      payload,
      principal,
      registration: finalizeOrderTaxAction,
      transport: yield* transport,
    })
    .pipe(Effect.provide(context));
  if (!Schema.is(FinalizeOrderTaxResultSchema.members[0])(final)) {
    return yield* new HistoricalAccessFixtureError({ reason: 'Governed action did not persist a successful final' });
  }
  const readFinal = (selected = principal) =>
    transport.pipe(
      Effect.flatMap((readTransport) =>
        reads.runRead({
          audience: 'tax',
          input: { submissionRef: payload.submissionRef },
          principal: selected,
          registration: finalOrderTaxRead,
          transport: readTransport,
        }),
      ),
      Effect.provide(context),
    );
  const evaluate = () =>
    transport.pipe(
      Effect.flatMap((readTransport) =>
        reads.runRead({ audience: 'tax', input, principal, registration: taxEvaluationRead, transport: readTransport }),
      ),
      Effect.provide(context),
    );
  const write = () =>
    transport.pipe(
      Effect.flatMap((actionTransport) =>
        actions.runAction({
          audience: 'tax',
          payload,
          principal,
          registration: finalizeOrderTaxAction,
          transport: actionTransport,
        }),
      ),
      Effect.provide(context),
    );
  const setState = (state: string) =>
    query('UPDATE core.tenant_module_states SET state=$1 WHERE tenant_id=$2 AND module_key=$3', [
      state,
      tenantId,
      MODULE,
    ]);
  const permissionId = toContextPermissionAccessObjectId(tenantId, sellerId, {
    moduleId: MODULE,
    permission: 'tax.governed.read',
  });
  if (permissionId === undefined) {
    return yield* new HistoricalAccessFixtureError({ reason: 'Missing fixture permission identity' });
  }
  const grant = relationship('context_permission', permissionId, 'grantee', 'principal', principalId);
  return {
    accessGate,
    changeRelationships,
    compositionRevision: snapshot.composition.revision,
    evaluate,
    final,
    grant,
    payload,
    principals,
    query,
    readFinal,
    sellerId,
    setState,
    tenantId,
    write,
  };
});

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })(
  'historical final Order Tax access',
  (suite) => {
    suite.effect(
      'E29: real Core runtime preserves frozen final reads across inactive suspended and archived states',
      () =>
        Effect.scoped(
          Effect.gen(function* historicalLifecycle() {
            const test = yield* fixture();
            const active = yield* test.readFinal();
            expect(active.handoff).toEqual(test.final.handoff);
            yield* test.evaluate();
            for (const state of ['read_only', 'deprecated']) {
              yield* test.setState(state);
              expect(yield* test.readFinal()).toEqual(active);
            }
            for (const state of ['inactive', 'suspended', 'archived']) {
              yield* test.setState(state);
              expect(yield* test.readFinal()).toEqual(active);
              expect(Schema.is(ModuleStateDeniedError)(yield* test.evaluate().pipe(Effect.flip))).toBe(true);
              expect(Schema.is(ModuleStateDeniedError)(yield* test.write().pipe(Effect.flip))).toBe(true);
            }
            yield* test.setState('quarantined');
            expect(Schema.is(ModuleStateDeniedError)(yield* test.readFinal().pipe(Effect.flip))).toBe(true);
            yield* Effect.scoped(
              Effect.gen(function* missingModuleState() {
                yield* Effect.acquireRelease(
                  test.query('DELETE FROM core.tenant_module_states WHERE tenant_id=$1 AND module_key=$2', [
                    test.tenantId,
                    MODULE,
                  ]),
                  () =>
                    test
                      .query(
                        "INSERT INTO core.tenant_module_states (tenant_id,module_key,state) VALUES ($1,$2,'quarantined')",
                        [test.tenantId, MODULE],
                      )
                      .pipe(Effect.orDie),
                );
                expect(Schema.is(ModuleStateDeniedError)(yield* test.readFinal().pipe(Effect.flip))).toBe(true);
              }),
            );
          }),
        ),
    );

    suite.effect(
      'E30: a revoked Selling Legal Entity capability and the PostgreSQL scope prevent unauthorized historical final recovery',
      () =>
        Effect.scoped(
          Effect.gen(function* historicalAuthorization() {
            const test = yield* fixture();
            const active = yield* test.readFinal();
            yield* test.setState('inactive');
            // v2 decides the read's own capability in the selected Selling Legal Entity's scope (O7);
            // revoking the holder's assignment there denies the historical final before any owner lookup.
            test.accessGate.revoke(test.sellerId);
            expect(Schema.is(ReadPermissionDenied)(yield* test.readFinal().pipe(Effect.flip))).toBe(true);
            test.accessGate.restore(test.sellerId);
            expect(yield* test.readFinal()).toEqual(active);
            for (const principal of test.principals.slice(1)) {
              expect(Schema.is(ReadHandlerNotFound)(yield* test.readFinal(principal).pipe(Effect.flip))).toBe(true);
            }
            const rows = yield* test.query(
              'SELECT count(*)::int AS count FROM tax.tax_order_tax_finalizations WHERE tenant_id=$1 AND legal_entity_id=$2 AND submission_ref=$3',
              [test.tenantId, test.sellerId, test.payload.submissionRef],
            );
            expect(rows.rows).toEqual([{ count: 1 }]);
          }),
        ),
    );

    suite.effect('E31: invalid Composition denies the registered historical final before owner lookup', () =>
      Effect.scoped(
        Effect.gen(function* historicalCompositionAuthority() {
          const test = yield* fixture();
          const active = yield* test.readFinal();
          const saved = yield* test.query(
            'SELECT phase FROM core.application_composition_authority WHERE revision=$1',
            [test.compositionRevision],
          );
          const [authority] = yield* Schema.decodeUnknownEffect(
            Schema.NonEmptyArray(Schema.Struct({ phase: Schema.String })),
          )(saved.rows);
          yield* Effect.scoped(
            Effect.gen(function* drainingComposition() {
              yield* Effect.acquireRelease(
                test.query("UPDATE core.application_composition_authority SET phase='draining' WHERE revision=$1", [
                  test.compositionRevision,
                ]),
                // A draining revision returns to active only through a recorded drain abandonment.
                () =>
                  (authority.phase === 'active'
                    ? test.query(
                        "INSERT INTO core.application_composition_drain_abandonments (revision,initiated_by,operator_name,reason,lease_valid_until) VALUES ($1,'operator','historical-tax-test','Restore the fixture authority after the draining case',clock_timestamp())",
                        [test.compositionRevision],
                      )
                    : test.query('UPDATE core.application_composition_authority SET phase=$1 WHERE revision=$2', [
                        authority.phase,
                        test.compositionRevision,
                      ])
                  ).pipe(Effect.orDie),
              );
              const failure = yield* test.readFinal().pipe(Effect.flip);
              expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
              expect(failure).toMatchObject({
                reason: 'The approved Application Composition no longer admits this Read',
              });
            }),
          );
          expect(yield* test.readFinal()).toEqual(active);
        }),
      ),
    );
  },
);
