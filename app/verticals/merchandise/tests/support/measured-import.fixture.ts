/* oxlint-disable anti-slop-effect/no-service-constructor-imports -- The fixture composes the Action runtime of one test over its own Tenant and database; expires: 2027-03-31. */
import { TrustedPrincipalContextSchema, defineAction, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { CORE_SEARCH_STAFF_NO_EPOCH, CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { makeCoreSearchStaffWriters } from '@app/core-runtime/search/structured/persistence-write';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { eq, sql } from 'drizzle-orm';
import { Clock, Context, Effect, Predicate, Result, Schema, Tracer } from 'effect';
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

/** The steps of one import, in the order it passes them. */
const STEPS = [
  'placeAsked',
  'placeTaken',
  'turnAsked',
  'planning',
  'planned',
  'rowAsked',
  'locked',
  'committed',
  'placeLeft',
] as const;
type Step = (typeof STEPS)[number];
const PassedStepsSchema = Schema.Record(Schema.Literals(STEPS), Schema.Int);
/** When an import passed each step (epoch ms); a step it never passed is missing. */
type Marks = Partial<Record<Step, number>>;

const stamp = (marks: Marks, step: Step) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((at) => Object.assign(marks, { [step]: at })),
    Effect.asVoid,
  );
/** The marks of the import a fiber runs, for the places every import of the pool shares. */
const CurrentMarks = Context.Reference<Marks>('@app/merchandise/tests/MeasuredImportMarks', {
  defaultValue: () => ({}),
});

/** The time of every step. Dies on a step that is missing or out of order: its times mean nothing. */
const passedInOrder = Effect.fnUntraced(function* passedInOrder(marks: Marks) {
  const passed = yield* Schema.decodeUnknownEffect(PassedStepsSchema)(marks).pipe(Effect.orDie);
  return STEPS.every((step, index) => passed[step] >= passed[STEPS[index - 1] ?? step])
    ? passed
    : yield* Effect.die(new Error('An import passed its steps out of order', { cause: passed }));
});

/**
 * The catalog import Action of one company on the production runtime, import queue and module state gate, against the
 * real tables. Nothing pauses it: each call answers how long it waited and how long it held the company row.
 */
export const measuredImports = Effect.fnUntraced(function* measuredImports() {
  const crypto = yield* SecureRandom.SecureRandom;
  const connections = yield* loadDatabaseConnectionPair();
  const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
  // One pool has one set of places for imports, as in a deployment. An import waits here before its transaction.
  const places = openBulkImportPlaces();
  const runtimeClient = Object.assign(yield* makeTestPgClient(connections.runtime.connectionString), {
    bulkImportPlaces: {
      take: Effect.fnUntraced(function* takeMeasured(tenant: string, callerWaits: boolean) {
        const marks = yield* CurrentMarks;
        yield* stamp(marks, 'placeAsked');
        yield* places.take(tenant, callerWaits);
        yield* stamp(marks, 'placeTaken');
        // Runs right before the place is given back.
        yield* Effect.addFinalizer(() => stamp(marks, 'placeLeft'));
      }),
    },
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

  /**
   * Runs one import. `movesPlan` commits a write of the catalog between its plan and the company row. `whileHeld` runs
   * once the import has the row, with the id of its database session: that import is stopped there and is not measured.
   */
  const run = Effect.fn('MeasuredImports.run')(function* run(
    command: (typeof ImportSourceCatalogPayloadSchema.Encoded)['command'],
    {
      idempotencyKey,
      movesPlan = false,
      whileHeld,
    }: {
      readonly idempotencyKey?: string;
      readonly movesPlan?: boolean;
      readonly whileHeld?: (importPid: number) => Effect.Effect<void>;
    } = {},
  ) {
    const marks: Marks = {};
    const mark = (step: Step) => stamp(marks, step);
    /** How often the import had a plan to confirm under the row, and worked out its change before and under the row. */
    const work = { plansConfirmed: 0, workedOutBeforeRow: 0, workedOutUnderRow: 0 };
    const tracer = Tracer.make({
      span: (options) => {
        if (options.name === 'MerchandiseStore.lockUnchangedHead') {
          work.plansConfirmed += 1;
        }
        if (options.name === 'Merchandise.evolveImport') {
          work[marks.locked === undefined ? 'workedOutBeforeRow' : 'workedOutUnderRow'] += 1;
        }
        return Tracer.nativeTracer.span(options);
      },
    });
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
          return Object.assign((...input: Parameters<typeof factory>) => factory(...input), {
            beforeTenantLock: (...input: Parameters<typeof beforeTenantLock>) =>
              mark('planning').pipe(Effect.andThen(beforeTenantLock(...input)), Effect.tap(afterPlan)),
          });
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
        if (whileHeld !== undefined) {
          const [session] = yield* transaction
            .execute<{ readonly pid: number }>(sql`select pg_backend_pid() as pid`, 'objects')
            .pipe(Effect.orDie);
          yield* whileHeld(session?.pid ?? 0);
        }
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
            marks.turnAsked = clock.currentTimeMillisUnsafe();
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
        Effect.provideService(CurrentMarks, marks),
        Effect.withTracer(tracer),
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
      marks,
      /** The variants whose stock each answered product is proved to hold. */
      stockTaken: Result.match(answer, {
        onFailure: () => [],
        onSuccess: (result) =>
          Predicate.hasProperty(result, 'proposalId')
            ? []
            : [
                ...(result.sourceUpsert === undefined ? [] : [result.sourceUpsert]),
                ...(result.sourceUpserts ?? []),
              ].map((upsert) => ('stockTaken' in upsert ? upsert.stockTaken : undefined)),
      }),
      work,
    };
  });
  /** Runs one import that must commit: how long it waited at each place, planned and held the company row. */
  const measure = Effect.fn('MeasuredImports.measure')(function* measure(...input: Parameters<typeof run>) {
    const { answer, marks, work } = yield* run(...input);
    if ('failure' in answer) {
      return yield* Effect.die(new Error(`A measured import failed: ${answer.failure}`));
    }
    const at = yield* passedInOrder(marks);
    return {
      /** For its turn inside the transaction, where imports of another pool or process wait. */
      advisoryWaitMs: at.planning - at.turnAsked,
      at,
      holdMs: at.committed - at.locked,
      outcomes: answer.outcomes,
      /** For the company's place in this pool, before the transaction. */
      placeWaitMs: at.placeTaken - at.placeAsked,
      planMs: at.planned - at.planning,
      rowWaitMs: at.locked - at.rowAsked,
      work,
    };
  });
  /** Imports the first products of the company, so that its catalog and VAT rates stand and later imports can plan. */
  const warm = (commands: readonly Parameters<typeof run>[0][]) =>
    Effect.forEach(commands, (command) => run(command), { concurrency: 1, discard: true });
  return { admin, measure, run, store, warm };
});
