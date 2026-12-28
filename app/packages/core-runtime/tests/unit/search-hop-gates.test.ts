import { Context, DateTime, Effect, Exit, Layer, Option, Redacted } from 'effect';
import { constVoid } from 'effect/Function';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { makeDatabaseIdentityEnrollmentLive } from '../../src/db/database-identities.ts';
import { coreRelations } from '../../src/db/schema.ts';
import type { ScopedTransactionExecutor } from '../../src/db/scoped-transaction.ts';
import type { OwnerBinding, TransactionRequest } from '../../src/execution/contract.ts';
import { KernelTransactions } from '../../src/execution/kernel-transactions.ts';
import { KernelTransactionsLive } from '../../src/execution/transaction.ts';
import { makeTenantModuleStateService } from '../../src/modules/tenant-module-state-service.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import type { PersistReadEvidenceInput } from '../../src/reads/repository.ts';
import { ReadRunEvidence } from '../../src/reads/run-evidence.ts';
import { ReadRunEvidenceLive } from '../../src/reads/run-evidence-live.ts';
import {
  readStaffAccessFence,
  settleStaffSearchEvidence,
  StaffAccessFenceRefused,
} from '../../src/search/foundation/staff-access-fence.ts';
import { ontosSearchCorpusDeployment } from '../../src/search/foundation/staff-corpus.ts';
import { makePostgresCoreSearchStaffCorpus } from '../../src/search/structured/live.ts';
import { makeTestDatabaseFromClient } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { recordSearchCost, SearchCostRecorder } from '../support/search-cost-recorder.ts';
import type { SearchCostLedger } from '../support/search-cost-recorder.ts';
import { decodeSearchExplain, searchPlanViolations, searchPlanWork } from '../support/search-gates/plan-bounds.ts';
import type { SearchPlanBudget } from '../support/search-gates/plan-bounds.ts';
import { SEARCH_GATE_TENANT_ID, searchGateScope, staffFullSearch } from '../support/search-gates/requests.ts';
import {
  SEARCH_GATE_NO_ROWS,
  searchGateBackend,
  searchGateCell,
  searchGateClient,
  searchGateRows,
} from '../support/search-gates/wire-backend.ts';
import type { SearchGateAnswer, SearchGateBackend } from '../support/search-gates/wire-backend.ts';
import {
  searchWorstCaseCorpus,
  searchWorstCaseRegistrationFingerprint,
  searchWorstCaseStaffVisibility,
} from '../support/search-worst-case-fixture.ts';

/*
 * Hop gates (P-8, F-5, F-7 T2): the cost of one governed request per path, counted by the X1
 * recorder at the PostgreSQL wire of every database session the request uses (statements,
 * transactions, commits) and by the path's own declarations (owner calls, mints, redemptions,
 * evidence rows, causal depth). No time is measured. Real Core code runs every statement against a
 * responding backend that answers as PostgreSQL would for the worst-case fixture, so a change that
 * adds a round trip, a transaction or a commit to a path fails here before it reaches the capacity
 * job.
 *
 * - OntOS discovery (F-4): module states in one statement, one Core page in one snapshot, one
 *   set-based evidence write; no owner call, so no mint, redemption or causal depth.
 * - Storefront request (fast path, P-8 as amended 2026-12-11): warm, one Core page in its own snapshot
 *   and ONE governed Search transaction with ONE fence statement (owner-published functions), no owner
 *   hop, no mint, no evidence: at most 18 statements in 2 transactions. Cold, one owner hop (the Guest
 *   admission: one mint, one redemption, one governed callee transaction) comes first. The Search side
 *   (which calls and transactions a read opens) is gated in Commerce Search's `query-groups.test.ts`.
 *
 * The Core page statements of both consumers on real PostgreSQL are gated in
 * `tests/integration/search-plan-gates.test.ts`; the batched access decision of a discovery is the
 * access gate's own (`listMany`) and is not part of this ledger.
 */

const ADMITTED_REVISION = 'a'.repeat(64);
const SHARED_RUNTIME = 'ontos_runtime';
const GATEWAY_RUNTIME = 'party_registry_runtime';
const GATEWAY_AUDIENCE = 'party-registry';
const operationAt = DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-09T09:00:00.000Z'));
const corpus = searchWorstCaseCorpus({ heavyProducts: 0, lightProducts: 1 });
const salesRep = corpus.staff.callers.find(({ key }) => key === 'sales-rep-north');

const { bool, int4, int8, jsonb, text, timestamptz } = searchGateCell;

/* Answers of the governed opener and the read-backs ---------------------------------------------- */

const openerAnswer = (role: string, statement: string): SearchGateAnswer | undefined => {
  if (statement.includes('pg_advisory_xact_lock_shared')) {
    return searchGateRows([{ isolation: text('read committed'), role: text(role) }]);
  }
  if (statement.includes('application_composition_authority')) {
    return searchGateRows([{ phase: text('active'), revision: text(ADMITTED_REVISION), unexpired: bool(true) }]);
  }
  if (statement.includes('establish_gateway_scope')) {
    return searchGateRows([{ legal_entity_id: text(''), tenant_id: text(SEARCH_GATE_TENANT_ID) }]);
  }
  // A session-setting install reads its scope back in the same statement (`set_config(...) as tenant_id`).
  if (
    statement.includes("current_setting('ontos.tenant_id'") ||
    statement.includes('trust.current_tenant_id()') ||
    statement.includes("set_config('ontos.tenant_id', $1, true) as tenant_id")
  ) {
    const scope = { legal_entity_id: text(''), role: text(role), tenant_id: text(SEARCH_GATE_TENANT_ID) };
    return searchGateRows([
      statement.includes('statement_timestamp()') ? { ...scope, operation_at: timestamptz(operationAt) } : scope,
    ]);
  }
  if (statement.trim().startsWith('select current_user::text as role')) {
    return searchGateRows([{ role: text(role) }]);
  }
  return undefined;
};

/* The OntOS discovery path ----------------------------------------------------------------------- */

const STAFF_SCOPE_ID = '41';
const INDEXED_MODULES = [...new Set(corpus.staff.units.map(({ moduleId }) => moduleId))].toSorted();
const discoveryHits = 3;

const staffHit = (index: number) => ({
  document: {
    moduleId: 'commerce.catalog',
    resourceId: `gate-hit-${String(index)}`,
    resourceType: 'commerce.catalog.product',
    sourceRevision: null,
    title: `Záznam ${String(index)}`,
  },
  entryId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  hidden: 0,
  metric: null,
  pinned: false,
  protected: false,
  textLevel: null,
  tierPosition: null,
});
const staffDetails = (index: number) => ({
  codeOccurrences: false,
  codePrefix: false,
  codes: [],
  document: [],
  documentSpans: [],
  entryId: staffHit(index).entryId,
  evidence: null,
  matchedMembers: [],
  members: [],
  occurrenceRoles: [],
  occurrences: [],
});
const hitIndexes = Array.from({ length: discoveryHits }, (_, index) => index);

const discoveryResponder =
  (fingerprint: string, onVisibleFrequency: () => void = constVoid) =>
  (statement: string): SearchGateAnswer => {
    const opener = openerAnswer(SHARED_RUNTIME, statement);
    if (opener !== undefined) {
      return opener;
    }
    // The page and details statements read the units too; they are recognised first.
    if (statement.includes(' as hits')) {
      return searchGateRows([
        { anchored: int4(null), hits: jsonb(hitIndexes.map(staffHit)), total: int4(discoveryHits) },
      ]);
    }
    if (statement.includes(' as details')) {
      return searchGateRows([{ details: jsonb(hitIndexes.map(staffDetails)) }]);
    }
    if (statement.includes('core.search_structured_typo_lookup(')) {
      return searchGateRows([{ term: text('zaznan') }]);
    }
    if (statement.includes('count(*)::integer as doc_frequency')) {
      onVisibleFrequency();
      return searchGateRows([{ doc_frequency: int4(1), term: text('zaznan') }]);
    }
    if (statement.includes('tenant_module_states')) {
      return searchGateRows(
        INDEXED_MODULES.map((moduleKey) => ({ moduleKey: text(moduleKey), state: text('active') })),
      );
    }
    if (statement.includes('search_structured_scopes')) {
      return searchGateRows([
        {
          next_key_id: int8(1n),
          profile_fingerprint: text(fingerprint),
          profile_json: jsonb({}),
          scope_id: text(STAFF_SCOPE_ID),
        },
      ]);
    }
    if (statement.includes('search_structured_units')) {
      return searchGateRows(
        corpus.staff.units.map((unit) => ({
          registration_fingerprint: text(searchWorstCaseRegistrationFingerprint(unit.key)),
          serving_epoch: text(unit.unitEpoch),
          source_module_key: text(unit.moduleId),
          source_resource_type: text(unit.resourceType),
          writer_module_key: text(unit.writerModuleKey),
        })),
      );
    }
    return SEARCH_GATE_NO_ROWS;
  };

const evidenceRow = (scope: OperationalScope, readKey: string, resultCount: number): PersistReadEvidenceInput => ({
  accessKind: 'search',
  captureMode: 'metadata_only',
  outcome: 'allowed',
  outcomeCode: 'read_allowed',
  outcomeStage: 'evidence',
  policyKey: `${readKey}.evidence`,
  readKey,
  resultCount,
  scope,
  servingModuleKey: 'ontos-search',
});

/** Demo's scope installs verify the connected role against an enrollment; the fixture's holds both gate roles. */
const enrollmentLive = makeDatabaseIdentityEnrollmentLive(FIXTURE_DATABASE_IDENTITY_ENROLLMENT);

/** The settlement of one run's evidence: one fenced transaction, every row in one set-based write. */
const settleEvidence = (
  backend: SearchGateBackend,
  rows: readonly [PersistReadEvidenceInput, ...PersistReadEvidenceInput[]],
  scope: OperationalScope,
) =>
  Effect.gen(function* settleRunEvidence() {
    const recorder = yield* SearchCostRecorder;
    const client = yield* searchGateClient(backend);
    const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
    const evidence = Context.get(
      yield* Layer.build(
        ReadRunEvidenceLive.pipe(Layer.provide([Layer.succeed(CoreDatabase, { executor }), enrollmentLive])),
      ),
      ReadRunEvidence,
    );
    yield* recorder.evidenceRows(rows.length);
    yield* evidence.settle({ admittedRevision: ADMITTED_REVISION, rows, scope });
  });

/**
 * One OntOS discovery as the Shell runs it in-process, recorded as a whole and part by part:
 * the module states, the Core page in its own snapshot and the evidence settlement.
 */
const discovery = Effect.gen(function* ontosDiscovery() {
  const deployment = yield* ontosSearchCorpusDeployment(SEARCH_GATE_TENANT_ID);
  let frequencyReads = 0;
  const backend = yield* searchGateBackend(
    discoveryResponder(deployment.binding.fingerprint, () => {
      frequencyReads += 1;
    }),
    8,
  );
  const client = yield* searchGateClient(backend);
  const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
  const authorization =
    salesRep === undefined ? { units: [] } : searchWorstCaseStaffVisibility(corpus.staff, salesRep).authorization;
  const moduleStates = makeTenantModuleStateService({ executor }).getTenantModuleStates(
    SEARCH_GATE_TENANT_ID,
    INDEXED_MODULES,
  );
  const store = makePostgresCoreSearchStaffCorpus(
    { executor },
    { ...deployment, enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT },
  );
  const request = staffFullSearch('zaznam', deployment.binding.fingerprint);
  const page = store.queryReferencePage(request, authorization, searchGateScope);
  const fullPage = store.queryPage(request, authorization, searchGateScope);
  const evidence = (hits: number) =>
    settleEvidence(backend, [evidenceRow(searchGateScope, 'ontos-search.api.discovery', hits)], searchGateScope);
  const whole = yield* recordSearchCost(
    Effect.gen(function* discoveryExecution() {
      yield* moduleStates;
      const { references } = yield* page;
      yield* evidence(references.length);
      return references.length;
    }),
  );
  const measuredFull = yield* recordSearchCost(fullPage);
  const measuredReferences = yield* recordSearchCost(page);
  return {
    evidence: yield* recordSearchCost(evidence(discoveryHits)),
    frequencyReads,
    fullPage: measuredFull,
    moduleStates: yield* recordSearchCost(moduleStates),
    page: measuredReferences,
    whole,
  };
}).pipe(Effect.scoped, Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));

/* The warm OntOS discovery (staff search fast path) ---------------------------------------------- */

const FENCE_DIGEST = 'd'.repeat(32);
const oneMillisecondLater = DateTime.makeUnsafe('2026-12-09T09:00:00.001Z');
const memoEnd = DateTime.makeUnsafe('2026-12-09T09:15:00.000Z');

/** The staff access fence statement answers the memo's own digest, every scope fence Ready. */
const warmResponder =
  (fingerprint: string) =>
  (statement: string): SearchGateAnswer =>
    statement.includes('access_intent_generations')
      ? searchGateRows([
          {
            digest: text(FENCE_DIGEST),
            // The later fence statement must not replace the governed opener's operation time.
            observed_at: timestamptz(DateTime.toDateUtc(oneMillisecondLater)),
            ready: bool(true),
          },
        ])
      : discoveryResponder(fingerprint)(statement);

/**
 * One discovery answered from a memoized caller admission: no module state statement and no access decision, the
 * Core page in its own snapshot, then one governed evidence transaction that re-reads the staff access fence and
 * writes the read's one row.
 */
const warmDiscovery = Effect.gen(function* warmOntosDiscovery() {
  const deployment = yield* ontosSearchCorpusDeployment(SEARCH_GATE_TENANT_ID);
  const backend = yield* searchGateBackend(warmResponder(deployment.binding.fingerprint), 8);
  const client = yield* searchGateClient(backend);
  const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
  const authorization =
    salesRep === undefined ? { units: [] } : searchWorstCaseStaffVisibility(corpus.staff, salesRep).authorization;
  const page = makePostgresCoreSearchStaffCorpus(
    { executor },
    { ...deployment, enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT },
  ).queryReferencePage(staffFullSearch('zaznam', deployment.binding.fingerprint), authorization, searchGateScope);
  return yield* recordSearchCost(
    Effect.gen(function* warmExecution() {
      const recorder = yield* SearchCostRecorder;
      const { references } = yield* page;
      yield* recorder.evidenceRows(1);
      yield* settleStaffSearchEvidence(executor, {
        admittedRevision: ADMITTED_REVISION,
        basis: { digest: FENCE_DIGEST, endsAt: memoEnd },
        enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
        row: evidenceRow(searchGateScope, 'core.shell.search', references.length),
      });
      return references.length;
    }),
  );
}).pipe(Effect.scoped, Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));

/* The storefront request ------------------------------------------------------------------------- */

const OWNER_BODY = 'select 1 as answered';
const gatewayScope = trustVerifiedGatewayPrincipalContext(searchGateScope, ADMITTED_REVISION, {
  assertion: Redacted.make('eyJhbGciOiJub25lIn0.eyJ0ZW5hbnRfaWQiOiJ0In0.c2lnbmF0dXJl'),
  audience: GATEWAY_AUDIENCE,
});

const calleeResponder = (statement: string): SearchGateAnswer =>
  openerAnswer(GATEWAY_RUNTIME, statement) ??
  (statement.includes(OWNER_BODY) ? searchGateRows([{ answered: int4(1) }]) : SEARCH_GATE_NO_ROWS);

const allowingOwner: OwnerBinding<ScopedTransactionExecutor, never> = {
  build: (transaction) => Effect.succeed(transaction),
  decide: () => Effect.succeed('allowed'),
  seal: (transaction) => ({ close: constVoid, transaction }),
};

const calleeRequest = (scope: OperationalScope): TransactionRequest => ({
  execution: { facts: { compositionRevision: ADMITTED_REVISION }, scope, transactionMode: 'session_default' },
  sequence: 1,
});

/**
 * One governed owner hop: the caller mints just in time, the owner redeems once under its own
 * login and answers in one governed transaction of its own: the Core opener under the gateway grant
 * of its audience and the owner's body (here one statement).
 */
const ownerHop = (target: string) =>
  Effect.gen(function* governedHop() {
    const recorder = yield* SearchCostRecorder;
    const backend = yield* searchGateBackend(calleeResponder);
    const client = yield* searchGateClient(backend);
    const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
    const transactions = Context.get(
      yield* Layer.build(
        KernelTransactionsLive.pipe(Layer.provide([Layer.succeed(CoreDatabase, { executor }), enrollmentLive])),
      ),
      KernelTransactions,
    );
    // The owner's one body statement runs on the governed transaction the opener holds.
    const answer = transactions.open(calleeRequest(gatewayScope), allowingOwner, () =>
      executor.execute(OWNER_BODY).pipe(Effect.asVoid),
    );
    return yield* recorder
      .mint(Effect.void)
      .pipe(Effect.andThen(recorder.redemption(answer)), recorder.ownerCall(target));
  });

/** The storefront fast path's one fence statement (owner functions and the serving lane, one snapshot). */
const FENCE_STATEMENT = 'select 1 as fenced';
const searchResponder = (statement: string): SearchGateAnswer =>
  openerAnswer(SHARED_RUNTIME, statement) ??
  (statement.includes(FENCE_STATEMENT) ? searchGateRows([{ fenced: int4(1) }]) : SEARCH_GATE_NO_ROWS);

/** Search's one governed read transaction of a warm storefront read: the Core opener and the one fence statement. */
const storefrontFence = Effect.gen(function* storefrontFenceTransaction() {
  const backend = yield* searchGateBackend(searchResponder);
  const client = yield* searchGateClient(backend);
  const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
  const transactions = Context.get(
    yield* Layer.build(
      KernelTransactionsLive.pipe(Layer.provide([Layer.succeed(CoreDatabase, { executor }), enrollmentLive])),
    ),
    KernelTransactions,
  );
  return yield* transactions.open(calleeRequest(searchGateScope), allowingOwner, () =>
    executor.execute(FENCE_STATEMENT).pipe(Effect.asVoid),
  );
});

/**
 * One storefront read on the fast path (search OVERVIEW "Release protocol"): Core's page in its own snapshot, then
 * ONE governed Search transaction with ONE fence statement, and no evidence. Warm, it makes no owner call; cold, it
 * first admits the Guest in its one owner hop (the generations and the lane read add Search transactions that a
 * warm read never pays).
 */
const storefront = (warm: boolean) =>
  Effect.gen(function* storefrontRequest() {
    const deployment = yield* ontosSearchCorpusDeployment(SEARCH_GATE_TENANT_ID);
    const backend = yield* searchGateBackend(discoveryResponder(deployment.binding.fingerprint), 8);
    const client = yield* searchGateClient(backend);
    const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
    const authorization =
      salesRep === undefined ? { units: [] } : searchWorstCaseStaffVisibility(corpus.staff, salesRep).authorization;
    // The Core page statements of one lane page: the staff page stands in for the storefront lane's (same store).
    const page = makePostgresCoreSearchStaffCorpus(
      { executor },
      { ...deployment, enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT },
    ).queryPage(staffFullSearch('zaznam', deployment.binding.fingerprint), authorization, searchGateScope);
    return yield* recordSearchCost(
      Effect.gen(function* storefrontExecution() {
        if (!warm) {
          yield* ownerHop('guest');
        }
        yield* page;
        yield* storefrontFence;
      }),
    );
  }).pipe(Effect.scoped, Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));

/** What a path's ledger must be: exact governed counts, and at most the measured statements and round trips. */
interface PathBudget {
  readonly causalDepth: number;
  readonly commits: number;
  readonly evidenceRows: number;
  readonly mints: number;
  readonly ownerCallTargets: SearchCostLedger['ownerCallTargets'];
  readonly redemptions: number;
  readonly roundTrips: number;
  readonly statements: number;
  readonly transactions: number;
}

const expectWithin = (ledger: SearchCostLedger, budget: PathBudget) => {
  const { roundTrips, statements, ...exact } = budget;
  expect(ledger.roundTrips).toBeLessThanOrEqual(roundTrips);
  expect(ledger.statements).toBeLessThanOrEqual(statements);
  expect(ledger.rollbacks).toBe(0);
  expect({
    causalDepth: ledger.causalDepth,
    commits: ledger.commits,
    evidenceRows: ledger.evidenceRows,
    mints: ledger.mints,
    ownerCallTargets: ledger.ownerCallTargets,
    redemptions: ledger.redemptions,
    transactions: ledger.transactions,
  }).toEqual(exact);
};

const noHop = { causalDepth: 0, mints: 0, ownerCallTargets: [], redemptions: 0 } as const;

/*
 * The measured statements of each part: the module states are one statement; the staff page is
 * one REPEATABLE READ snapshot, its mode in its BEGIN, of seven statements (the enrolled scope install in two,
 * the corpus scope, the units, the typo lookup, caller-visible frequencies, the page; full hits add a details statement); the
 * evidence settlement is one fenced transaction of six (transaction mode, the fence, the post-lock
 * authority, the scope install and its read-back with the trusted time, one insert of every row).
 */
const MODULE_STATE_STATEMENTS = 1;
const STAFF_PAGE_STATEMENTS = 8;
const REFERENCE_PAGE_STATEMENTS = STAFF_PAGE_STATEMENTS - 1;
const EVIDENCE_STATEMENTS = 6;
/** A governed callee transaction: transaction mode, fence, authority, gateway install, read-back, one body statement. */
const CALLEE_STATEMENTS = 6;
const CONTROLS_PER_TRANSACTION = 2;

it.effect('an OntOS discovery costs two transactions, no owner call and one set-based evidence write', () =>
  Effect.gen(function* discoveryGate() {
    const { evidence, frequencyReads, fullPage, moduleStates, page, whole } = yield* discovery;
    // Governed discovery and both standalone pages.
    expect(frequencyReads).toBe(3);
    const { hits, ...metadata } = yield* fullPage.exit;
    expect(salesRep?.grants).toHaveLength(7);
    expect(metadata.unavailableUnits).toEqual([]);
    expect(fullPage.ledger.statements).toBe(STAFF_PAGE_STATEMENTS);
    expect(page.ledger.statements).toBe(REFERENCE_PAGE_STATEMENTS);
    expect(page.exit).toEqual(
      Exit.succeed({
        ...metadata,
        references: hits.map(({ document: { ref, title } }) => ({ ref, title })),
      }),
    );
    expect(page.ledger.roundTrips).toBe(fullPage.ledger.roundTrips - 1);
    expect(whole.exit).toEqual(Exit.succeed(discoveryHits));
    expect([Exit.isSuccess(evidence.exit), Exit.isSuccess(moduleStates.exit), Exit.isSuccess(page.exit)]).toEqual([
      true,
      true,
      true,
    ]);
    expectWithin(moduleStates.ledger, {
      ...noHop,
      commits: 0,
      evidenceRows: 0,
      roundTrips: MODULE_STATE_STATEMENTS,
      statements: MODULE_STATE_STATEMENTS,
      transactions: 0,
    });
    expectWithin(page.ledger, {
      ...noHop,
      commits: 1,
      evidenceRows: 0,
      roundTrips: REFERENCE_PAGE_STATEMENTS + CONTROLS_PER_TRANSACTION,
      statements: REFERENCE_PAGE_STATEMENTS,
      transactions: 1,
    });
    expectWithin(evidence.ledger, {
      ...noHop,
      commits: 1,
      evidenceRows: 1,
      roundTrips: EVIDENCE_STATEMENTS + CONTROLS_PER_TRANSACTION,
      statements: EVIDENCE_STATEMENTS,
      transactions: 1,
    });
    const statements = MODULE_STATE_STATEMENTS + REFERENCE_PAGE_STATEMENTS + EVIDENCE_STATEMENTS;
    expectWithin(whole.ledger, {
      ...noHop,
      commits: 2,
      evidenceRows: 1,
      roundTrips: statements + 2 * CONTROLS_PER_TRANSACTION,
      statements,
      transactions: 2,
    });
  }),
);

/**
 * The staff fast path's evidence transaction: the settlement's six statements, its transaction mode in its BEGIN and the
 * fence statement in its place.
 */
const WARM_EVIDENCE_STATEMENTS = EVIDENCE_STATEMENTS;
/** P-8 staff hop gate includes the saved session: Better Auth reads session and user, then Core resolves the principal. */
const WARM_ROUND_TRIPS = 21;
const SESSION_ROUND_TRIPS = 3;

it.effect('a warm OntOS discovery costs two transactions, one evidence row and no engine, owner or mint', () =>
  Effect.gen(function* warmDiscoveryGate() {
    const warm = yield* warmDiscovery;
    expect(warm.exit).toEqual(Exit.succeed(discoveryHits));
    const statements = REFERENCE_PAGE_STATEMENTS + WARM_EVIDENCE_STATEMENTS;
    expectWithin(warm.ledger, {
      ...noHop,
      commits: 2,
      evidenceRows: 1,
      roundTrips: statements + 2 * CONTROLS_PER_TRANSACTION,
      statements,
      transactions: 2,
    });
    expect(warm.ledger.roundTrips + SESSION_ROUND_TRIPS).toBeLessThanOrEqual(WARM_ROUND_TRIPS);
  }),
);

const edgeTables = ['access_assignments', 'access_memberships', 'access_delegations', 'access_agent_connections'];
/** Every staff transaction states its mode in BEGIN: no SET TRANSACTION round trip. */
const expectModeInBegin = (backend: SearchGateBackend, begin: string) => {
  expect(backend.cycles.filter((statement) => /^\s*begin\b/iu.test(statement))).toEqual([begin]);
  expect(backend.cycles.some((statement) => /^\s*set\s+transaction\b/iu.test(statement))).toBe(false);
};

const staffFenceSql = (backend: SearchGateBackend) => {
  const statements = backend.cycles.filter((statement) => statement.includes('access_intent_generations'));
  expect(statements).toHaveLength(1);
  const sql = statements.join('');
  expect(backend.cycles.join(' ').match(/access_scope_fences/gu)).toHaveLength(1);
  expect(sql).toContain('from core.access_catalog_snapshots');
  expect(sql).toContain('from core.access_catalog_field_paths');
  expect(sql).toContain("coalesce(bool_and(f.state = 'Ready'), true) as ready");
  return sql;
};

it.effect('cold staff admission reads the next access edge across all four time-bounded relations', () =>
  Effect.gen(function* coldFence() {
    const backend = yield* searchGateBackend(
      (statement) =>
        statement.includes('access_intent_generations')
          ? searchGateRows([
              {
                digest: text(FENCE_DIGEST),
                next_edge: timestamptz(DateTime.toDateUtc(memoEnd)),
                observed_at: timestamptz(operationAt),
                ready: bool(true),
              },
            ])
          : discoveryResponder('')(statement),
      8,
    );
    const client = yield* searchGateClient(backend);
    const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
    const read = yield* recordSearchCost(
      readStaffAccessFence(executor, FIXTURE_DATABASE_IDENTITY_ENROLLMENT, searchGateScope),
    );
    const fence = yield* read.exit;
    expect(fence.nextEdge).toEqual(Option.some(memoEnd));
    // One read-only transaction: the enrolled scope install in two statements and the fence statement.
    expectWithin(read.ledger, {
      ...noHop,
      commits: 1,
      evidenceRows: 0,
      roundTrips: 3 + CONTROLS_PER_TRANSACTION,
      statements: 3,
      transactions: 1,
    });
    expectModeInBegin(backend, 'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY');
    const sql = staffFenceSql(backend);
    expect(sql).toContain('(select min(e.edge) from (');
    expect(sql).toContain(') e) as next_edge');
    for (const table of edgeTables) {
      const until = table === 'access_delegations' ? 'until' : 'valid_until';
      expect(sql).toContain(`"valid_from" as edge from core."${table}"`);
      expect(sql).toContain(`"${until}" from core."${table}"`);
    }
  }).pipe(Effect.scoped, Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
);

const settleAtBoundary = (endsAt: DateTime.Utc, digest = FENCE_DIGEST) =>
  Effect.gen(function* settleBoundary() {
    const backend = yield* searchGateBackend(warmResponder(''), 8);
    const client = yield* searchGateClient(backend);
    const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
    const settled = yield* recordSearchCost(
      settleStaffSearchEvidence(executor, {
        admittedRevision: ADMITTED_REVISION,
        basis: { digest, endsAt },
        enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
        row: evidenceRow(searchGateScope, 'core.shell.search', discoveryHits),
      }),
    );
    expectModeInBegin(backend, 'BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE');
    const sql = staffFenceSql(backend);
    expect(sql).not.toContain('next_edge');
    for (const table of edgeTables) {
      expect(sql).not.toContain(table);
    }
    const writes = backend.cycles.filter((statement) => /insert into .*data_access_events/iu.test(statement));
    return { ...settled, writes };
  }).pipe(Effect.scoped, Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));

it.effect('warm settlement writes once one millisecond before expiry and never at expiry', () =>
  Effect.gen(function* strictMemoEnd() {
    const atEnd = yield* settleAtBoundary(DateTime.makeUnsafe(operationAt));
    const refusal = atEnd.exit.pipe(Exit.findErrorOption, Option.getOrThrow);
    expect(refusal).toBeInstanceOf(StaffAccessFenceRefused);
    expect(refusal).toMatchObject({ reason: 'ended' });
    expect(atEnd.writes).toHaveLength(0);
    expect(atEnd.ledger.commits).toBe(0);
    const beforeEnd = yield* settleAtBoundary(oneMillisecondLater);
    expect(beforeEnd.exit).toEqual(Exit.void);
    expect(beforeEnd.writes).toHaveLength(1);
    expect(beforeEnd.ledger.commits).toBe(1);
  }),
);

it.effect('a warm discovery whose fence moved writes no evidence and releases nothing', () =>
  Effect.gen(function* staleWarmDiscovery() {
    const settled = yield* settleAtBoundary(memoEnd, 'moved');
    const refusal = settled.exit.pipe(Exit.findErrorOption, Option.getOrThrow);
    expect(refusal).toBeInstanceOf(StaffAccessFenceRefused);
    expect(refusal).toMatchObject({ reason: 'moved' });
    expect(settled.writes).toHaveLength(0);
    expect(settled.ledger.commits).toBe(0);
  }),
);

/** P-8 as amended 2026-12-11: a warm storefront read pays at most this many statements, in two transactions. */
const STOREFRONT_STATEMENTS = 18;

it.effect('a warm storefront read costs one Core page and one fence transaction, no owner hop, mint or evidence', () =>
  Effect.gen(function* storefrontGate() {
    const { exit, ledger } = yield* storefront(true);
    expect(exit).toEqual(Exit.void);
    const statements = STAFF_PAGE_STATEMENTS + CALLEE_STATEMENTS;
    expect(statements).toBeLessThanOrEqual(STOREFRONT_STATEMENTS);
    expectWithin(ledger, {
      ...noHop,
      commits: 2,
      evidenceRows: 0,
      roundTrips: statements + 2 * CONTROLS_PER_TRANSACTION,
      statements,
      transactions: 2,
    });
  }),
);

it.effect('a cold storefront read adds exactly one owner hop: the Guest admission', () =>
  Effect.gen(function* coldStorefrontGate() {
    const { exit, ledger } = yield* storefront(false);
    expect(exit).toEqual(Exit.void);
    expect(ledger.roundTrips).toBeLessThanOrEqual(
      STAFF_PAGE_STATEMENTS + 2 * CALLEE_STATEMENTS + 3 * CONTROLS_PER_TRANSACTION,
    );
    expect({
      causalDepth: ledger.causalDepth,
      evidenceRows: ledger.evidenceRows,
      mints: ledger.mints,
      ownerCallTargets: ledger.ownerCallTargets,
      transactions: ledger.transactions,
    }).toEqual({
      causalDepth: 1,
      evidenceRows: 0,
      mints: 1,
      ownerCallTargets: [{ count: 1, key: 'guest' }],
      transactions: 3,
    });
  }),
);

/* The plan judge of the integration gates -------------------------------------------------------- */

const budget = (rows: Readonly<Record<string, number>>): SearchPlanBudget => ({
  heapFetches: 0,
  largeRelations: new Set(['search_structured_members']),
  rows: new Map(Object.entries(rows)),
});

it('the plan judge reads row work, sequential scans, heap fetches and spills from EXPLAIN JSON', () => {
  const plan = decodeSearchExplain([
    {
      Plan: {
        'Actual Loops': 1,
        'Actual Rows': 2,
        'Node Type': 'Nested Loop',
        Plans: [
          {
            'Actual Loops': 1,
            'Actual Rows': 3,
            'Node Type': 'Seq Scan',
            'Relation Name': 'search_structured_entries',
            'Rows Removed by Filter': 7,
          },
          {
            'Actual Loops': 3,
            'Actual Rows': 4.5,
            'Heap Fetches': 2,
            'Node Type': 'Index Only Scan',
            'Relation Name': 'search_structured_members',
          },
          { 'Node Type': 'Sort', 'Sort Space Type': 'Disk' },
          { 'Hash Batches': 4, 'Node Type': 'Hash', 'Original Hash Batches': 1 },
        ],
      },
    },
  ]);
  const work = searchPlanWork(plan);
  expect([...work.visited]).toEqual([
    ['search_structured_entries', 10],
    ['search_structured_members', 14],
  ]);
  expect(work.seqScans).toEqual(['search_structured_entries']);
  expect(work.heapFetches).toBe(2);
  expect(searchPlanViolations(work, budget({ search_structured_entries: 10, search_structured_members: 13 }))).toEqual([
    'spill: Sort: sort on disk',
    'spill: Hash: hash split into batches',
    '2 heap fetches over the bound 0',
    '14 rows visited in search_structured_members over the bound 13',
  ]);
  const sequential = searchPlanWork(
    decodeSearchExplain([
      {
        Plan: {
          'Actual Loops': 1,
          'Actual Rows': 1,
          'Node Type': 'Seq Scan',
          'Relation Name': 'search_structured_members',
        },
      },
    ]),
  );
  expect(searchPlanViolations(sequential, budget({}))).toEqual([
    'sequential scan of the large relation search_structured_members',
  ]);
});
