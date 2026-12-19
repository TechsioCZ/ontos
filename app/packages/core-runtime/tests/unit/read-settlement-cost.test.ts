import { Cause, DateTime, Effect, Exit, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { SqlError, UnknownError } from 'effect/sql/SqlError';

import { OwnerAuthorizationOverlay } from '../../src/access/enforcement/owner-overlay.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import type { ScopedTransactionExecutor } from '../../src/db/scoped-transaction.ts';
import type { CallExecution, CallExecutionRequest, CallRecord } from '../../src/execution/contract.ts';
import { KernelCalls } from '../../src/execution/kernel-calls.ts';
import { KernelSessionsLive } from '../../src/execution/runner.ts';
import { KernelTransactionsLive } from '../../src/execution/transaction.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { defineRead } from '../../src/reads/definition.ts';
import { ReadEvidencePersistenceError, ReadHandlerUnavailable } from '../../src/reads/errors.ts';
import { READ_EVIDENCE_ROWS_PER_STATEMENT } from '../../src/reads/repository.ts';
import { ReadRunEvidenceLive } from '../../src/reads/run-evidence-live.ts';
import { executeRunFormRead } from '../../src/reads/run-form.ts';
import {
  PlanningBudgetSchema,
  PlanningEvidenceSchema,
  PlanningPredicateIdSchema,
  PlanningPredicateSchema,
  UntrustedSearchPlanSchema,
} from '../../src/search/planning/contract.ts';
import type { PlanningEvidence, PlanningRequest, UntrustedSearchPlan } from '../../src/search/planning/contract.ts';
import { SearchPlanningDenied } from '../../src/search/planning/errors.ts';
import { bindPlanningReadCall } from '../../src/search/planning/governed-call.ts';
import { makePlanningRead, makeSearchPlanningRuntime } from '../../src/search/planning/runtime.ts';
import type { PlanningEvidenceUse } from '../../src/search/planning/runtime.ts';
import { RequestExecutionSchema, declaredCall, moduleOperation } from '../../src/sdk/index.ts';
import type { CallOutcome } from '../../src/sdk/index.ts';
import { readAnswer } from '../../src/sdk/read.ts';
import { makeTestDatabase } from '../support/database.ts';

/**
 * Read settlement (rulings-foundation F-5, rulings-perf P-2 PF-SETTLE with Astra's repair) on the real
 * kernel sessions, transactions and run evidence over a recording scripted PostgreSQL:
 *
 * - all evidence of a `{ run }` read (its own row and one row per nested call, in call order, failures
 *   included) is written in ONE fenced, scoped transaction, after the module's code: ONE insert statement
 *   for a run of up to `READ_EVIDENCE_ROWS_PER_STATEMENT` rows (every run inside the call budget), and
 *   further statements of the same transaction beyond that, so no row is dropped to fit PostgreSQL's
 *   bind-parameter limit;
 * - an evidence write that fails, or a composition replaced before it, releases nothing;
 * - planning evidence authorization is one owner call per read output and use, never one per item.
 *
 * The opening owner check of a `{ run }` read stays the kernel's own rollback-only transaction. Rulings-perf
 * P-2 (PF-SETTLE only with Astra's repair) keeps it as it is: owner rules may take row locks, and a
 * committing admission transaction cannot be assumed side-effect-free. No equivalence proof exists for
 * deciding it inside a committing transaction (owner denial, a policy change between admission and the
 * module's code, the gateway-grant role). The check is opened by the kernel (`execution/runner.ts` ->
 * `KernelTransactions.checkOwner` in `execution/transaction.ts`), which this package does not own. So a
 * `{ run }` read pays one rolled-back owner-check transaction before `run` and one committed evidence
 * transaction after it; the tests below measure exactly that.
 */

const MODULE = 'test.read-settlement';
const READ_KEY = `${MODULE}.api.verify`;
const PROVIDER = 'test.provider';
const tenantId = '50000000-0000-4000-8000-000000000001';
const activeRevision = 'c'.repeat(64);
const replacedRevision = 'd'.repeat(64);
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '50000000-0000-4000-8000-000000000002',
  authContextRef: 'better-auth-session:read-settlement-cost',
  authMethod: 'session',
  principalId: '50000000-0000-4000-8000-000000000003',
  tenantId,
});
const scope: OperationalScope = { ...principal, correlationId: 'read-settlement-cost' };
const operationAt = DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-08T10:00:00.000Z'));

/** The fixture's session role lookup; recorded and answered here, never by the fixture. */
const ROLE_LOOKUP = 'select current_user::text as role';
const EVIDENCE_INSERT = /^insert into "core"\."data_access_events"/iu;
const CONTROL = /^(?:begin|commit|rollback|start transaction|set transaction)/iu;
const TRANSACTION_START = /^(?:begin|start transaction)/iu;
const TRANSACTION_END = /^(?:commit|rollback)/iu;
const COMMIT = /^commit/iu;
const ROLLBACK = /^rollback/iu;
/** The most bind parameters one PostgreSQL statement accepts. */
const MAX_BIND_PARAMETERS = 65_535;
const ALLOWED_ROW = 'read_allowed';
const FAILED_ROW = 'read_handler_execution_failed';

const ResultSchema = Schema.Struct({ state: Schema.Literals(['CURRENT', 'STALE']) });

const restrictionsOperation = moduleOperation({
  kind: 'read',
  path: '/restrictions',
  provider: { entrypointKey: `${PROVIDER}.api.restrictions`, moduleId: PROVIDER, schemaVersion: '1' },
  request: Schema.Struct({ subject: Schema.String }),
  response: Schema.Struct({ outcome: Schema.String }),
});
const calls = { restrictions: declaredCall(restrictionsOperation, `${MODULE}.requirement.restrictions`) } as const;

const descriptor = {
  accessDeclaration: {
    key: `${READ_KEY}.read`,
    kind: 'read' as const,
    modes: ['run' as const],
    placement: { group: 'inventory', level: 'basic' as const },
    risk: 'routine' as const,
    selectors: [],
  },
  accessKind: 'detail' as const,
  calls,
  entrypoint: defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: READ_KEY,
    moduleKey: MODULE,
    role: 'api',
  }),
  evidencePolicy: { captureMode: 'metadata_only' as const, policyKey: `${READ_KEY}.evidence` },
  inputSchema: Schema.Struct({ subject: Schema.String }),
  legalEntityScope: 'forbidden' as const,
  owningModuleKey: MODULE,
  policies: [],
  readKey: READ_KEY,
  resultSchema: ResultSchema,
  schemaVersion: '1',
};

const noServices = (_transaction: ScopedTransactionExecutor) => Effect.void;

/** A `{ run }` read that makes `count` calls one after another, then answers, or fails when `fails` is set. */
const callingRead = (count: number, options: { readonly afterCalls?: () => void; readonly fails?: boolean } = {}) =>
  defineRead(
    descriptor,
    {
      run: (input, context) =>
        Effect.forEach(
          Array.from({ length: count }, (_unused, index) => index),
          () => context.call('restrictions', { subject: input.subject }),
          { concurrency: 1, discard: true },
        ).pipe(
          Effect.andThen(Effect.sync(() => options.afterCalls?.())),
          Effect.andThen(
            options.fails === true
              ? Effect.fail(new UnknownError({ cause: 'module failure' }))
              : Effect.succeed(readAnswer({ state: 'CURRENT' as const }, { resultCount: 1 })),
          ),
        ),
    },
    noServices,
  );

/** The provider's answers, in call order: every typed outcome a read call can have. */
const OUTCOMES: readonly [CallOutcome<unknown>, ...CallOutcome<unknown>[]] = [
  { _tag: 'Ok', value: { outcome: 'CURRENT' } },
  { _tag: 'Forbidden', reason: 'refused' },
  { _tag: 'NotFound', reason: 'missing' },
  { _tag: 'Rejected', code: 'retired', reason: 'retired' },
  { _tag: 'Unavailable', reason: 'down', retryable: true },
];
const CALL_CODES = {
  Forbidden: 'call_forbidden',
  NotFound: 'call_not_found',
  Ok: 'call_ok',
  Rejected: 'call_rejected',
  Unavailable: 'call_unavailable',
} as const satisfies Readonly<Record<CallOutcome<unknown>['_tag'], string>>;
/** The evidence outcome of each call outcome: Ok is allowed, Forbidden denied, everything else failed. */
const CALL_ROW_OUTCOMES = {
  Forbidden: 'denied',
  NotFound: 'failed',
  Ok: 'allowed',
  Rejected: 'failed',
  Unavailable: 'failed',
} as const satisfies Readonly<Record<CallOutcome<unknown>['_tag'], string>>;
const outcomeAt = (index: number): CallOutcome<unknown> => OUTCOMES[index % OUTCOMES.length] ?? OUTCOMES[0];

const ROW_OUTCOMES: ReadonlySet<unknown> = new Set(['allowed', 'denied', 'failed']);
const ROW_CODES: ReadonlySet<unknown> = new Set([ALLOWED_ROW, FAILED_ROW, ...Object.values(CALL_CODES)]);

/** The bound values of one evidence insert that belong to `column`, in row order. */
const boundIn = (params: readonly unknown[] | undefined, column: ReadonlySet<unknown>) =>
  (params ?? []).filter((value) => column.has(value));

interface Recorded {
  readonly params: readonly unknown[];
  readonly statement: string;
}

interface HarnessOptions {
  /** The insert of the evidence fails in the database. */
  readonly insertFails?: boolean;
}

/**
 * The real kernel and the real run evidence over a scripted PostgreSQL that answers the session role
 * lookup and the governed opener (fence, post-lock authority, session scope install, read-back with the
 * statement time) and records every statement with its parameters, the role lookup included.
 */
const makeHarness = (options: HarnessOptions = {}) =>
  Effect.gen(function* makeSettlementHarness() {
    const recorded: Recorded[] = [];
    const authority = { revision: activeRevision };
    const settings = { legalEntityId: '', tenantId: '' };
    const answer = (statement: string, params: readonly unknown[]): readonly object[] => {
      if (statement === ROLE_LOOKUP) {
        return [{ role: 'ontos_runtime' }];
      }
      if (statement.includes('pg_advisory_xact_lock_shared')) {
        return [{ isolation: 'read committed', role: 'ontos_runtime' }];
      }
      if (statement.includes('application_composition_authority')) {
        return [{ phase: 'active', revision: authority.revision, unexpired: true }];
      }
      if (statement.includes('set_config')) {
        settings.tenantId = String(params[0]);
        settings.legalEntityId = String(params[1]);
        return [];
      }
      if (statement.includes("current_setting('ontos.tenant_id', true) as tenant_id")) {
        return [
          {
            legal_entity_id: settings.legalEntityId,
            operation_at: operationAt,
            role: 'ontos_runtime',
            tenant_id: settings.tenantId,
          },
        ];
      }
      return [];
    };
    const executor = yield* makeTestDatabase(
      (statement, params) =>
        Effect.suspend(() => {
          recorded.push({ params, statement });
          return options.insertFails === true && EVIDENCE_INSERT.test(statement)
            ? Effect.fail(new SqlError({ reason: new UnknownError({ cause: { code: '23514' } }) }))
            : Effect.succeed(answer(statement, params));
        }),
      // The role lookup reaches the recorder, so every statement either transaction sends is counted.
      { currentRole: null },
    );
    let sent = 0;
    const execute = (request: CallExecutionRequest): Effect.Effect<CallExecution> =>
      Effect.sync(() => {
        const outcome = outcomeAt(sent);
        sent += 1;
        const record: CallRecord = {
          callerKind: 'person',
          durationMillis: 1,
          name: request.name,
          outcome: outcome._tag,
          placement: request.placement,
          provider: request.declared.operation.provider,
          requirementKey: request.declared.requirementKey,
          route: 'Module',
          sequence: request.sequence,
        };
        return { outcome, record };
      });
    const database = Layer.succeed(CoreDatabase, { executor });
    const kernel = yield* Layer.build(
      KernelSessionsLive.pipe(
        Layer.provide(KernelTransactionsLive),
        Layer.provide(database),
        Layer.provide(Layer.succeed(KernelCalls, { execute })),
        Layer.merge(ReadRunEvidenceLive.pipe(Layer.provide(database))),
        Layer.merge(Layer.succeed(OwnerAuthorizationOverlay, { authorize: () => Effect.succeed('allowed' as const) })),
      ),
    );
    const run = (registration: ReturnType<typeof callingRead>) =>
      executeRunFormRead(registration, {
        access: {},
        decodedInput: { subject: 'customer' },
        deniedFieldPaths: [],
        facts: {
          compositionRevision: activeRevision,
          identity: RequestExecutionSchema.make({ via: 'person' }),
          operationKey: READ_KEY,
          owningModuleKey: MODULE,
        },
        lease: (effect) => effect,
        ownerQuestion: {
          capabilityKey: `${READ_KEY}.read`,
          operation: 'read',
          operationKey: READ_KEY,
          owningModuleKey: MODULE,
          scope,
          targets: [],
        },
        permissionTargetMetadata: {},
        queryHash: Option.getOrUndefined(Option.none<string>()),
        scope,
        usesAccessGate: true,
        workloadAdmission: { carrier: {} },
      }).pipe(Effect.provideContext(kernel));
    const inserts = () => recorded.filter(({ statement }) => EVIDENCE_INSERT.test(statement));
    /** Every recorded statement, transaction control (BEGIN, COMMIT, ROLLBACK) included, in order. */
    const statements = () => recorded.map(({ statement }) => statement);
    const replaceComposition = () => {
      authority.revision = replacedRevision;
    };
    return { inserts, replaceComposition, run, statements };
  });

interface RecordedTransaction {
  /** The statement that ended it (COMMIT or ROLLBACK); null when it never ended. */
  readonly end: string | null;
  /** Its statements between the start and the end, transaction control excluded. */
  readonly statements: readonly string[];
}

const isBoundary = (statement: string) => TRANSACTION_START.test(statement) || TRANSACTION_END.test(statement);

/** Splits the recorded statements into the transactions they belong to, in the order they were opened. */
const transactionsOf = (statements: readonly string[]): readonly RecordedTransaction[] =>
  statements.flatMap((statement, start) => {
    if (!TRANSACTION_START.test(statement)) {
      return [];
    }
    const rest = statements.slice(start + 1);
    const closing = rest.findIndex(isBoundary);
    const body = closing === -1 ? rest : rest.slice(0, closing);
    const boundary = closing === -1 ? undefined : rest[closing];
    return [
      {
        end: boundary !== undefined && TRANSACTION_END.test(boundary) ? boundary : null,
        statements: body.filter((inner) => !CONTROL.test(inner)),
      },
    ];
  });

/** The single evidence transaction: the second one, opened after the rolled-back owner check. */
const evidenceTransaction = (statements: readonly string[]) => {
  const transactions = transactionsOf(statements);
  expect(transactions).toHaveLength(2);
  expect(transactions[0]?.end).toMatch(ROLLBACK);
  expect(transactions[1]?.end).toMatch(COMMIT);
  return transactions[1]?.statements ?? [];
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
  Exit.isSuccess(exit) ? undefined : exit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined);

it.effect('writes the read row and every nested call outcome, failures included, as one statement', () =>
  Effect.scoped(
    Effect.gen(function* oneEvidenceStatement() {
      const callCount = 64;
      const harness = yield* makeHarness();
      const result = yield* harness.run(callingRead(callCount));
      expect(result).toEqual({ state: 'CURRENT' });
      const [insert, ...otherInserts] = harness.inserts();
      expect(otherInserts).toEqual([]);
      const callCodes = Array.from({ length: callCount }, (_unused, index) => CALL_CODES[outcomeAt(index)._tag]);
      // The read's own row first, then one row per call in call order: Ok, Forbidden, NotFound, ...
      expect(boundIn(insert?.params, ROW_CODES)).toEqual([ALLOWED_ROW, ...callCodes]);
      const outcomes = Array.from({ length: callCount }, (_unused, index) => CALL_ROW_OUTCOMES[outcomeAt(index)._tag]);
      expect(boundIn(insert?.params, ROW_OUTCOMES)).toEqual(['allowed', ...outcomes]);
      // The evidence transaction: the governed opener (fence, post-lock authority, scope install, scope
      // read-back with the trusted time), then the one insert.
      const evidence = evidenceTransaction(harness.statements());
      expect(evidence).toHaveLength(5);
      expect(evidence[0]).toContain('pg_advisory_xact_lock_shared');
      expect(evidence[1]).toContain('application_composition_authority');
      expect(evidence[4]).toMatch(EVIDENCE_INSERT);
    }),
  ),
);

it.effect('pays exactly the opening owner check and one evidence transaction', () =>
  Effect.scoped(
    Effect.gen(function* settlementTransactions() {
      const harness = yield* makeHarness();
      const result = yield* harness.run(callingRead(0));
      expect(result).toEqual({ state: 'CURRENT' });
      const statements = harness.statements();
      const [ownerCheck, evidence, ...others] = transactionsOf(statements);
      expect(others).toEqual([]);
      // The kernel's owner check: the governed opener only, rolled back, never committed.
      expect(ownerCheck?.end).toMatch(ROLLBACK);
      expect(ownerCheck?.statements.some((statement) => EVIDENCE_INSERT.test(statement))).toBe(false);
      // The evidence transaction: the same opener statements, then exactly one insert, committed.
      expect(evidence?.end).toMatch(COMMIT);
      const opener = ownerCheck?.statements ?? [];
      expect(opener[0]).toContain('pg_advisory_xact_lock_shared');
      expect(opener[1]).toContain('application_composition_authority');
      expect(evidence?.statements.slice(0, 4)).toEqual(opener);
      expect(evidence?.statements.slice(4).map((statement) => EVIDENCE_INSERT.test(statement))).toEqual([true]);
      expect(statements.filter((statement) => ROLLBACK.test(statement))).toHaveLength(1);
      expect(statements.filter((statement) => COMMIT.test(statement))).toHaveLength(1);
    }),
  ),
);

it.effect("keeps every row of a run whose calls exceed one statement's bind limit", () =>
  Effect.scoped(
    Effect.gen(function* chunkedEvidence() {
      const sentCalls = 64;
      const refusedCalls = 6000;
      const harness = yield* makeHarness();
      const result = yield* harness.run(callingRead(sentCalls + refusedCalls));
      expect(result).toEqual({ state: 'CURRENT' });
      const inserts = harness.inserts();
      const rowCount = 1 + sentCalls + refusedCalls;
      expect(inserts).toHaveLength(Math.ceil(rowCount / READ_EVIDENCE_ROWS_PER_STATEMENT));
      expect(inserts).toHaveLength(3);
      expect(inserts.every(({ params }) => params.length <= MAX_BIND_PARAMETERS)).toBe(true);
      const sentCodes = Array.from({ length: sentCalls }, (_unused, index) => CALL_CODES[outcomeAt(index)._tag]);
      const refusedCodes = Array.from({ length: refusedCalls }, () => CALL_CODES.Unavailable);
      expect(inserts.flatMap(({ params }) => boundIn(params, ROW_CODES))).toEqual([
        ALLOWED_ROW,
        ...sentCodes,
        ...refusedCodes,
      ]);
      // One transaction: no BEGIN, COMMIT or ROLLBACK between the first and the last insert.
      const statements = harness.statements();
      const first = statements.findIndex((statement) => EVIDENCE_INSERT.test(statement));
      const last = statements.findLastIndex((statement) => EVIDENCE_INSERT.test(statement));
      expect(statements.slice(first, last + 1).filter(isBoundary)).toEqual([]);
    }),
  ),
);

it.effect('records the failed row and the calls that preceded a failing run in the same one statement', () =>
  Effect.scoped(
    Effect.gen(function* failedRunEvidence() {
      const harness = yield* makeHarness();
      const exit = yield* Effect.exit(harness.run(callingRead(3, { fails: true })));
      expect(Exit.isFailure(exit)).toBe(true);
      const inserts = harness.inserts();
      expect(inserts).toHaveLength(1);
      expect(boundIn(inserts[0]?.params, ROW_CODES)).toEqual([
        FAILED_ROW,
        CALL_CODES.Ok,
        CALL_CODES.Forbidden,
        CALL_CODES.NotFound,
      ]);
      expect(boundIn(inserts[0]?.params, ROW_OUTCOMES)).toEqual(['failed', 'allowed', 'denied', 'failed']);
    }),
  ),
);

it.effect('releases nothing when the evidence statement fails', () =>
  Effect.scoped(
    Effect.gen(function* evidenceFailureWithholds() {
      const harness = yield* makeHarness({ insertFails: true });
      const exit = yield* Effect.exit(harness.run(callingRead(2)));
      expect(Exit.isSuccess(exit)).toBe(false);
      expect(Schema.is(ReadEvidencePersistenceError)(failureOf(exit))).toBe(true);
      expect(harness.inserts()).toHaveLength(1);
    }),
  ),
);

it.effect('releases nothing and writes nothing when the composition was replaced before the evidence', () =>
  Effect.scoped(
    Effect.gen(function* replacedCompositionWithholds() {
      const harness = yield* makeHarness();
      const registration = callingRead(2, { afterCalls: () => harness.replaceComposition() });
      const exit = yield* Effect.exit(harness.run(registration));
      expect(Exit.isSuccess(exit)).toBe(false);
      expect(Schema.is(ReadHandlerUnavailable)(failureOf(exit))).toBe(true);
      expect(harness.inserts()).toEqual([]);
    }),
  ),
);

/* Planning evidence authorization --------------------------------------------------------------------- */

const PLANNING_MODULE = 'test.catalog';
const PLANNING_RESOURCE = 'test.catalog.product';
const LOOKUP = 'test.catalog.lookup';
const EXPAND = 'test.catalog.expand';
const planningScope: OperationalScope = { ...scope, correlationId: 'read-settlement-planning' };
const planningContext = {
  consumer: 'ontos-search' as const,
  consumerScope: 'staff-workspace:internal-search',
  purpose: 'internal-product-discovery',
  scope: planningScope,
};
const planningBudget = Schema.decodeSync(PlanningBudgetSchema)({
  candidates: 20,
  costUnits: 10,
  durationMs: 1000,
  steps: 4,
  subqueries: 16,
  traversals: 1,
});
const sort = { direction: 'desc', key: 'relevance' } satisfies UntrustedSearchPlan['sort'];

const evidenceOf = (resourceId: string): PlanningEvidence =>
  Schema.decodeSync(PlanningEvidenceSchema)({
    fields: [{ key: 'title', value: `Drill ${resourceId}` }],
    locator: 'title',
    ref: { moduleId: PLANNING_MODULE, resourceId, resourceType: PLANNING_RESOURCE, tenantId },
    sourceRevision: 'r1',
  });

const ReadRequestSchema = Schema.Struct({
  dependencies: Schema.Array(PlanningEvidenceSchema),
  query: Schema.String,
});
const ReadResponseSchema = Schema.Struct({
  appliedPredicateIds: Schema.Array(PlanningPredicateIdSchema),
  evidence: Schema.Array(PlanningEvidenceSchema),
  mode: Schema.Literal('candidates'),
});
const EvidenceRequestSchema = Schema.Struct({
  evidence: Schema.Array(PlanningEvidenceSchema),
  use: Schema.String,
});
const EvidenceResponseSchema = Schema.Struct({ allowed: Schema.Boolean });

const labelOf = (use: PlanningEvidenceUse) => (use.kind === 'owner-read' ? `${use.kind}:${use.operation}` : use.kind);

interface AuthorizationCall {
  readonly items: number;
  readonly operation: string;
  readonly use: string;
}

/** One owner read whose evidence check records every call it receives and denies the uses in `denied`. */
const planningRead = (
  operation: string,
  resourceIds: readonly string[],
  log: AuthorizationCall[],
  denied: ReadonlySet<string>,
) =>
  makePlanningRead({
    argumentsSchema: Schema.Struct({ query: Schema.String }),
    consumers: ['ontos-search'],
    cost: { costUnits: 1, subqueries: 1, traversals: 0 },
    evidenceAllowed: ({ allowed }) => allowed,
    evidenceCall: bindPlanningReadCall({
      declaration: declaredCall(
        moduleOperation({
          kind: 'read',
          path: '/evidence-use',
          provider: { entrypointKey: `${operation}.evidence-use`, moduleId: PLANNING_MODULE, schemaVersion: '1' },
          request: EvidenceRequestSchema,
          response: EvidenceResponseSchema,
        }),
        `${operation}.requirement.evidence-use`,
      ),
      invoke: (request) =>
        Effect.sync(() => {
          log.push({ items: request.evidence.length, operation, use: request.use });
          return { _tag: 'Ok' as const, value: { allowed: !denied.has(request.use) } };
        }),
      scope: planningScope,
    }),
    fields: ['title'],
    modes: ['candidates'],
    operation,
    predicateSchema: PlanningPredicateSchema,
    purposes: ['internal-product-discovery'],
    readCall: bindPlanningReadCall({
      declaration: declaredCall(
        moduleOperation({
          kind: 'read',
          path: '/read',
          provider: { entrypointKey: operation, moduleId: PLANNING_MODULE, schemaVersion: '1' },
          request: ReadRequestSchema,
          response: ReadResponseSchema,
        }),
        `${operation}.requirement.read`,
      ),
      invoke: () =>
        Effect.succeed({
          _tag: 'Ok' as const,
          value: { appliedPredicateIds: [], evidence: resourceIds.map(evidenceOf), mode: 'candidates' as const },
        }),
      scope: planningScope,
    }),
    sortKeys: ['relevance'],
    sources: [{ moduleId: PLANNING_MODULE, resourceType: PLANNING_RESOURCE }],
    toEvidenceRequest: ({ evidence, use }) => ({ evidence, use: labelOf(use) }),
    toReadRequest: (input) => ({ dependencies: input.dependencies, query: input.arguments.query }),
    toReadResult: (response) => response,
    validate: () => Effect.void,
  });

const planningRequest: PlanningRequest = {
  ambiguities: [],
  context: planningContext,
  limits: planningBudget,
  mode: 'candidates',
  predicates: [],
  preferences: [],
  requiredOperations: [LOOKUP, EXPAND],
  sort,
};

const proposal = (): UntrustedSearchPlan =>
  Schema.decodeSync(UntrustedSearchPlanSchema)({
    budget: planningBudget,
    mode: 'candidates',
    predicates: [],
    preferences: [],
    sort,
    steps: [
      { arguments: { query: 'drill' }, dependsOn: [], id: 'lookup', limit: 5, operation: LOOKUP },
      { arguments: { query: 'accessories' }, dependsOn: ['lookup'], id: 'expand', limit: 5, operation: EXPAND },
    ],
  });

it.effect('authorizes planning evidence in one owner call per read output and use', () =>
  Effect.scoped(
    Effect.gen(function* setBasedPlanningAuthorization() {
      const log: AuthorizationCall[] = [];
      const runtime = yield* makeSearchPlanningRuntime([
        planningRead(LOOKUP, ['A', 'B', 'C'], log, new Set()),
        planningRead(EXPAND, ['D', 'E'], log, new Set()),
      ]);
      const receipt = yield* runtime.validatePlan(proposal(), planningRequest);
      const execution = yield* runtime.executePlan(receipt);
      expect(execution.steps.map(({ result }) => result.evidence.length)).toEqual([3, 2]);
      // The dependency handed to the second read, then the release of both outputs: one call each.
      expect(log).toEqual([
        { items: 3, operation: LOOKUP, use: `owner-read:${EXPAND}` },
        { items: 3, operation: LOOKUP, use: 'result' },
        { items: 2, operation: EXPAND, use: 'result' },
      ]);
      const sources = yield* runtime.prepareModelInput(execution);
      expect(sources).toHaveLength(5);
      expect(log.slice(3)).toEqual([
        { items: 3, operation: LOOKUP, use: 'model-input' },
        { items: 2, operation: EXPAND, use: 'model-input' },
      ]);
    }),
  ),
);

it.effect('refuses the whole output when the owner denies its evidence set for a use', () =>
  Effect.scoped(
    Effect.gen(function* deniedEvidenceSet() {
      const log: AuthorizationCall[] = [];
      const runtime = yield* makeSearchPlanningRuntime([
        planningRead(LOOKUP, ['A', 'B', 'C'], log, new Set()),
        planningRead(EXPAND, ['D', 'E'], log, new Set(['model-input'])),
      ]);
      const receipt = yield* runtime.validatePlan(proposal(), planningRequest);
      const execution = yield* runtime.executePlan(receipt);
      const failure = yield* Effect.flip(runtime.prepareModelInput(execution));
      expect(failure).toBeInstanceOf(SearchPlanningDenied);
      expect(log.filter(({ use }) => use === 'model-input')).toEqual([
        { items: 3, operation: LOOKUP, use: 'model-input' },
        { items: 2, operation: EXPAND, use: 'model-input' },
      ]);
    }),
  ),
);

it.effect('releases no execution when an owner denies the result use of an output', () =>
  Effect.scoped(
    Effect.gen(function* deniedResultUse() {
      const log: AuthorizationCall[] = [];
      const runtime = yield* makeSearchPlanningRuntime([
        planningRead(LOOKUP, ['A', 'B', 'C'], log, new Set(['result'])),
        planningRead(EXPAND, ['D', 'E'], log, new Set()),
      ]);
      const receipt = yield* runtime.validatePlan(proposal(), planningRequest);
      const failure = yield* Effect.flip(runtime.executePlan(receipt));
      expect(failure).toBeInstanceOf(SearchPlanningDenied);
      // The hand-off to the dependent read, then the one denied set call; no execution handle exists.
      expect(log).toEqual([
        { items: 3, operation: LOOKUP, use: `owner-read:${EXPAND}` },
        { items: 3, operation: LOOKUP, use: 'result' },
      ]);
    }),
  ),
);
