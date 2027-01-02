/**
 * The SQL one governed Action call costs its receiver whatever the Action does: every statement the Action runtime and
 * its repository issue around an empty handler, for a verified gateway workload (an asynchronous job's owner call).
 */
import { NodeCrypto } from '@effect/platform-node';
import { Cause, Context, DateTime, Effect, Exit, Layer, Predicate, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';

import { AccessIntent } from '../../src/access/decision/authority.ts';
import { makeDrizzleAccessPrincipalKinds } from '../../src/access/enforcement/actor.ts';
import { makeDrizzleAccessDecisionLog } from '../../src/access/enforcement/decision-log.ts';
import { withReadAdmission } from '../../src/access/enforcement/admission-reads.ts';
import { AccessIntentLive } from '../../src/access/enforcement/intent-reader.ts';
import { makeDrizzleLegalEntityCandidates } from '../../src/access/enforcement/legal-entities.ts';
import { allowOwnerAuthorizationOverlay } from '../../src/access/enforcement/owner-overlay.ts';
import { TenantIntentLoader, makeTenantIntentLoader } from '../../src/access/intent/tenant-intent-loader.ts';
import { makeDrizzleAccessWorkloadBindings } from '../../src/access/workloads/bindings.ts';
import { defineAction } from '../../src/actions/definition.ts';
import { defineGlobalPolicy } from '../../src/actions/policy.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import {
  RegisteredGatewayWorkloadSchema,
  preserveSystemPrincipalContextTrust,
  readVerifiedGatewayWorkload,
  trustVerifiedGatewayPrincipalContext,
} from '../../src/auth/system-principal-context-provenance.ts';
import { makeModuleEntrypointGateway } from '../../src/modules/module-entrypoint-gateway.ts';
import { defineSystemModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { makeModuleStateGate } from '../../src/modules/module-state-gate.ts';
import { defineOntosModuleManifest } from '../../src/modules/manifest.ts';
import { defineVerticalRuntimeRegistration } from '../../src/modules/runtime-registration.ts';
import { makeOperationalScopeRepository, makeOperationalScopeResolver } from '../../src/operations/context.ts';
import { makePersistedActionTestAccessGate, makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { fixtureActionAccess } from '../support/access-declaration-fixtures.ts';
import { makeTestDatabase } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { registeredGatewayRecoveryPrincipal } from '../support/registered-gateway-recovery.ts';

const company = '00000000-0000-4000-8000-000000000002';
const principalId = '00000000-0000-4000-8000-000000000003';
const tenantId = '00000000-0000-4000-8000-000000000001';
const actionInvocationId = '70000000-0000-4000-8000-000000000001';
const compositionRevision = 'a'.repeat(64);
const operationAt = DateTime.toDateUtc(DateTime.makeUnsafe(Date.parse('2026-12-24T09:00:00.000Z')));

const PayloadSchema = Schema.Struct({ amount: Schema.Finite });

const action = defineAction(
  {
    accessDeclaration: fixtureActionAccess('core.shell'),
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: 'fixed-cost.read.v1' },
    actionKey: 'shell.fixed-cost.change',
    auditProfile: 'standard',
    domainErrorSchema: Schema.Never,
    domainEvents: {},
    entrypoint: defineSystemModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'action_execution', provisioning: 'tenant_membership_default' },
      entrypointKey: 'shell.fixed-cost.change',
      moduleKey: 'core.shell',
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleKey: 'core.shell',
    payloadSchema: PayloadSchema,
    policies: [],
    resultSchema: Schema.Struct({ total: Schema.Finite }),
    schemaVersion: '1',
  },
  (payload) => Effect.succeed({ total: payload.amount }),
);

/** The same call for an Action that announces its change: one Domain Event and one Outbox Message. */
const announcingAction = defineAction(
  { ...action.descriptor, domainEvents: { 'fixed-cost.changed': PayloadSchema } },
  Effect.fn(function* announceChange(payload, context) {
    const changed = yield* context.addDomainEvent({
      eventType: 'fixed-cost.changed',
      payloadJson: { amount: payload.amount },
      producerModuleKey: 'core.shell',
      subjectModuleKey: 'core.shell',
      subjectResourceId: 'fixed-cost',
      subjectResourceType: 'fixed-cost',
    });
    yield* context.addOutboxMessage(changed, {
      payloadJson: { amount: payload.amount },
      producerModuleKey: 'core.shell',
      topic: 'fixed-cost.project',
    });
    return { total: payload.amount };
  }),
);

const ownerRegistration = () => {
  const base = makeModuleContractFixture({ appId: 'core-shell', moduleId: 'core.shell' }).manifest;
  return defineVerticalRuntimeRegistration({
    actions: [],
    manifest: defineOntosModuleManifest({
      ...base,
      publicSurface: { ...base.publicSurface, actions: [], api: {}, components: {} },
    }),
    outboxWorkers: [],
  });
};

/** A verified asynchronous job's principal, as the receiver holds it after it redeemed the job's assertion. */
const workloadPrincipal = Effect.gen(function* makeWorkloadPrincipal() {
  const recovered = registeredGatewayRecoveryPrincipal({
    declarationKey: 'core.shell.write',
    entrypointKey: 'shell.fixed-cost.change',
    principalId,
    requestHash: 'b'.repeat(64),
    tenantId,
    workloadKey: 'core.shell.source-write',
  });
  const { recovery: _recovery, ...fresh } = yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)(
    readVerifiedGatewayWorkload(recovered),
  );
  const workload = yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
    ...fresh,
    legalEntityId: company,
    legalEntityScope: 'optional',
    originalOwnerBindingIncarnation: '60000000-0000-4000-8000-000000000006',
    originalWorkloadBindingIncarnation: '60000000-0000-4000-8000-000000000005',
    originalWorkloadKey: 'integration.source-admit',
  });
  const source = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authContextRef: recovered.authContextRef,
    authMethod: 'system',
    principalId,
    tenantId,
  });
  return trustVerifiedGatewayPrincipalContext(source, compositionRevision, undefined, undefined, workload);
});

interface CallOptions {
  /** The Action announces its change with one Domain Event and one Outbox Message. */
  readonly announces?: boolean;
  /** The scripted answer of the source admission fence. */
  readonly fenceOpen?: boolean;
  /** The database refuses to insert the invocation. */
  readonly insertFails?: boolean;
}

const runCall = Effect.fn(function* runCall(options: CallOptions = {}) {
  const statements: string[] = [];
  const installedScopes: (readonly unknown[])[] = [];
  let requestHash = '';
  const invocationRow = (status: string) => ({
    action_invocation_id: actionInvocationId,
    completed_at: null,
    request_hash: requestHash,
    status,
    target_module_key: null,
    target_resource_id: null,
    target_resource_type: null,
  });
  const invocationRows = (text: string, params: readonly unknown[]) => {
    if (text.includes('insert into "core"."action_invocations"')) {
      requestHash = params.filter(Predicate.isString).find((value) => /^[\da-f]{64}$/u.test(value)) ?? '';
      return options.insertFails === true
        ? Effect.fail(new SqlError({ reason: new ConnectionError({ cause: new Error('insert refused') }) }))
        : Effect.succeed([invocationRow('received')]);
    }
    if (text.startsWith('update "core"."action_invocations"')) {
      return Effect.succeed(
        text.includes('"committed_reply_json"')
          ? [{ action_invocation_id: actionInvocationId }]
          : [invocationRow('running')],
      );
    }
    // The locked read of the owner transaction finds the created row.
    return Effect.succeed(text.includes('for update') ? [invocationRow('received')] : []);
  };
  const scopeRow = {
    legal_entity_id: company,
    operation_at: operationAt,
    role: 'ontos_runtime',
    tenant_id: tenantId,
  };
  const answer = (text: string, params: readonly unknown[]) => {
    if (text.includes('"core"."action_invocations"')) {
      return invocationRows(text, params);
    }
    if (text === 'select current_user::text as role') {
      return Effect.succeed([{ role: 'ontos_runtime' }]);
    }
    if (text.includes('pg_advisory_xact_lock_shared')) {
      return Effect.succeed([{ isolation: 'read committed', role: 'ontos_runtime' }]);
    }
    if (text.includes('application_composition_authority')) {
      return Effect.succeed([{ phase: 'active', revision: compositionRevision, unexpired: true }]);
    }
    if (text.includes('lock_source_execution_fence')) {
      return Effect.succeed([{ allowed: options.fenceOpen ?? true }]);
    }
    if (text.includes('lock_access_scope_fence')) {
      return Effect.succeed([{ state: 'Ready' }]);
    }
    if (text.includes('"core"."access_scopes"')) {
      return Effect.succeed([{ scope_id: '80000000-0000-4000-8000-000000000001' }]);
    }
    return Effect.succeed(text.includes('set_config') || text.includes('current_setting') ? [scopeRow] : []);
  };
  const executor = yield* makeTestDatabase(
    (statement, params) => {
      statements.push(statement);
      if (statement.includes('set_config')) {
        installedScopes.push(params);
      }
      return answer(statement, params);
    },
    { currentRole: null },
  );
  const principal = yield* workloadPrincipal;
  const moduleStateGate = makeModuleStateGate({
    getTenantModuleStates: () => Effect.succeed([]),
    listActiveTenantModules: () => Effect.succeed([]),
    listTenantModuleStates: () => Effect.succeed([]),
  });
  const runtime = makeActionRuntime(
    { executor },
    makeActionRepository(yield* SecureRandom.SecureRandom),
    { checkActionPermission: () => Effect.succeed('allowed') },
    {
      resolve: ({ correlationId }) =>
        Effect.succeed(
          preserveSystemPrincipalContextTrust(principal, {
            ...principal,
            correlationId,
            legalEntityId: company,
          }),
        ),
    },
    {
      accessDecision: makeScriptedBoundAccessGate('allowed').bound,
      databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
      moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
      moduleStateGate,
      ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
      ownerRegistration: ownerRegistration(),
      resolveCompositionRevision: () => Effect.succeed(compositionRevision),
    },
  );
  const call = {
    payload: { amount: 2 },
    principal,
    transport: { correlationId: 'fixed-cost', idempotencyKey: 'fixed-cost-1' },
  };
  const exit = yield* Effect.exit(
    options.announces === true
      ? runtime.runAction({ ...call, registration: announcingAction })
      : runtime.runAction({ ...call, registration: action }),
  );
  return { exit, installedScopes, statements };
});

const transactionOf = (statements: readonly string[], position: number) => {
  const begins = statements.flatMap((statement, index) => (statement === 'BEGIN' ? [index] : []));
  return statements.slice(begins[position], begins[position + 1]);
};

it.layer(NodeCrypto.layer)('The fixed SQL cost of one governed Action call', (suite) => {
  suite.effect('records a job call under its source fence with one scope install, and reads nothing twice there', () =>
    Effect.gen(function* fixedCostOfOneCall() {
      const { exit, installedScopes, statements } = yield* runCall();
      expect(Exit.isSuccess(exit)).toBe(true);
      // Before, the invocation's savepoint read the connected role and installed the same scope again: 23 statements in
      // all, 11 of them under the fence, with three scope installs. The change notification was a statement of its own (19),
      // and so was the lookup by idempotency key ahead of the insert (18).
      expect(statements).toHaveLength(17);
      const fenced = transactionOf(statements, 0);
      expect(fenced).toHaveLength(7);
      const order = [
        'BEGIN',
        'set_config',
        'lock_source_execution_fence',
        'SAVEPOINT',
        'insert into "core"."action_invocations"',
        'RELEASE SAVEPOINT',
        'COMMIT',
      ];
      expect(fenced.map((statement, index) => statement.includes(order[index] ?? 'no statement'))).toEqual(
        order.map(() => true),
      );
      // One install per transaction, each of exactly the call's own tenant and company.
      expect(installedScopes).toEqual([
        [tenantId, company],
        [tenantId, company],
      ]);
    }),
  );

  suite.effect('an announced change adds exactly its two inserts and locks no Tenant row for them', () =>
    Effect.gen(function* fixedCostOfAnEvent() {
      const { exit, statements } = yield* runCall({ announces: true });
      expect(Exit.isSuccess(exit)).toBe(true);
      // The event insert itself takes the Tenant's event order lock in the database. Before, a third statement locked
      // the Tenant row FOR UPDATE ahead of the inserts: 24 statements in all.
      expect(statements).toHaveLength(19);
      const event = statements.findIndex((statement) => statement.startsWith('insert into "core"."domain_events"'));
      expect(event).toBeGreaterThan(0);
      expect(statements[event + 1]).toMatch(/^insert into "core"\."outbox_messages"/u);
      expect(statements.filter((statement) => statement.includes('"core"."tenants"'))).toEqual([]);
    }),
  );

  suite.effect('records nothing when the source fence is closed', () =>
    Effect.gen(function* closedFence() {
      const { exit, statements } = yield* runCall({ fenceOpen: false });
      expect(Exit.isFailure(exit)).toBe(true);
      expect(statements.some((statement) => statement.includes('action_invocations'))).toBe(false);
      expect(statements.at(-1)).toBe('ROLLBACK');
    }),
  );

  suite.effect('keeps the savepoint: a refused invocation insert rolls back to it and answers its own failure', () =>
    Effect.gen(function* refusedInsert() {
      const { exit, statements } = yield* runCall({ insertFails: true });
      const failure = Exit.isFailure(exit) ? exit.cause.reasons.filter(Cause.isFailReason) : [];
      expect(failure.map(({ error }) => Predicate.isTagged(error, 'ActionInvocationPersistenceError'))).toEqual([true]);
      expect(statements.some((statement) => statement.startsWith('ROLLBACK TO SAVEPOINT'))).toBe(true);
      expect(statements.filter((statement) => statement === 'BEGIN')).toHaveLength(1);
    }),
  );
});

const STOREFRONT = 'core.storefront-client';
const scopeIds = {
  company: '80000000-0000-4000-8000-000000000002',
  tenant: '80000000-0000-4000-8000-000000000001',
};

/** A company Action a registered Storefront client runs, as `place-storefront-order` declares it, with one Policy. */
const storefrontAction = defineAction(
  {
    ...action.descriptor,
    accessDeclaration: fixtureActionAccess('core.shell'),
    accessWorkload: { reason: 'The registered Storefront places its own orders', workloads: [STOREFRONT] },
    entrypoint: defineSystemModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: 'shell.fixed-cost.change',
      moduleKey: 'core.shell',
      role: 'action',
    }),
    legalEntityScope: 'required',
    policies: [
      defineGlobalPolicy<typeof PayloadSchema.Type>({
        evaluate: () => Effect.void,
        policyKey: 'global.fixed-cost.v1',
      }),
    ],
  },
  (payload) => Effect.succeed({ total: payload.amount }),
);

/** A registered workload in its company, as the receiver holds it after it redeemed the Shell's assertion. */
const storefrontPrincipal = trustVerifiedGatewayPrincipalContext(
  Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'api-key:fixed-cost',
    authMethod: 'api_key',
    legalEntityId: company,
    principalId,
    tenantId,
  }),
  compositionRevision,
  { assertion: Redacted.make('verified-fixed-cost-assertion'), audience: 'catalog' },
);

interface ProtectedCallOptions {
  /** The bindings the registry answers, one per read; the last one answers every later read. */
  readonly bindings?: readonly (readonly string[])[];
  /** Two calls, both made while one Read's admission is open; the exit is the second call's. */
  readonly insideRead?: boolean;
  /** The fence state answered to the owner transaction's first lock. */
  readonly ownerFence?: 'Changing' | 'Unavailable';
}

/** One call through the production scope resolver, access gate and fence over one scripted connection. */
const runProtectedCall = Effect.fn(function* runProtectedCall(options: ProtectedCallOptions = {}) {
  const statements: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
  const bindings = options.bindings ?? [[STOREFRONT]];
  let bindingReads = 0;
  let inOwnerTransaction = false;
  let requestHash = '';
  const invocationRow = (status: string) => ({
    actionInvocationId,
    completedAt: null,
    requestHash,
    status,
    targetModuleKey: null,
    targetResourceId: null,
    targetResourceType: null,
  });
  const answer = (text: string, params: readonly unknown[]): readonly object[] => {
    if (text.includes('insert into "core"."action_invocations"')) {
      requestHash = params.filter(Predicate.isString).find((value) => /^[\da-f]{64}$/u.test(value)) ?? '';
      return [invocationRow('received')];
    }
    if (text.startsWith('update "core"."action_invocations"')) {
      return [invocationRow('running')];
    }
    if (text.includes('from "core"."action_invocations"')) {
      return text.includes('for update') ? [invocationRow('received')] : [];
    }
    if (text.includes('pg_advisory_xact_lock_shared')) {
      inOwnerTransaction = true;
      return [{ isolation: 'read committed', role: 'ontos_runtime' }];
    }
    if (text.includes('application_composition_authority')) {
      return [{ phase: 'active', revision: compositionRevision, unexpired: true }];
    }
    if (text.includes('current_user')) {
      return [{ legal_entity_id: company, operation_at: operationAt, role: 'ontos_runtime', tenant_id: tenantId }];
    }
    if (text.includes('lock_access_scope_fence')) {
      return [{ state: inOwnerTransaction ? (options.ownerFence ?? 'Ready') : 'Ready' }];
    }
    if (text.includes('"access_scope_fences"')) {
      return [scopeIds.tenant, scopeIds.company].map((scopeId) => ({ revision: 7, scopeId, state: 'Ready' }));
    }
    if (text.includes('from "core"."access_scopes"')) {
      return [{ scopeId: params.includes(company) ? scopeIds.company : scopeIds.tenant }];
    }
    if (text.includes('from "core"."access_workload_bindings"')) {
      const keys = bindings[Math.min(bindingReads, bindings.length - 1)] ?? [];
      bindingReads += 1;
      return keys.map((workloadKey) => ({ legalEntityId: company, ownedCompanyId: company, workloadKey }));
    }
    if (text.includes('from "core"."principals"')) {
      return [{ kind: 'integration' }];
    }
    if (text.includes('from "core"."tenants"')) {
      return [
        {
          bindingAuthenticationNamespaceId: null,
          bindingIssuingLegalEntityId: null,
          bindingPrincipalId: principalId,
          bindingRevision: 1,
          bindingRevokedAt: null,
          bindingStatus: 'active',
          bindingSubjectType: 'api_key',
          bindingTenantId: tenantId,
          impersonatorStatus: null,
          impersonatorTenantId: null,
          legalEntityStatus: 'active',
          legalEntityTenantId: tenantId,
          principalKind: 'integration',
          principalStatus: 'active',
          principalTenantId: tenantId,
          tenantStatus: 'active',
        },
      ];
    }
    return [];
  };
  const executor = yield* makeTestDatabase(
    (sql, params) => {
      statements.push({ params, sql });
      return Effect.succeed(answer(sql, params));
    },
    { currentRole: null },
  );
  const crypto = yield* SecureRandom.SecureRandom;
  const database = { enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT, executor };
  const candidates = makeDrizzleLegalEntityCandidates(database);
  const workloadBindings = makeDrizzleAccessWorkloadBindings(database);
  const live = yield* Layer.build(
    AccessIntentLive.pipe(Layer.provide(Layer.succeed(TenantIntentLoader, makeTenantIntentLoader(database)))),
  ).pipe(Effect.scoped);
  const intent = Context.get(live, AccessIntent);
  const { joined } = intent;
  if (joined === undefined) {
    return yield* Effect.die('The shipped intent source joins the owner transaction');
  }
  const accessDecision = yield* makePersistedActionTestAccessGate({
    database,
    ports: {
      candidates,
      check: { checkBulk: () => Effect.die('A registered workload never asks the engine') },
      decisionLog: makeDrizzleAccessDecisionLog(database, crypto),
      intent: { authorityFor: intent.authorityFor, joined },
      principalKinds: makeDrizzleAccessPrincipalKinds(database),
      workloadBindings,
    },
  });
  const moduleStateGate = makeModuleStateGate({
    getTenantModuleStates: () => Effect.succeed([]),
    listActiveTenantModules: () => Effect.succeed([]),
    listTenantModuleStates: () => Effect.succeed([]),
  });
  const runtime = makeActionRuntime(
    { executor },
    makeActionRepository(crypto),
    { checkActionPermission: () => Effect.die('A protected Action asks the access gate only') },
    yield* makeOperationalScopeResolver(
      makeOperationalScopeRepository(
        { executor, identityReads: { candidates, workloadBindings } },
        FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
      ),
      accessDecision,
    ),
    {
      accessDecision,
      databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
      moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
      moduleStateGate,
      ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
      ownerRegistration: ownerRegistration(),
      resolveCompositionRevision: () => Effect.succeed(compositionRevision),
    },
  );
  const call = runtime.runAction({
    payload: { amount: 2 },
    principal: storefrontPrincipal,
    registration: storefrontAction,
    transport: { correlationId: 'fixed-cost', idempotencyKey: 'fixed-cost-protected' },
  });
  const exit = yield* Effect.exit(
    options.insideRead === true ? withReadAdmission(call.pipe(Effect.andThen(call))) : call,
  );
  return { exit, statements };
});

/** Whether every reason of a failed call is a typed failure of exactly this tag. */
const failsOnlyWith = (exit: Exit.Exit<unknown, unknown>, tag: string): boolean =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.length > 0 &&
  exit.cause.reasons.every((reason) => Cause.isFailReason(reason) && Predicate.isTagged(reason.error, tag));

const sqlOf = (statements: readonly { readonly sql: string }[]) => statements.map(({ sql }) => sql);
const reading = (statements: readonly string[], table: string) =>
  statements.filter((statement) => statement.includes(`from "core"."${table}"`)).length;

it.layer(NodeCrypto.layer)('The fixed SQL cost of one protected company Action', (suite) => {
  suite.effect('reads the caller once for the admission and once under the fence, and takes that fence once', () =>
    Effect.gen(function* fixedCostOfProtectedCall() {
      const { exit, statements } = yield* runProtectedCall();
      expect(Exit.isFailure(exit) ? exit.cause.reasons : []).toEqual([]);
      const all = sqlOf(statements);
      const ownerAt = all.findIndex((statement) => statement.includes('pg_advisory_xact_lock_shared')) - 1;
      const admission = all.slice(0, ownerAt);
      const owner = all.slice(ownerAt);
      // Before, the scope resolution and the gate each read the caller's kind and bindings in transactions of their own,
      // the owner transaction took both fences twice, and a Policy's audit row and the notification were statements of
      // their own: 41 and 24. The lookup by idempotency key ahead of the insert was one more admission statement (26), and
      // the registry read installed the scope the kind read had just installed once more in the owner transaction (18).
      // Each fence resolves its scope in the lock statement, saving two calls per company authority check.
      expect([admission.length, owner.length]).toEqual([21, 15]);
      expect(reading(admission, 'principals')).toBe(0);
      expect(reading(admission, 'access_workload_bindings')).toBe(1);
      // The owner transaction decides on what it reads itself, after it holds the tenant's and the company's fence.
      expect(reading(owner, 'principals')).toBe(1);
      expect(reading(owner, 'access_workload_bindings')).toBe(1);
      const locks = owner.flatMap((statement, index) => (statement.includes('lock_access_scope_fence') ? [index] : []));
      expect(locks).toHaveLength(2);
      const decided = owner.findIndex((statement) => statement.includes('from "core"."principals"'));
      expect(locks.every((index) => index < decided)).toBe(true);
      // The owner transaction installs its scope when it opens and once for the decision, whose two reads follow it.
      const installs = statements
        .slice(ownerAt)
        .flatMap(({ params, sql }, index) => (sql.includes('set_config') ? [{ index, params }] : []));
      expect(installs).toEqual([
        { index: 3, params: [tenantId, company] },
        { index: decided - 1, params: [tenantId, company] },
      ]);
      expect(owner[decided + 1]).toContain('from "core"."access_workload_bindings"');
    }),
  );

  suite.effect('writes the same audit rows and notification, in the statements that already write them', () =>
    Effect.gen(function* evidenceOfProtectedCall() {
      const { statements } = yield* runProtectedCall();
      const audits = statements.filter(({ sql }) => sql.startsWith('insert into "core"."audit_events"'));
      expect(audits).toHaveLength(1);
      const values = audits[0]?.params ?? [];
      expect(values.filter((value) => value === 'action.policy_checked' || value === 'action.executed')).toEqual([
        'action.policy_checked',
        'action.executed',
      ]);
      expect(values.filter((value) => value === actionInvocationId)).toHaveLength(2);
      const settled = statements.at(-2);
      expect(settled?.sql).toMatch(/^update "core"\."action_invocations".* returning .*pg_notify\(/u);
      expect(settled?.params).toContain(`${tenantId}|${company}|core.shell`);
      expect(statements.at(-1)?.sql).toBe('COMMIT');
    }),
  );

  suite.effect("asks every question again for each Action inside one Read's admission", () =>
    Effect.gen(function* actionsInsideRead() {
      const alone = yield* runProtectedCall();
      const inside = yield* runProtectedCall({ insideRead: true });
      expect(Exit.isSuccess(inside.exit)).toBe(true);
      expect(sqlOf(inside.statements)).toEqual([...sqlOf(alone.statements), ...sqlOf(alone.statements)]);
    }),
  );

  suite.effect('refuses a caller whose binding was revoked after the admission read it', () =>
    Effect.gen(function* revokedBeforeOwner() {
      const { exit, statements } = yield* runProtectedCall({ bindings: [[STOREFRONT], []] });
      expect(failsOnlyWith(exit, 'ActionPermissionDenied')).toBe(true);
      const all = sqlOf(statements);
      expect(all).toContain('ROLLBACK');
      expect(all.some((statement) => statement.includes('"committed_reply_json" ='))).toBe(false);
    }),
  );

  for (const state of ['Changing', 'Unavailable'] as const) {
    suite.effect(`decides nothing in the owner transaction while its fence is ${state}`, () =>
      Effect.gen(function* fenceNotReady() {
        const { exit, statements } = yield* runProtectedCall({ ownerFence: state });
        expect(failsOnlyWith(exit, 'ActionPermissionCheckError')).toBe(true);
        const all = sqlOf(statements);
        const owner = all.slice(all.findIndex((statement) => statement.includes('pg_advisory_xact_lock_shared')));
        expect(reading(owner, 'principals')).toBe(0);
        expect(owner.some((statement) => /^(?:insert|update)/u.test(statement))).toBe(false);
        expect(owner.at(-1)).toBe('ROLLBACK');
      }),
    );
  }
});
