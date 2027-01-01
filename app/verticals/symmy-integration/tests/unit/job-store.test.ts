import { isDeepStrictEqual } from 'node:util';

import {
  defineDatabaseIdentityEnrollment,
  ScopedRoutineInvocationError,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { bindActionTestCommitTransaction, installOperationalScope } from '@app/core-runtime/testing/actions';
import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { AdmitSymmySyncPayloadSchema } from '../../shared/actions/admit-symmy-sync.ts';
import { SymmyFixtureExecutionPlanSchema, SymmyPinnedJobPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobIdSchema } from '../../shared/domain/symmy-job-identities.ts';
import { admitSymmySyncAction } from '../../src/actions/admit-symmy-sync.action.ts';
import { symmyImportsServices } from '../../src/api/symmy-imports.read.ts';
import { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { stockOperation } from '../../src/persistence/symmy-stock-plan.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const id = (suffix: number) => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const tenantId = id(1);
const principalId = id(2);
const routeId = id(3);
const admissionId = id(4);
const executorPrincipalId = id(5);
const bindingIncarnation = id(6);
const governanceLegalEntityId = id(7);
const jobId = id(8);
const recordedAt = '2026-01-01T00:00:00.000Z';
const lifecyclePolicy = { policyId: 'stock-retention', revision: 'v1' };
/** More rows than a batch could once hold: an admission costs the same statements whatever its size. */
const batchSize = 40;

const scope: OperationalScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: id(9),
    authContextRef: 'api-key:job-store-unit',
    authMethod: 'api_key',
    principalId,
    tenantId,
  }),
  correlationId: 'job-store-unit',
};
const inventoryRef = (kind: string, suffix: number) => ({
  moduleId: 'commerce.inventory',
  resourceId: id(suffix),
  resourceType: `commerce.inventory.${kind}`,
  tenantId,
});
const unitRef = {
  moduleId: 'commerce.catalog',
  resourceId: id(10),
  resourceType: 'commerce.catalog.product-unit',
  tenantId,
};
const qualification = {
  customerConfigurationId: 'configuration',
  externalScope: 'scope',
  issuer: { backendId: 'backend', backendKind: 'external_business_system' },
  namespace: 'stock',
};
const policyRef = inventoryRef('source-provisioning-policy', 11);
const stockLocationRef = inventoryRef('stock-location', 12);
const encodedTemplate = {
  inventoryBackendId: 'backend',
  inventorySource: {
    ...qualification,
    locations: [{ locationKey: 'warehouse', stockLocationRef }],
    policyRef,
    unitRef,
  },
  items: [
    {
      effects: [{ effectKey: 'stock', operation: stockOperation }],
      itemKey: 'stock',
      source: { entityKind: 'STOCK', issuerId: 'erp', sourceNamespace: 'stock', sourceRecordId: 'enrollment' },
    },
  ],
};
const rows = Array.from({ length: batchSize }, (_, index) => index);
const input = Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema)({
  idempotencyKey: 'stock-batch-1',
  routeKey: 'inventoryStockBatch',
  stock: rows.map((index) => ({
    businessObservedAt: recordedAt,
    itemKey: `SKU-${index}`,
    locationKey: 'warehouse',
    quantity: { amount: '1', unitRef },
    revision: 'r1',
    sourceReference: `row-${index}`,
  })),
  stockFacts: rows.map((index) => ({
    request: { ...qualification, itemKey: `SKU-${index}`, locationKey: 'warehouse' },
    resolution: {
      _tag: 'RESOLVED',
      policyRef,
      positionRef: inventoryRef('stock-position', 100 + index),
      stockItemRef: inventoryRef('stock-item', 200 + index),
      stockLocationRef,
      unitRef,
    },
  })),
});

/** One admitted stock effect as the plan of its job pins it, and as its ledger row repeats it. */
const stockTarget = inventoryRef('stock-position', 100);
const pinnedStock = {
  effectKey: 'stock',
  itemId: id(1000),
  ref: {
    effectId: id(2000),
    mappingVersion: 'mapping-1',
    occurrence: {
      occurrenceId: 'row-0',
      record: {
        entityKind: 'STOCK',
        issuerId: 'erp',
        route: { integrationRouteId: routeId, tenantId },
        sourceNamespace: 'stock',
        sourceRecordId: 'enrollment',
      },
    },
    operation: stockOperation,
    originalTarget: stockTarget,
    routeRevision: 'route-1',
  },
};
const pinnedOnto = (target: Readonly<Record<string, string>>) => ({
  ...pinnedStock,
  ref: { ...pinnedStock.ref, originalTarget: { ...stockTarget, ...target } },
});
type PinnedStock = Omit<typeof pinnedStock, 'ref'> & { readonly ref: Schema.Json };
/** What the database answers the status of that job from: the stored pin is named only when it is not the plan's. */
const storedFacts = ({
  outcome = null,
  planned = pinnedStock,
  state = 'planned',
  stored = pinnedStock,
}: {
  readonly outcome?: Schema.Json;
  readonly planned?: PinnedStock;
  readonly state?: string;
  readonly stored?: PinnedStock;
} = {}) => {
  const row = { effectId: pinnedStock.ref.effectId, outcome, state, version: 1 };
  return {
    effects: [isDeepStrictEqual(stored, planned) ? row : { ...row, effect: stored }],
    jobId,
    legalEntityId: null,
    mappingVersion: 'mapping-1',
    originalPrincipalId: principalId,
    plan: { items: [{ effects: [planned], itemId: pinnedStock.itemId, itemKey: 'stock' }] },
    routeId,
    routeRevision: 'route-1',
  };
};

const decodeFixturePlan = Schema.decodeUnknownOption(Schema.fromJsonString(SymmyFixtureExecutionPlanSchema));
const decodePinnedPlan = Schema.decodeUnknownOption(Schema.fromJsonString(SymmyPinnedJobPlanSchema));
const isDigest = Schema.is(Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)));

/** What `pin_symmy_fixture_plan` returns: the plan with an identity for every item and effect. */
const pinPlan = (plan: SymmyFixtureExecutionPlan) => ({
  inventoryBackendId: plan.inventoryBackendId,
  items: plan.items.map(({ effects, itemKey, source, sourceOccurrenceId, unsupportedBranches = [] }, item) => ({
    effects: effects.map(({ effectKey, intent, operation, originalTarget }) => ({
      effectKey,
      intent,
      itemId: id(1000 + item),
      ref: {
        effectId: id(2000 + item),
        mappingVersion: 'mapping-1',
        occurrence: {
          occurrenceId: sourceOccurrenceId,
          record: { ...source, route: { integrationRouteId: routeId, tenantId } },
        },
        operation,
        originalTarget,
        routeRevision: 'route-1',
      },
    })),
    itemId: id(1000 + item),
    itemKey,
    unsupportedBranches: unsupportedBranches.map((branch) => ({ ...branch, branchId: id(4000 + item) })),
  })),
});

const pinnedRows = (params: readonly unknown[]) =>
  params.flatMap((param) => Option.toArray(decodeFixturePlan(param))).map((plan) => ({ plan: pinPlan(plan) }));

// The scripted client reads rows by position, so each row lists every column in its table's (alphabetical) order.
const retentionRow = {
  createdAt: recordedAt,
  governanceLegalEntityId,
  policyId: lifecyclePolicy.policyId,
  retentionMs: 86_400_000,
  revision: lifecyclePolicy.revision,
  routeFamily: null,
  routeId,
  targetLegalEntityId: null,
  tenantId,
};
const routeRow = {
  active: true,
  changeToken: 1,
  fixtureIds: ['INTERNAL_C14'],
  fixturePlan: encodedTemplate,
  legalEntityId: null,
  lifecyclePolicy,
  mappingVersion: 'mapping-1',
  principalId,
  routeCode: null,
  routeId,
  routeKey: 'inventoryStockBatch',
  routeRevision: 'route-1',
  tenantId,
};
const savedAdmission = (params: readonly unknown[]) => {
  const [executionPlan] = params.flatMap((param) => Option.toArray(decodePinnedPlan(param)));
  const [idempotencyDigest, intentDigest] = params.filter(isDigest);
  return {
    admissionId,
    admittedAt: recordedAt,
    executionPlan,
    idempotencyDigest,
    intentDigest,
    legalEntityId: null,
    lifecyclePolicy,
    mappingVersion: 'mapping-1',
    principalId,
    requestBodyDigest: null,
    requestDigest: null,
    requestPart: null,
    requestParts: null,
    retentionReceipt: null,
    routeId,
    routeKey: 'inventoryStockBatch',
    routeRevision: 'route-1',
    tenantId,
  };
};

/** The statements of one admission by the fact they read or write; anything unscripted is a defect. */
const statementKinds = [
  ['scope', "set_config('ontos.tenant_id'"],
  ['route-lock', 'lock_symmy_enrollment_snapshot'],
  ['pin', 'pin_symmy_fixture_plan'],
  ['fence-open', 'open_source_execution_fence'],
  ['fence-lock', 'lock_source_execution_fence'],
  ['fence-read', 'read_source_execution_fence'],
  ['enrollment', 'from "core"."access_workload_bindings"'],
  ['original', 'from "core"."action_invocations"'],
  ['attempt-insert', 'insert into "symmy_integration"."sync_admission_attempts"'],
  ['attempt-read', 'from "symmy_integration"."sync_admission_attempts"'],
  ['admission-insert', 'insert into "symmy_integration"."sync_admissions"'],
  ['admission-read', 'from "symmy_integration"."sync_admissions"'],
  ['retention', 'from "symmy_integration"."route_retention_policies"'],
  ['job-read', 'from "symmy_integration"."import_jobs"'],
  ['route', 'from "symmy_integration"."job_routes"'],
] as const;
type StatementKind = (typeof statementKinds)[number][0];

type JobStore = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;

interface DatabaseState {
  /** The admission another invocation already linked this one to. */
  readonly attemptLinkedTo?: string;
  readonly enrolled?: boolean;
  /** False when no job was admitted yet. */
  readonly job?: boolean;
  /** What the poll projects of a job that holds a plan. */
  readonly jobFacts?: object;
  readonly saved?: ReturnType<typeof savedAdmission>;
}
const useStore = <A, E>(
  executor: ScopedTransactionExecutor,
  invocationId: string,
  use: (store: JobStore) => Effect.Effect<A, E>,
) => {
  const bound = bindActionTestCommitTransaction(executor, {
    actionInvocationId: invocationId,
    registration: admitSymmySyncAction,
    scope,
  });
  return symmyJobStoreFactory(bound.transaction, scope).pipe(
    Effect.flatMap(use),
    Effect.ensuring(Effect.sync(bound.close)),
  );
};
const makeStore = (state: DatabaseState = {}) => {
  const statements: { readonly kind: StatementKind; readonly sql: string }[] = [];
  let { saved } = state;
  const respond = (kind: StatementKind, params: readonly unknown[]): readonly object[] => {
    const answers = {
      'admission-insert': () => {
        saved = savedAdmission(params);
        return [saved];
      },
      'admission-read': () => (saved === undefined ? [] : [saved]),
      'attempt-insert': () => (state.attemptLinkedTo === undefined ? [{ admissionId }] : []),
      'attempt-read': () => [{ admissionId: state.attemptLinkedTo ?? admissionId }],
      enrollment: () =>
        state.enrolled === false
          ? []
          : [{ bindingIncarnation, companyRegistered: true, principalId: executorPrincipalId }],
      'fence-lock': () => [{ lock_source_execution_fence: true }],
      'fence-open': () => [{ allowed: true }],
      'fence-read': () => [
        {
          action_key: 'integration.symmy.admit-symmy-sync',
          admission_invocation_id: admissionId,
          fence_state: 'open',
          legal_entity_id: null,
          original_principal_id: principalId,
        },
      ],
      // The select order of the poll: job id, phase, then whether the job holds a plan.
      // And last what its status is projected from.
      'job-read': () =>
        state.job === false
          ? []
          : [{ jobId, phase: 'admitted', ready: state.jobFacts !== undefined, statusFacts: state.jobFacts ?? null }],
      original: () => [{ actionInvocationId: id(3000), status: 'succeeded' }],
      pin: () => pinnedRows(params),
      retention: () => [retentionRow],
      route: () => [routeRow],
      'route-lock': () => [{ allowed: true }],
      scope: () => [{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: tenantId }],
    } satisfies Record<StatementKind, () => readonly object[]>;
    return answers[kind]();
  };
  const execute = (sql: string, params: readonly unknown[]) => {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/u.test(sql)) {
      return Effect.succeed([]);
    }
    const kind = statementKinds.find(([, fragment]) => sql.includes(fragment))?.[0];
    if (kind === undefined) {
      return Effect.die(`Unscripted statement: ${sql}`);
    }
    statements.push({ kind, sql });
    return Effect.sync(() => respond(kind, params));
  };
  const run = Effect.fnUntraced(function* runStore<A, E>(
    use: (store: JobStore) => Effect.Effect<A, E>,
    invocationId = admissionId,
  ) {
    const database = yield* makeTestDatabase(execute);
    return yield* database.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => useStore(executor, invocationId, use)),
      ),
    );
  });
  return {
    count: (kind: StatementKind) => statements.filter((statement) => statement.kind === kind).length,
    /** Every statement after the scope is installed. */
    kinds: () => statements.flatMap(({ kind }) => (kind === 'scope' ? [] : [kind])),
    run,
    saved: () => saved,
    statements,
  };
};

describe('database work of the Symmy job store', () => {
  it.effect('admits a stock batch of any size in thirteen statements, none of them repeated per row', () =>
    Effect.gen(function* freshAdmission() {
      const database = makeStore();
      const receipt = yield* database.run((store) => store.admitSync(input, admissionId));
      expect(database.kinds()).toEqual([
        'route',
        'route-lock',
        'admission-read',
        // The caller's key: looked up, and before the insert locked and looked up again.
        'admission-read',
        'retention',
        'pin',
        'enrollment',
        'route',
        'admission-read',
        'admission-insert',
        'fence-open',
        'fence-lock',
        'attempt-insert',
      ]);
      const effects = receipt.plan.items.flatMap((item) => item.effects);
      expect(receipt.replayed).toBe(false);
      expect(receipt.plan.items.map(({ itemKey }) => itemKey)).toEqual(rows.map((index) => `stock-${index}`));
      expect(effects).toHaveLength(batchSize);
      expect(new Set(effects.map(({ requestHash }) => requestHash)).size).toBe(batchSize);
      for (const effect of effects) {
        expect(effect).toMatchObject({
          authContextRef: `job:integration.symmy.execute-symmy-job:run:${admissionId}`,
          executorBindingIncarnation: bindingIncarnation,
          executorPrincipalId,
        });
        expect(effect).not.toHaveProperty('originalInvocationId');
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('still recovers the original invocation of every effect on a replay', () =>
    Effect.gen(function* replayedAdmission() {
      const first = makeStore();
      yield* first.run((store) => store.admitSync(input, admissionId));
      const saved = first.saved();
      if (saved === undefined) {
        return yield* Effect.die('The first admission was not saved');
      }
      const replay = makeStore({ saved });
      const receipt = yield* replay.run((store) => store.admitSync(input, id(20)), id(20));
      expect(receipt).toMatchObject({ admissionId, replayed: true });
      expect(replay.count('original')).toBe(batchSize);
      expect(replay.count('fence-read')).toBe(1);
      expect(replay.count('enrollment')).toBe(0);
      expect(replay.count('admission-insert')).toBe(0);
      for (const effect of receipt.plan.items.flatMap((item) => item.effects)) {
        expect(effect).toMatchObject({ originalInvocationId: id(3000), originalInvocationStatus: 'succeeded' });
      }
      return yield* Effect.void;
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'holds the rows its owner could not resolve in place without an effect, and replays for the whole request',
    () =>
      Effect.gen(function* unresolvedRows() {
        const { stock, stockFacts = [] } = input;
        const partly = yield* Schema.decodeUnknownEffect(Schema.toType(AdmitSymmySyncPayloadSchema))({
          ...input,
          stockFacts: stockFacts.filter((_fact, index) => index !== 0 && index !== 7),
          unresolvedRows: [7, 0],
        });
        const database = makeStore();
        const { plan } = yield* database.run((store) => store.admitSync(partly, admissionId));
        expect(plan.items).toHaveLength(batchSize);
        expect(plan.items.flatMap(({ effects }, index) => (effects.length === 0 ? [index] : []))).toEqual([0, 7]);
        expect(plan.items[7]?.unsupportedBranches).toMatchObject([{ kind: 'StockProvisioningHint' }]);
        // Every other item is the row at its place.
        for (const [index, { effects }] of plan.items.entries()) {
          for (const { intent } of effects) {
            expect(intent).toMatchObject({
              payload: { items: [{ itemExternalKey: { externalValue: `SKU-${index}` } }] },
            });
          }
        }
        // A repeat sends the same rows and no facts: the rows are the intent, and which of them were resolved is not.
        const saved = database.saved();
        if (saved === undefined || stock === undefined) {
          return yield* Effect.die('The first admission was not saved');
        }
        const repeat = { idempotencyKey: input.idempotencyKey, routeKey: input.routeKey, stock };
        const replay = yield* makeStore({ saved }).run((store) => store.admitSync(repeat, id(20)), id(20));
        expect(replay).toMatchObject({ admissionId, replayed: true });
        expect(replay.plan.items.map(({ effects }) => effects.length)).toEqual(
          plan.items.map(({ effects }) => effects.length),
        );
        return yield* Effect.void;
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses an unresolved row it was not told of, and an admission without a resolved row', () =>
    Effect.gen(function* undeclaredRow() {
      const undeclared = { ...input, stockFacts: (input.stockFacts ?? []).slice(1) };
      const database = makeStore();
      expect(yield* database.run((store) => store.admitSync(undeclared, admissionId)).pipe(Effect.flip)).toMatchObject({
        code: 'stock_assertion_denied',
      });
      expect(database.count('admission-insert')).toBe(0);
      const isPayload = Schema.is(Schema.toType(AdmitSymmySyncPayloadSchema));
      expect(isPayload({ ...input, unresolvedRows: [0] })).toBe(true);
      for (const unresolvedRows of [[], [0, 0], [batchSize], [-1], rows]) {
        expect(isPayload({ ...input, unresolvedRows })).toBe(false);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('saves nothing when the receiver is not enrolled', () =>
    Effect.gen(function* unenrolledReceiver() {
      const database = makeStore({ enrolled: false });
      const failure = yield* database.run((store) => store.admitSync(input, admissionId)).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: 'route_denied', refusal: 'request_outside_route' });
      expect(database.count('admission-insert')).toBe(0);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('accepts an already linked attempt only for the same admission', () =>
    Effect.gen(function* linkedAttempt() {
      const same = makeStore({ attemptLinkedTo: admissionId });
      expect((yield* same.run((store) => store.admitSync(input, admissionId))).admissionId).toBe(admissionId);
      expect(same.count('attempt-read')).toBe(1);
      const other = makeStore({ attemptLinkedTo: id(21) });
      const failure = yield* other.run((store) => store.admitSync(input, admissionId)).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: 'unavailable' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('prepares no intake for a request key that already names a job', () =>
    Effect.gen(function* repeatedRequest() {
      const request = { idempotencyKey: 'customers-1', routeKey: 'customersBatch' as const };
      const repeated = makeStore();
      expect(yield* repeated.run((store) => store.prepareIntake(request))).toEqual(Option.none());
      expect(repeated.kinds()).toEqual(['job-read']);
      // A key that names no job goes on to its route, whose stock enrollment here plans no customer.
      const first = makeStore({ job: false });
      yield* first.run((store) => store.prepareIntake(request)).pipe(Effect.flip);
      expect(first.kinds().slice(0, 2)).toEqual(['job-read', 'route']);
    }),
  );

  it.effect('polls whether a job holds a plan without transferring the plan itself', () =>
    Effect.gen(function* pollWithoutPlan() {
      const database = makeStore();
      const projection = Option.getOrThrow(yield* database.run((store) => store.poll(jobId)));
      expect(projection).toEqual({ items: [], jobId, phase: 'blocked' });
      expect(database.kinds()).toEqual(['job-read']);
      const selected = database.statements.at(-1)?.sql.split(' from ')[0];
      expect(selected).toContain('"execution_plan" is not null');
    }),
  );

  it.effect('projects a job that holds a plan from the one statement that finds it', () =>
    Effect.gen(function* pollPlannedJob() {
      const database = makeStore({ jobFacts: storedFacts() });
      const projection = Option.getOrThrow(yield* database.run((store) => store.poll(jobId)));
      expect(projection).toMatchObject({ jobId, phase: 'admitted' });
      expect(projection.items.flatMap(({ effects }) => effects.map(({ status }) => status))).toEqual(['waiting']);
      expect(database.kinds()).toEqual(['job-read']);
    }),
  );

  const settled = { effectId: pinnedStock.ref.effectId, owner: 'commerce.inventory', status: 'accepted_change' };
  const { occurrence } = pinnedStock.ref;
  const withRecord = (record: Readonly<Record<string, Schema.Json>>) => ({
    occurrence: { ...occurrence, record: { ...occurrence.record, ...record } },
  });
  for (const [fault, ref] of [
    ['a target of another tenant', { originalTarget: { ...stockTarget, tenantId: id(99) } }],
    ['a target of another owner', { originalTarget: { ...stockTarget, moduleId: 'commerce.catalog' } }],
    ['a route of another tenant', withRecord({ route: { integrationRouteId: routeId, tenantId: id(99) } })],
    ['a route without a tenant', withRecord({ route: { integrationRouteId: routeId } })],
    ['no mapping version', { mappingVersion: '' }],
    ['no route revision', { routeRevision: '' }],
    ['no source issuer', withRecord({ issuerId: '' })],
  ] as const) {
    it.effect(`answers no status for an accepted effect that names ${fault}, in its plan or as stored`, () =>
      Effect.gen(function* faultyPin() {
        const faulty = { ...pinnedStock, ref: { ...pinnedStock.ref, ...ref } };
        for (const [planned, stored] of [
          [faulty, pinnedStock],
          [pinnedStock, faulty],
          [faulty, faulty],
        ] as const) {
          const database = makeStore({
            jobFacts: storedFacts({ outcome: settled, planned, state: 'settled', stored }),
          });
          const failure = yield* database.run((store) => store.poll(jobId)).pipe(Effect.flip);
          expect(failure).toMatchObject({ code: 'unavailable' });
        }
        const sound = makeStore({ jobFacts: storedFacts({ outcome: settled, state: 'settled' }) });
        expect(Option.getOrThrow(yield* sound.run((store) => store.poll(jobId))).phase).toBe('completed_all');
      }),
    );
  }

  it.effect('tells the callback of a job what its poll answers, whichever target its stored effect names', () =>
    Effect.gen(function* pollsAsReported() {
      // The plan's own target, two at fault, and another of the same owner: admission and execution refuse it, not a status.
      for (const [stored, phase] of [
        [pinnedStock, 'completed_all'],
        [pinnedOnto({ resourceId: id(101) }), 'completed_all'],
        [pinnedOnto({ tenantId: id(99) }), 'unavailable'],
        [pinnedOnto({ moduleId: 'commerce.catalog' }), 'unavailable'],
      ] as const) {
        const facts = storedFacts({ outcome: settled, state: 'settled', stored });
        const job = { ...facts, effects: [{ effect: stored, outcome: settled, state: 'settled', version: 1 }] };
        const polled = yield* makeStore({ jobFacts: facts })
          .run((store) => store.poll(jobId))
          .pipe(Effect.map(Option.getOrThrow), Effect.result);
        const reported = yield* symmyJobExecutionStore({
          invoke: (routine) =>
            Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([
              { job, refusal: null, refused_items: null },
            ]).pipe(
              Effect.mapError(
                () =>
                  new ScopedRoutineInvocationError({
                    code: 'scoped_routine_result_invalid',
                    constraint: Option.none(),
                    ownerModuleKey: routine.ownerModuleKey,
                    postgresCode: Option.none(),
                    reason: 'fixture',
                    routineKey: routine.routineKey,
                  }),
              ),
            ),
        })
          .readOutcomes(SymmyJobIdSchema.make(jobId))
          .pipe(
            Effect.map(({ items, jobId: reportedJob, phase: reportedPhase }) => ({
              items,
              jobId: reportedJob,
              phase: reportedPhase,
            })),
            Effect.result,
          );
        expect(Result.isSuccess(polled) ? polled.success.phase : polled.failure).toEqual(
          phase === 'unavailable' ? expect.objectContaining({ code: phase }) : phase,
        );
        expect(Result.getOrNull(polled)).toEqual(Result.getOrNull(reported));
        expect(JSON.stringify(polled)).not.toContain(id(101));
      }
    }),
  );

  it.effect('answers no status for a job whose own scope or mapping cannot be read', () =>
    Effect.gen(function* faultyJob() {
      for (const fault of [
        { legalEntityId: 'another company' },
        { mappingVersion: null },
        { originalPrincipalId: 'nobody' },
        { routeId: 'no-route' },
        { routeRevision: null },
      ]) {
        const jobFacts = { ...storedFacts({ outcome: settled, state: 'settled' }), ...fault };
        const failure = yield* makeStore({ jobFacts })
          .run((store) => store.poll(jobId))
          .pipe(Effect.flip);
        expect(failure).toMatchObject({ code: 'unavailable' });
      }
    }),
  );
});

it.live('groups only visible jobs, excluding the offset and lookahead from staff status work', () =>
  Effect.gen(function* importPage() {
    const caller = { ...scope, legalEntityId: governanceLegalEntityId };
    const statements: string[] = [];
    const db = yield* makeTestDatabase((text) =>
      Effect.sync(() => {
        if (text.includes("set_config('ontos.tenant_id'")) {
          return [{ legal_entity_id: governanceLegalEntityId, role: 'ontos_runtime', tenant_id: tenantId }];
        }
        if (text.includes('import_jobs')) {
          statements.push(text);
        }
        return [];
      }),
    );
    yield* db.transaction((transaction) =>
      Effect.gen(function* readPage() {
        const executor = yield* installOperationalScope(transaction, caller, defineDatabaseIdentityEnrollment([]));
        const services = yield* symmyImportsServices(executor, caller);
        yield* services.list({ page: 50, route: 'all', state: 'unfinished' });
      }),
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(
      /count\(\*\) over \(\) > .*?from \(select .*?limit .*?offset .*?\) "import_window" order by .*?limit .*?\) "import_page" left join "symmy_integration"\."job_effects" .*?group by .*?\) "import_stats"/su,
    );
    expect(statements[0]).not.toContain('read_symmy_job_staff_facts');
    expect(statements[0]).toContain('"job_effects"."job_id" = "symmy_integration"."import_jobs"."job_id"');
  }),
);
