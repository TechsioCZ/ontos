/* oxlint-disable anti-slop-effect/no-service-constructor-imports -- The fixture composes the Action runtime of one test over its own Tenant and database; expires: 2027-03-31. */
import { TrustedPrincipalContextSchema, defineAction, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { CORE_SEARCH_STAFF_NO_EPOCH, CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { makeCoreSearchStaffWriters } from '@app/core-runtime/search/structured/persistence-write';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { eq, sql } from 'drizzle-orm';
import { Clock, Effect, Predicate, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { sealSelectedWorkloadDecision } from '../../../../packages/core-runtime/src/access/enforcement/workload-admission.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { openBulkImportPlaces } from '../../../../packages/core-runtime/src/db/bulk-import-places.ts';
import {
  coreRelations,
  legalEntities,
  principalAuthBindings,
  principals,
  tenantModuleStates,
  tenants,
} from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeModuleEntrypointGateway } from '../../../../packages/core-runtime/src/modules/module-entrypoint-gateway.ts';
import { makeModuleStateGate } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import type { ModuleStateGateService } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import { makeTenantModuleStateService } from '../../../../packages/core-runtime/src/modules/tenant-module-state-service.ts';
import type { OperationalScopeResolverService } from '../../../../packages/core-runtime/src/operations/context.ts';
import type { BoundAccessGate } from '../../../../packages/core-runtime/src/operations/access-gate.ts';
import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { makeScriptedBoundAccessGate } from '../../../../packages/core-runtime/src/testing/access-gate.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import {
  allowTenantPermissions,
  makeTestOperationOwner,
  openActionRuntimeOptions,
} from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../../../../packages/core-runtime/tests/support/database-identities.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { ImportSourceCatalogPayloadSchema } from '../../shared/actions/import-source-catalog.ts';
import { SYMMY_DEMO_CATALOG_IMPORT_WORKLOAD } from '../../shared/apis/demo-catalog-revision.ts';
import { handleApplyCommand, prepareApplyCommandServices } from '../../src/actions/command-execution.ts';
import { importSourceCatalogAction } from '../../src/actions/import-source-catalog.action.ts';
import { catalogHeads } from '../../src/database/schema.ts';
import { productStaffIndexUnit } from '../../src/search/product.staff-index.ts';
import { whereScope } from '../../src/services/merchandise-store.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { TaxRateSource } from '../../src/services/tax-rates.ts';
import { merchandiseManifest } from '../../vertical.manifest.ts';
import { TEST_TAX_BOOK } from './tax-fixtures.ts';

const MODULE = 'demo.merchandise';
const registrations = projectOntosStaffSearchRegistrations(merchandiseManifest) ?? [];

/** When one import passed each step (epoch ms). */
interface Marks {
  committed: number;
  /** How often the work was done under the company row: once when the catalog moved under the plan, else never. */
  directs: number;
  locked: number;
  planned: number;
  planning: number;
  queued: number;
  rowAsked: number;
}

/**
 * The catalog import Action of one company on the production runtime, import queue and module state gate, against the
 * real tables. Nothing pauses it: each call answers how long it waited and how long it held the company row.
 */
export const measuredImports = Effect.fnUntraced(function* measuredImports() {
  const crypto = yield* SecureRandom.SecureRandom;
  const connections = yield* loadDatabaseConnectionPair();
  const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
  // One pool has one set of places for imports, as in a deployment.
  const runtimeClient = Object.assign(yield* makeTestPgClient(connections.runtime.connectionString), {
    bulkImportPlaces: openBulkImportPlaces(),
  });
  const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const executor = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const [tenantId, legalEntityId, principalId, authBindingId] = yield* Effect.all(
    [crypto.uuidV4(), crypto.uuidV4(), crypto.uuidV4(), crypto.uuidV4()],
    { concurrency: 1 },
  );
  const store = { legalEntityId, tenantId };
  yield* admin
    .insert(tenants)
    .values({ defaultLocale: 'cs', name: 'Import', slug: `import-${tenantId}`, status: 'active', tenantId });
  yield* admin.insert(legalEntities).values({
    legalEntityId,
    legalName: 'Import s.r.o.',
    registrationCountry: 'CZ',
    registrationNumber: legalEntityId,
    status: 'active',
    tenantId,
  });
  yield* admin.insert(tenantModuleStates).values({ moduleKey: MODULE, state: 'active', tenantId });
  yield* admin
    .insert(principals)
    .values({ displayName: 'Symmy', kind: 'integration', principalId, status: 'active', tenantId });
  yield* admin.insert(principalAuthBindings).values({
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    principalAuthBindingId: authBindingId,
    principalId,
    provider: 'better_auth',
    providerSubjectId: authBindingId,
    status: 'active',
    subjectType: 'api_key',
    tenantId,
  });
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId,
    authContextRef: `better-auth-api-key:${principalId}`,
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    principalId,
    tenantId,
  });

  // The staff search of an empty company serves before its first product.
  const staffWriters = yield* makeCoreSearchStaffWriters({ registrations, writerModuleKey: MODULE });
  yield* admin.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, { moduleKey: MODULE, registrations, tenantId }),
  );
  const tenantScope: OperationalScope = { ...principal, correlationId: 'measured-import' };
  yield* executor.transaction((raw) =>
    Effect.gen(function* firstBuild() {
      const transaction = yield* installOperationalScope(raw, tenantScope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const writer = yield* staffWriters.forTransaction(transaction);
      const { buildingEpoch } = yield* writer.changeEpoch(
        { kind: 'begin-first', unit: productStaffIndexUnit },
        tenantScope,
      );
      yield* writer.changeEpoch(
        {
          expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
          kind: 'flip',
          nextEpoch: buildingEpoch ?? '',
          unit: productStaffIndexUnit,
        },
        tenantScope,
      );
    }),
  );

  const scripted = makeScriptedBoundAccessGate('allowed').bound;
  const accessDecision: BoundAccessGate = {
    ...scripted,
    decide: (input, transaction, operationAt) =>
      scripted
        .decide(input, transaction, operationAt)
        .pipe(
          Effect.map((answer) =>
            sealSelectedWorkloadDecision(answer, { carrier: input.carrier, scope: input.scope }, [
              SYMMY_DEMO_CATALOG_IMPORT_WORKLOAD,
            ]),
          ),
        ),
  };
  const companyScope: OperationalScopeResolverService = {
    resolve: (input) =>
      testOperationalScopeResolver.resolve(input).pipe(Effect.map((scope) => ({ ...scope, legalEntityId }))),
  };
  /** Another write of the company, as an order is: the plan made before it is no longer good. */
  const moveCatalog = admin
    .update(catalogHeads)
    .set({ revision: sql`${catalogHeads.revision}` })
    .where(whereScope(catalogHeads, store));
  const stateGate = makeModuleStateGate(makeTenantModuleStateService({ executor }));

  /** Runs one import; `movesPlan` commits a write of the catalog between its plan and the company row. */
  const run = Effect.fn('MeasuredImports.run')(function* run(
    command: (typeof ImportSourceCatalogPayloadSchema.Encoded)['command'],
    { idempotencyKey, movesPlan = false }: { readonly idempotencyKey?: string; readonly movesPlan?: boolean } = {},
  ) {
    const marks: Marks = { committed: 0, directs: 0, locked: 0, planned: 0, planning: 0, queued: 0, rowAsked: 0 };
    const mark = (step: Exclude<keyof Marks, 'directs'>) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((at) => Object.assign(marks, { [step]: at })),
        Effect.asVoid,
      );
    const clock = yield* Clock.Clock;
    const afterPlan = mark('planned').pipe(Effect.andThen(movesPlan ? moveCatalog.pipe(Effect.orDie) : Effect.void));
    // The registered Action as it is, with a mark at each step of its preparation.
    const registration = defineAction(
      importSourceCatalogAction.descriptor,
      handleApplyCommand,
      (transaction, scope) => persistenceService(transaction, { scope }),
      {
        prepareServices: Effect.fnUntraced(function* prepareMeasured(payload, context) {
          const factory = yield* prepareApplyCommandServices(payload, context);
          const { beforeTenantLock } = factory;
          if (beforeTenantLock === undefined) {
            return yield* Effect.die('An import plans before the company row');
          }
          return Object.assign(
            (...input: Parameters<typeof factory>) => {
              marks.directs += 1;
              return factory(...input);
            },
            {
              beforeTenantLock: (...input: Parameters<typeof beforeTenantLock>) =>
                mark('planning').pipe(Effect.andThen(beforeTenantLock(...input)), Effect.tap(afterPlan)),
            },
          );
        }),
      },
    );
    const moduleStateGate: ModuleStateGateService = {
      ...stateGate,
      recheckWrite: Effect.fnUntraced(function* recheckMeasured(...input) {
        const [transaction] = input;
        yield* mark('rowAsked');
        // The very lock the gate takes next: the moment it is held, before the gate reads on.
        yield* transaction
          .select({ tenantId: tenants.tenantId })
          .from(tenants)
          .where(eq(tenants.tenantId, tenantId))
          .for('no key update')
          .pipe(Effect.orDie);
        yield* mark('locked');
        yield* runtimeClient.afterCommit(mark('committed'));
        yield* stateGate.recheckWrite(...input);
      }),
    };
    const answer = yield* makeActionRuntime(
      { executor },
      makeActionRepository(crypto),
      { checkActionPermission: () => Effect.succeed('allowed' as const) },
      companyScope,
      {
        ...openActionRuntimeOptions,
        accessDecision,
        contextAccess: allowTenantPermissions,
        // The scripted gate has no authority rows to pin.
        lockAccessExecutionFence: () => Effect.void,
        moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
        moduleStateGate,
        onStage: (stage) => {
          if (stage === 'invocation_locked') {
            marks.queued = clock.currentTimeMillisUnsafe();
          }
        },
        ownerRegistration: makeTestOperationOwner({ actions: [registration], moduleId: MODULE }).ownerRegistration,
      },
    )
      .runAction({
        payload: { command, expectedRevision: 0, sourceRequestDigest: 'a'.repeat(64) },
        principal,
        registration,
        // What the Action HTTP runner asks for: the saved reply again, for a caller that lost it.
        savedReply: 'answer',
        transport: {
          correlationId: yield* crypto.uuidV4(),
          idempotencyKey: idempotencyKey ?? (yield* crypto.uuidV4()),
        },
      })
      .pipe(
        Effect.provideService(CoreSearchStaffWriters, staffWriters),
        Effect.provideService(TaxRateSource, { read: () => Effect.succeed(TEST_TAX_BOOK) }),
        Effect.result,
      );
    return {
      /** What an answered import did to each product; the tag of the failure otherwise. */
      answer: Result.match(answer, {
        onFailure: (failure) => ({ failure: failure._tag }),
        onSuccess: (result) =>
          Predicate.hasProperty(result, 'proposalId')
            ? { failure: 'proposal' }
            : {
                outcomes: [
                  ...(result.sourceUpsert === undefined ? [] : [result.sourceUpsert]),
                  ...(result.sourceUpserts ?? []),
                ].map(({ outcome }) => outcome),
              },
      }),
      directs: marks.directs,
      holdMs: marks.committed - marks.locked,
      planMs: marks.planned - marks.planning,
      queueWaitMs: marks.planning - marks.queued,
      rowWaitMs: marks.locked - marks.rowAsked,
    };
  });
  /** A company whose catalog and VAT rates stand, so that every import plans; the last one proves it. */
  const warm = Effect.fn('MeasuredImports.warm')(function* warm(
    commands: readonly Parameters<typeof run>[0][],
    probe: Parameters<typeof run>[0],
  ) {
    yield* Effect.forEach(commands, (command) => run(command), { concurrency: 1, discard: true });
    // Its plan is refused only when there is one.
    return (yield* run(probe, { movesPlan: true })).directs === 1;
  });
  return { admin, run, store, warm };
});
