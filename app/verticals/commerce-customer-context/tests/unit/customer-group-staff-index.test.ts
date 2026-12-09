import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope } from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { OntosStaffSearchRegistrationSchema } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffUnit, CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochCommandInput,
  CoreSearchStaffWritersService,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import type { InMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { getActionServiceFactory } from '@app/core-runtime/testing/actions';
import { Effect, Match, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import type { CommerceCustomerGroup } from '../../shared/domain/group-contract.ts';
import {
  CustomerGroupDefinitionSourceSchema,
  CustomerGroupMeaningKeySchema,
} from '../../shared/domain/group-contract.ts';
import { CustomerGroupPersistenceUnavailable } from '../../shared/domain/group-errors.ts';
import {
  archiveCustomerGroup,
  makeCustomerGroup,
  reactivateCustomerGroup,
  reviseCustomerGroup,
} from '../../shared/domain/group-service.ts';
import type { CustomerGroupPersistence } from '../../shared/domain/group-service.ts';
import { CustomerGroupRefSchema } from '../../shared/resources/customer-group.ts';
import { archiveCustomerGroupAction } from '../../src/actions/archive-customer-group.action.ts';
import { createCustomerGroupAction } from '../../src/actions/create-customer-group.action.ts';
import { customerGroupWriteServiceFactory } from '../../src/actions/customer-group-action-support.ts';
import { reactivateCustomerGroupAction } from '../../src/actions/reactivate-customer-group.action.ts';
import { updateCustomerGroupAction } from '../../src/actions/update-customer-group.action.ts';
import { customerGroupPersistenceForTransaction } from '../../src/persistence/group-persistence.ts';
import {
  customerGroupStaffIndexEntry,
  customerGroupStaffIndexTitle,
  rebuildCustomerGroupStaffIndex,
} from '../../src/persistence/customer-group-staff-writes.ts';
import { customerGroupStaffIndexUnit } from '../../src/search/customer-group.staff-index.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';

/*
 * The Customer Group unit of the OntOS Search staff corpus, proven on both sides of a commit. The
 * owner database below keeps the persisted Groups and the staff corpus as one committed state:
 * a transaction reads committed Groups plus its own changes (READ COMMITTED), its staff writes run
 * on Core's in-memory staff corpus rebuilt from every committed staff write, and only a successful
 * transaction publishes its Group changes and its staff writes together. The Group routines decide
 * by the real Group domain rules; every Group change runs through the registered Group Action
 * service factory, and the staff writer is the one of the very executor the owner change ran on.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const foreignTenantId = '10000000-0000-4000-8000-000000000002';
const sellerA = '30000000-0000-4000-8000-00000000000a';
const sellerB = '30000000-0000-4000-8000-00000000000b';
const principalId = '40000000-0000-4000-8000-000000000001';
const invocationId = '50000000-0000-4000-8000-000000000001';
const MODULE = customerGroupStaffIndexUnit.writerModuleKey;
const CONSUMER = 'ontos-search';
const DEALERS = 'Dealers';
const PARTNERS = 'Wholesale partners';
const DEALERS_CODE = 'DEALERS';
const REASON = 'Approved segmentation change';
const CREATED_AT = '2026-01-01T00:00:00.000Z';
const UPDATED_AT = '2026-02-01T00:00:00.000Z';
const ARCHIVED_AT = '2026-03-01T00:00:00.000Z';
const REACTIVATED_AT = '2026-04-01T00:00:00.000Z';
const ACTIVE = 'ACTIVE';
const PAGE_ROUTINE = 'read_customer_group_staff_index_page';
const SELLERS_ROUTINE = 'read_customer_group_staff_index_sellers';
const SOURCE_ROUTINE = 'apply_customer_group_definition_source';

const principalInput = {
  authBindingId: '40000000-0000-4000-8000-000000000002',
  authContextRef: 'better-auth-session:customer-group-staff-index-test',
  authMethod: 'session',
  principalId,
  tenantId,
} as const;
const correlationId = 'customer-group-staff-index-test';
const decodePrincipal = Schema.decodeSync(TrustedPrincipalContextSchema);
/** The scope of a Group Action in one selling Legal Entity. */
const sellerScope = (legalEntityId: string): OperationalScope => ({
  ...decodePrincipal({ ...principalInput, legalEntityId }),
  correlationId,
});
/** A rebuild of the unit affects every Legal Entity and runs tenant-wide. */
const tenantScope: OperationalScope = { ...decodePrincipal(principalInput), correlationId };

/** The neutral OntOS Search staff profile: title A, secondary B, body C, identifiers as exact codes. */
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'secondary', typo: true, weightClass: 'B' },
    { key: 'body', typo: false, weightClass: 'C' },
  ],
});
const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
const lexicalScopeInput = {
  actualLanguage: 'cs',
  consumer: CONSUMER,
  consumerScope: 'staff-corpus',
  tenantId,
} as const;
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeInput);
const binding: CoreSearchStructuredBinding = {
  fingerprint: profileFingerprint,
  lexicalScope,
  profile,
  slicePin: coreSearchStableJson(lexicalScope),
};
const corpusInput = {
  moduleId: CONSUMER,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: CONSUMER },
  resourceType: 'ontos-search.entry',
  tenantId,
} as const;

/** The Customer Group registration exactly as the module manifest declares it. */
const groupRegistrations = Schema.decodeUnknownSync(
  Schema.Struct({ staffSearch: Schema.Array(OntosStaffSearchRegistrationSchema) }),
  { onExcessProperty: 'ignore' },
)(commerceCustomerContextManifest.publicSurface).staffSearch.filter(
  ({ unit }) => unit.resourceType === customerGroupStaffIndexUnit.resourceType,
);

const makeCorpus = makeInMemoryCoreSearchStaffCorpus({
  binding,
  corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput),
  units: groupRegistrations.map(({ declaration, unit }) => ({ declaration, unit })),
});

const everyRow: ListAccessPredicate = { groups: [] };
/** A staff caller who may list the Customer Groups of one Legal Entity. */
const readerOf = (legalEntityId: string): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [legalEntityId],
      predicate: everyRow,
      tenantWide: false,
      unit: customerGroupStaffIndexUnit,
    },
  ],
});

const pageRequest = (
  overrides: Partial<CoreSearchStructuredPageRequestInput>,
): CoreSearchStructuredPageRequestInput => ({
  binding: 'customer-group-staff-index-test',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusInput,
  ...overrides,
});
const textQuery = (query: string) =>
  pageRequest({
    lexical: {
      query,
      request: {
        policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
        rules: [],
        scope: lexicalScopeInput,
        slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
      } satisfies LexicalRequestInput,
    },
  });
const codeQuery = (code: string) => pageRequest({ codes: { compatibility: 'strict', probes: [code] } });
const hitIds = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

const decodeRef = Schema.decodeUnknownSync(CustomerGroupRefSchema);
const refOf = (resourceId: string, groupTenantId = tenantId) =>
  decodeRef({
    moduleId: customerGroupStaffIndexUnit.moduleId,
    resourceId,
    resourceType: customerGroupStaffIndexUnit.resourceType,
    tenantId: groupTenantId,
  });
const meaningKey = Schema.decodeUnknownSync(CustomerGroupMeaningKeySchema)('dealer.relationship');
const groupId = (suffix: string) => `20000000-0000-4000-8000-${suffix.padStart(12, '0')}`;

const definition = {
  businessCode: DEALERS_CODE,
  description: 'Staff-facing explanation of the approved dealer segment.',
  meaningKey,
  membershipCriteria: 'A current signed dealer agreement exists.',
  name: DEALERS,
  purpose: 'Segment profiles with an explainable commercial relationship.',
  reason: 'Initial approved segmentation catalog',
} as const;
/** A persisted Group as it was before the unit was indexed. */
const persistedGroup = (id: string, name: string, businessCode: string, groupTenantId = tenantId) =>
  makeCustomerGroup({ ...definition, businessCode, groupRef: refOf(id, groupTenantId), name, recordedAt: CREATED_AT });

/** The Group archived at `ARCHIVED_AT` by the Group domain rules. */
const archivedGroup = (group: CommerceCustomerGroup): CommerceCustomerGroup =>
  Match.value(
    archiveCustomerGroup(group, [], {
      effectiveAt: ARCHIVED_AT,
      expectedRevision: group.revision,
      reason: REASON,
      recordedAt: ARCHIVED_AT,
    }),
  ).pipe(
    Match.tag('archived', ({ group: archived }) => archived),
    Match.orElse(() => group),
  );

/** The qualified source evidence of a source-managed Group change (the source-write path of the Actions). */
const sourceOf = (order: number) =>
  Schema.decodeUnknownSync(CustomerGroupDefinitionSourceSchema)({
    definitionEvidence: { kind: 'NAMED_CONFIGURATION', reference: 'internal.explicit-assignment', revision: '1' },
    effectId: `internal-effect-${String(order)}`,
    issuer: 'internal-ebs',
    mappingRevision: 'internal-mapping-1',
    namespace: 'customer-groups',
    order,
    recordId: 'group-77',
    revision: String(order),
    route: { id: 'internal-definition-route', revision: '1' },
    sourceCode: 'DEALERS',
  });

const commandContext = (legalEntityId: string, recordedAt: string) => ({
  actionInvocationId: invocationId,
  legalEntityId,
  principalId,
  recordedAt,
  tenantId,
});
const createCommand = (legalEntityId: string, name: string = DEALERS) => ({
  ...commandContext(legalEntityId, CREATED_AT),
  ...definition,
  name,
  source: sourceOf(1),
});
const renameCommand = (legalEntityId: string, id: string, expectedRevision: number, name: string = PARTNERS) => ({
  ...commandContext(legalEntityId, UPDATED_AT),
  description: definition.description,
  expectedRevision,
  groupRef: refOf(id),
  membershipCriteria: definition.membershipCriteria,
  name,
  purpose: definition.purpose,
  reason: REASON,
  source: sourceOf(expectedRevision + 1),
});
const lifecycleCommand = (legalEntityId: string, id: string, expectedRevision: number, effectiveAt: string) => ({
  ...commandContext(legalEntityId, effectiveAt),
  effectiveAt,
  expectedRevision,
  groupRef: refOf(id),
  reason: REASON,
});

/** One persisted Group row of the owner database. */
interface StoredGroup {
  readonly group: CommerceCustomerGroup;
  readonly legalEntityId: string;
  readonly tenantId: string;
}
/** One staff write or epoch change, kept to publish with its transaction. */
type StaffStep =
  | {
      readonly command: CoreSearchStaffEpochCommandInput;
      readonly kind: 'epoch';
      readonly scope: OperationalScope;
      readonly writerModuleKey: string;
    }
  | {
      readonly input: CoreSearchStaffEntryWriteInput;
      readonly kind: 'write';
      readonly scope: OperationalScope;
      readonly writerModuleKey: string;
    };
/** A row of the owner's rebuild page read, before Core decodes it. */
interface PageRow {
  readonly customer_group_id: string;
  readonly group_json: CommerceCustomerGroup;
  readonly legal_entity_id: string;
  readonly tenant_id: string;
}
interface OpenTransaction {
  readonly changes: Map<string, StoredGroup>;
  readonly corpus: InMemoryCoreSearchStaffCorpus;
  readonly scope: OperationalScope;
  readonly staff: StaffStep[];
}
/** What a test injects into a routine of an open transaction. */
interface Hooks {
  readonly beforeRead?: (routine: string, scope: OperationalScope) => Effect.Effect<void>;
  readonly page?: (rows: readonly PageRow[], scope: OperationalScope) => Effect.Effect<readonly PageRow[]>;
}

/** SQL outcome of each Group domain outcome, as the owner routines answer it. */
const SQL_OUTCOMES = new Map([
  ['archived', 'ARCHIVED'],
  ['archived_correction_forbidden', 'ARCHIVED_CORRECTION_FORBIDDEN'],
  ['created', 'CREATED'],
  ['lifecycle_conflict', 'LIFECYCLE_CONFLICT'],
  ['new_group_required', 'NEW_GROUP_REQUIRED'],
  ['present', 'PRESENT'],
  ['reactivated', 'REACTIVATED'],
  ['revision_conflict', 'REVISION_CONFLICT'],
  ['updated', 'UPDATED'],
]);
interface DomainOutcome {
  readonly _tag: string;
  readonly actualRevision?: number;
  readonly changed?: boolean;
  readonly group?: CommerceCustomerGroup;
}
const groupRow = (outcome: DomainOutcome) => ({
  actual_revision: outcome.group?.revision ?? outcome.actualRevision ?? 0,
  cancelled_count: 0,
  changed: outcome.changed ?? false,
  ended_count: 0,
  group_json: outcome.group ?? null,
  outcome: SQL_OUTCOMES.get(outcome._tag) ?? 'INVALID',
});
const notFoundRow = { actual_revision: 0, changed: false, group_json: null, outcome: 'NOT_FOUND' };

/** The values Core binds to an owner routine after its scope arguments. */
const RoutineValuesSchema = Schema.Array(
  Schema.Union([Schema.String, Schema.Number, Schema.Null, Schema.Record(Schema.String, Schema.Unknown)]),
);
type RoutineValues = typeof RoutineValuesSchema.Type;
/** Attribution of every owner change: the acting principal and the Action invocation. */
const attribution = [Schema.String, Schema.String] as const;
const SourceValues = Schema.Tuple([
  Schema.Literals(['CREATE', 'UPDATE']),
  Schema.Record(Schema.String, Schema.Unknown),
  Schema.String,
  ...attribution,
]);
const CreateValues = Schema.Struct({
  businessCode: Schema.String,
  description: Schema.String,
  meaningKey: CustomerGroupMeaningKeySchema,
  membershipCriteria: Schema.String,
  name: Schema.String,
  purpose: Schema.String,
  reason: Schema.String,
});
const UpdateValues = Schema.Struct({
  description: Schema.String,
  expectedRevision: Schema.Int,
  groupRef: CustomerGroupRefSchema,
  membershipCriteria: Schema.String,
  name: Schema.String,
  purpose: Schema.String,
  reason: Schema.String,
});
const LifecycleValues = Schema.Tuple([
  Schema.String,
  Schema.Int,
  Schema.String,
  Schema.String,
  Schema.String,
  ...attribution,
]);
const PageValues = Schema.Tuple([Schema.OptionFromNullOr(Schema.String), Schema.Int]);

/**
 * The owner database of one test: persisted Groups and the staff corpus, committed together. Its
 * executors only invoke owner routines; no direct table statement exists on them.
 */
const databaseOver = () => {
  const committedGroups = new Map<string, StoredGroup>();
  const committedStaff: StaffStep[] = [];
  const open = new Map<CoreSearchStaffWriterTransaction, OpenTransaction>();
  /** Every executor a staff writer was asked for, in order. */
  const writerExecutors: CoreSearchStaffWriterTransaction[] = [];
  /** Every owner routine outcome, in order, committed or not. */
  const outcomes: string[] = [];
  let hooks: Hooks = {};
  let created = 0;

  const publish = (corpus: InMemoryCoreSearchStaffCorpus, step: StaffStep) =>
    step.kind === 'epoch'
      ? Effect.asVoid(corpus.writer(step.writerModuleKey).changeEpoch(step.command, step.scope))
      : Effect.asVoid(corpus.writer(step.writerModuleKey).write(step.input, step.scope));

  /** Committed Groups overlaid with the transaction's own changes, as one statement reads them. */
  const visible = (state: OpenTransaction): readonly StoredGroup[] =>
    [...new Map([...committedGroups, ...state.changes]).values()]
      .filter((stored) => stored.tenantId === state.scope.tenantId)
      .toSorted((left, right) => (left.group.groupRef.resourceId < right.group.groupRef.resourceId ? -1 : 1));
  /** The Groups the seller scope of the transaction may read (row security). */
  const sellerRows = (state: OpenTransaction) =>
    visible(state).filter(({ legalEntityId }) => legalEntityId === state.scope.legalEntityId);
  const findGroup = (state: OpenTransaction, id: string) =>
    sellerRows(state).find(({ group }) => group.groupRef.resourceId === id)?.group;
  const keep = (state: OpenTransaction, outcome: DomainOutcome) => {
    if (outcome.changed === true && outcome.group !== undefined) {
      state.changes.set(outcome.group.groupRef.resourceId, {
        group: outcome.group,
        legalEntityId: state.scope.legalEntityId ?? '',
        tenantId: state.scope.tenantId,
      });
    }
    outcomes.push(outcome._tag);
    return [groupRow(outcome)];
  };

  const applySource = (state: OpenTransaction, values: RoutineValues) => {
    const [mode, payload, recordedAt] = Schema.decodeUnknownSync(SourceValues)(values);
    if (mode === 'CREATE') {
      created += 1;
      const group = makeCustomerGroup({
        ...Schema.decodeUnknownSync(CreateValues)(payload),
        groupRef: refOf(groupId(`c${String(created)}`)),
        recordedAt,
      });
      return keep(state, { _tag: 'created', changed: true, group });
    }
    const update = Schema.decodeUnknownSync(UpdateValues)(payload);
    const group = findGroup(state, update.groupRef.resourceId);
    return group === undefined ? [notFoundRow] : keep(state, reviseCustomerGroup(group, { ...update, recordedAt }));
  };
  const applyLifecycle = (state: OpenTransaction, values: RoutineValues, archive: boolean) => {
    const [id, expectedRevision, effectiveAt, reason, recordedAt] = Schema.decodeUnknownSync(LifecycleValues)(values);
    const group = findGroup(state, id);
    const input = { effectiveAt, expectedRevision, reason, recordedAt };
    if (group === undefined) {
      return [notFoundRow];
    }
    return keep(state, archive ? archiveCustomerGroup(group, [], input) : reactivateCustomerGroup(group, input));
  };
  const readPage = (state: OpenTransaction, values: RoutineValues): readonly PageRow[] => {
    const [after, limit] = Schema.decodeUnknownSync(PageValues)(values);
    return sellerRows(state)
      .filter(({ group }) => Option.isNone(after) || group.groupRef.resourceId > after.value)
      .slice(0, limit)
      .map((stored) => ({
        customer_group_id: stored.group.groupRef.resourceId,
        group_json: stored.group,
        legal_entity_id: stored.legalEntityId,
        tenant_id: stored.tenantId,
      }));
  };
  const readDetail = (state: OpenTransaction, values: RoutineValues) => {
    const [id] = Schema.decodeUnknownSync(Schema.Tuple([Schema.String]))(values);
    const group = findGroup(state, id);
    return group === undefined ? [notFoundRow] : [groupRow({ _tag: 'present', group })];
  };
  const readSellers = (state: OpenTransaction) =>
    [...new Set(visible(state).map(({ legalEntityId }) => legalEntityId))]
      .toSorted()
      .map((legalEntityId) => ({ legal_entity_id: legalEntityId }));
  const routines = new Map<string, (state: OpenTransaction, values: RoutineValues) => Effect.Effect<readonly object[]>>(
    [
      ['archive_customer_group', (state, values) => Effect.sync(() => applyLifecycle(state, values, true))],
      [
        PAGE_ROUTINE,
        (state, values) => {
          const rows = readPage(state, values);
          return hooks.page === undefined ? Effect.succeed(rows) : hooks.page(rows, state.scope);
        },
      ],
      ['reactivate_customer_group', (state, values) => Effect.sync(() => applyLifecycle(state, values, false))],
      ['read_customer_group', (state, values) => Effect.sync(() => readDetail(state, values))],
      [SELLERS_ROUTINE, (state) => Effect.sync(() => readSellers(state))],
      [SOURCE_ROUTINE, (state, values) => Effect.sync(() => applySource(state, values))],
    ],
  );

  /** The routines of one open transaction, decided on what the transaction reads. */
  const invokeOn =
    (state: OpenTransaction): CoreSearchStaffWriterTransaction['invoke'] =>
    (routine, values) => {
      const run = routines.get(routine.name);
      const decode = Schema.decodeUnknownSync(Schema.Array(routine.resultSchema));
      return run === undefined
        ? Effect.die(`Unexpected owner routine ${routine.name}`)
        : (hooks.beforeRead?.(routine.name, state.scope) ?? Effect.void).pipe(
            Effect.andThen(Effect.suspend(() => run(state, Schema.decodeUnknownSync(RoutineValuesSchema)(values)))),
            Effect.map(decode),
          );
    };
  /** Opens a transaction: a staff corpus holding every committed staff write, and no own change yet. */
  const begin = (scope: OperationalScope) =>
    Effect.gen(function* beginTransaction() {
      const corpus = yield* makeCorpus;
      yield* Effect.forEach(committedStaff, (step) => publish(corpus, step), { discard: true });
      const state: OpenTransaction = { changes: new Map(), corpus, scope, staff: [] };
      const executor: CoreSearchStaffWriterTransaction = {
        invoke: invokeOn(state),
        scope:
          scope.legalEntityId === undefined
            ? { tenantId: scope.tenantId }
            : { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId },
      };
      open.set(executor, state);
      return { executor, state };
    }).pipe(Effect.orDie);
  const close = (executor: CoreSearchStaffWriterTransaction, state: OpenTransaction, commit: boolean) =>
    Effect.sync(() => {
      open.delete(executor);
      if (commit) {
        for (const [id, stored] of state.changes) {
          committedGroups.set(id, stored);
        }
        committedStaff.push(...state.staff);
      }
    });
  /** Runs `work` in one transaction; it commits when `work` succeeds and rolls back otherwise. */
  const transact = <Value, Failure, Requirements>(
    scope: OperationalScope,
    work: (transaction: CoreSearchStaffWriterTransaction) => Effect.Effect<Value, Failure, Requirements>,
  ): Effect.Effect<Value, Failure, Requirements> =>
    begin(scope).pipe(
      Effect.flatMap(({ executor, state }) =>
        work(executor).pipe(
          Effect.tap(() => close(executor, state, true)),
          Effect.tapError(() => close(executor, state, false)),
        ),
      ),
    );

  /** Keeps a staff step the corpus accepted, to publish with its transaction. */
  const record = (state: OpenTransaction, step: StaffStep) =>
    Effect.sync(() => {
      state.staff.push(step);
    });
  /** The Core staff writer of one open transaction, bound by composition to one writer module key. */
  const writerOf = (state: OpenTransaction, writerModuleKey: string): CoreSearchStaffWriterService => ({
    changeEpoch: (command, scope) =>
      state.corpus
        .writer(writerModuleKey)
        .changeEpoch(command, scope)
        .pipe(Effect.tap(() => record(state, { command, kind: 'epoch', scope, writerModuleKey }))),
    write: (input, scope) =>
      state.corpus
        .writer(writerModuleKey)
        .write(input, scope)
        .pipe(Effect.tap(() => record(state, { input, kind: 'write', scope, writerModuleKey }))),
  });
  /** The staff writers of a deployment bound to `writerModuleKey`: only an open executor has a writer. */
  const writers = (writerModuleKey: string = MODULE): CoreSearchStaffWritersService => ({
    forTransaction: (transaction) =>
      Effect.suspend(() => {
        writerExecutors.push(transaction);
        const state = open.get(transaction);
        return state === undefined
          ? Effect.die('A staff writer was asked for an executor that is no open transaction')
          : Effect.succeed(writerOf(state, writerModuleKey));
      }),
  });

  /** The registered Group Action services of one transaction, writing through `writerModuleKey`. */
  const groupServices = (
    transaction: CoreSearchStaffWriterTransaction,
    scope: OperationalScope,
    writerModuleKey: string = MODULE,
  ) =>
    customerGroupWriteServiceFactory(transaction, scope).pipe(
      Effect.provideService(CoreSearchStaffWriters, writers(writerModuleKey)),
    );
  /** One Group change in its own committed (or rolled back) transaction. */
  const change = <Outcome, Failure>(
    scope: OperationalScope,
    run: (services: CustomerGroupPersistence) => Effect.Effect<Outcome, Failure>,
    writerModuleKey: string = MODULE,
  ) => transact(scope, (transaction) => groupServices(transaction, scope, writerModuleKey).pipe(Effect.flatMap(run)));
  /** Reads the owner and the corpus from a fresh transaction, then rolls it back. */
  const inspect = (scope: OperationalScope) =>
    begin(scope).pipe(
      Effect.tap(({ executor, state }) => close(executor, state, false)),
      Effect.map(({ executor, state }) => ({
        detail: (id: string) =>
          customerGroupPersistenceForTransaction(executor, scope)
            .detail({ groupRef: refOf(id), legalEntityId: scope.legalEntityId ?? '', tenantId })
            .pipe(Effect.map(Option.getOrUndefined)),
        find: (query: CoreSearchStructuredPageRequestInput, legalEntityId: string) =>
          state.corpus.queryPage(query, readerOf(legalEntityId), tenantScope).pipe(Effect.map(hitIds)),
        page: (query: CoreSearchStructuredPageRequestInput, legalEntityId: string) =>
          state.corpus.queryPage(query, readerOf(legalEntityId), tenantScope),
      })),
    );
  const rebuild = (pageSize?: number) =>
    rebuildCustomerGroupStaffIndex({ pageSize, scope: tenantScope, transact }).pipe(
      Effect.provideService(CoreSearchStaffWriters, writers()),
    );
  return {
    change,
    committedStaffCount: () => committedStaff.length,
    groupServices,
    inspect,
    outcomes,
    rebuild,
    seed: (group: CommerceCustomerGroup, legalEntityId: string) =>
      committedGroups.set(group.groupRef.resourceId, { group, legalEntityId, tenantId: group.groupRef.tenantId }),
    setHooks: (next: Hooks) => {
      hooks = next;
    },
    transact,
    writerExecutors,
  };
};

/** A fresh owner database. */
const makeDatabase = Effect.sync(databaseOver);

const firstGroup = groupId('c1');

describe('Customer Group staff search index', () => {
  it('maps a Group to the neutral roles with its business code as an exact identifier', () => {
    const group = makeCustomerGroup({ ...definition, groupRef: refOf(firstGroup), recordedAt: CREATED_AT });
    expect(customerGroupStaffIndexEntry(group, sellerA)).toStrictEqual({
      fields: {
        businessCode: [{ grants: { display: true, match: true }, value: DEALERS_CODE }],
        description: { grants: { display: true, match: true }, value: definition.description },
        membershipCriteria: { grants: { display: true, match: true }, value: definition.membershipCriteria },
        name: { grants: { display: true, match: true }, value: DEALERS },
        purpose: { grants: { display: true, match: true }, value: definition.purpose },
      },
      legalEntityId: sellerA,
      listAccess: { recordKey: firstGroup },
      resourceId: firstGroup,
      title: DEALERS,
      version: '1',
    });
  });

  it('indexes the Customer Group unit of the manifest and every Group Action writes through the indexing factory', () => {
    expect(groupRegistrations.map(({ declaration }) => admitCoreSearchStaffUnit(declaration))).toStrictEqual([
      { kind: 'indexed' },
    ]);
    expect(getActionServiceFactory(createCustomerGroupAction)).toBe(customerGroupWriteServiceFactory);
    expect(getActionServiceFactory(updateCustomerGroupAction)).toBe(customerGroupWriteServiceFactory);
    expect(getActionServiceFactory(archiveCustomerGroupAction)).toBe(customerGroupWriteServiceFactory);
    expect(getActionServiceFactory(reactivateCustomerGroupAction)).toBe(customerGroupWriteServiceFactory);
  });

  it('bounds the hit title to 300 UTF-16 units without splitting a surrogate pair', () => {
    const exact = 'a'.repeat(300);
    expect(customerGroupStaffIndexTitle(exact)).toBe(exact);
    expect(customerGroupStaffIndexTitle(`${exact}b`)).toBe(exact);
    const straddling = `${'a'.repeat(299)}\u{1F600}${'b'.repeat(199)}`;
    expect(straddling).toHaveLength(500);
    expect(customerGroupStaffIndexTitle(straddling)).toBe('a'.repeat(299));
    const fitting = `${'a'.repeat(298)}\u{1F600}${'b'.repeat(200)}`;
    expect(customerGroupStaffIndexTitle(fitting)).toBe(`${'a'.repeat(298)}\u{1F600}`);
  });

  it.effect('creates, renames, archives and reactivates a Group with its entry in the same commits', () =>
    Effect.gen(function* lifecycle() {
      const database = yield* makeDatabase;
      expect(yield* database.rebuild()).toStrictEqual({ servingEpoch: '1' });
      const scope = sellerScope(sellerA);

      const executors: CoreSearchStaffWriterTransaction[] = [];
      yield* database.transact(scope, (transaction) => {
        executors.push(transaction);
        return database
          .groupServices(transaction, scope)
          .pipe(Effect.flatMap((services) => services.create(createCommand(sellerA))));
      });
      // The writer of the change is the one of the executor the owner change ran on.
      expect(database.writerExecutors.at(-1)).toBe(executors[0]);
      const afterCreate = yield* database.inspect(scope);
      expect((yield* afterCreate.detail(firstGroup))?.revision).toBe(1);
      expect(yield* afterCreate.find(textQuery('dealers'), sellerA)).toStrictEqual([firstGroup]);
      expect(yield* afterCreate.find(codeQuery(DEALERS_CODE), sellerA)).toStrictEqual([firstGroup]);
      expect(yield* afterCreate.find(textQuery('agreement'), sellerA)).toStrictEqual([firstGroup]);
      // Only callers of the owning seller see it.
      expect(yield* afterCreate.find(textQuery('dealers'), sellerB)).toStrictEqual([]);

      yield* database.change(scope, (services) => services.update(renameCommand(sellerA, firstGroup, 1)));
      const afterRename = yield* database.inspect(scope);
      expect((yield* afterRename.detail(firstGroup))?.currentDefinition.name).toBe(PARTNERS);
      expect(yield* afterRename.find(textQuery('wholesale'), sellerA)).toStrictEqual([firstGroup]);
      expect(yield* afterRename.find(textQuery('dealers'), sellerA)).toStrictEqual([]);
      const [renamed] = (yield* afterRename.page(textQuery('wholesale'), sellerA)).hits;
      expect(renamed?.document.title).toBe(PARTNERS);

      yield* database.change(scope, (services) =>
        services.archive(lifecycleCommand(sellerA, firstGroup, 2, ARCHIVED_AT)),
      );
      const afterArchive = yield* database.inspect(scope);
      expect((yield* afterArchive.detail(firstGroup))?.currentState).toBe('ARCHIVED');
      expect(yield* afterArchive.find(textQuery('wholesale'), sellerA)).toStrictEqual([]);
      expect(yield* afterArchive.find(codeQuery(DEALERS_CODE), sellerA)).toStrictEqual([]);

      yield* database.change(scope, (services) =>
        services.reactivate(lifecycleCommand(sellerA, firstGroup, 3, REACTIVATED_AT)),
      );
      const afterReactivation = yield* database.inspect(scope);
      expect((yield* afterReactivation.detail(firstGroup))?.currentState).toBe(ACTIVE);
      expect(yield* afterReactivation.find(textQuery('wholesale'), sellerA)).toStrictEqual([firstGroup]);
      expect(yield* afterReactivation.find(textQuery('wholesale'), sellerB)).toStrictEqual([]);
    }),
  );

  it.effect('a staff refusal after a real owner change rolls back the Group and its entry', () =>
    Effect.gen(function* refusal() {
      const database = yield* makeDatabase;
      yield* database.rebuild();
      const scope = sellerScope(sellerA);
      yield* database.change(scope, (services) => services.create(createCommand(sellerA)));

      // Composition bound the writer to another module: Core refuses the write after the owner changed the Group.
      const failure = yield* Effect.flip(
        database.change(scope, (services) => services.update(renameCommand(sellerA, firstGroup, 1)), 'commerce.order'),
      );

      expect(failure).toBeInstanceOf(CustomerGroupPersistenceUnavailable);
      expect(database.outcomes.at(-1)).toBe('updated');
      const after = yield* database.inspect(scope);
      expect((yield* after.detail(firstGroup))?.currentDefinition.name).toBe(DEALERS);
      expect((yield* after.detail(firstGroup))?.revision).toBe(1);
      expect(yield* after.find(textQuery('dealers'), sellerA)).toStrictEqual([firstGroup]);
      expect(yield* after.find(textQuery('wholesale'), sellerA)).toStrictEqual([]);
    }),
  );

  it.effect('a later failure after both writes rolls back the Group and its entry together', () =>
    Effect.gen(function* laterRollback() {
      const database = yield* makeDatabase;
      yield* database.rebuild();
      const scope = sellerScope(sellerA);
      const staffBefore = database.committedStaffCount();
      const later = new CustomerGroupPersistenceUnavailable({
        code: 'customer_group_persistence_unavailable',
        reason: 'A later step of the Action failed',
      });

      const failure = yield* Effect.flip(
        database.change(scope, (services) =>
          services.create(createCommand(sellerA)).pipe(Effect.andThen(Effect.fail(later))),
        ),
      );

      expect(failure).toBe(later);
      expect(database.outcomes).toStrictEqual(['created']);
      // The rebuild asked for the writer of its begin and flip; the create asked for the one of its own executor.
      expect(database.writerExecutors).toHaveLength(3);
      expect(database.committedStaffCount()).toBe(staffBefore);
      const after = yield* database.inspect(scope);
      expect(yield* after.detail(firstGroup)).toBeUndefined();
      expect(yield* after.find(textQuery('dealers'), sellerA)).toStrictEqual([]);
    }),
  );

  it.effect('a denied or unchanged Group change commits without any staff write', () =>
    Effect.gen(function* noWrite() {
      const database = yield* makeDatabase;
      yield* database.rebuild();
      const scope = sellerScope(sellerA);
      yield* database.change(scope, (services) => services.create(createCommand(sellerA)));
      const staffBefore = database.committedStaffCount();

      const conflict = yield* database.change(scope, (services) =>
        services.update(renameCommand(sellerA, firstGroup, 7)),
      );
      const unchanged = yield* database.change(scope, (services) =>
        services.update(renameCommand(sellerA, firstGroup, 1, DEALERS)),
      );

      expect(
        Match.value(conflict).pipe(
          Match.tag('revision_conflict', ({ actualRevision }) => actualRevision),
          Match.orElse(() => 0),
        ),
      ).toBe(1);
      expect(
        Match.value(unchanged).pipe(
          Match.tag('updated', ({ changed }) => changed),
          Match.orElse(() => true),
        ),
      ).toBe(false);
      expect(database.committedStaffCount()).toBe(staffBefore);
      const after = yield* database.inspect(scope);
      expect(yield* after.find(textQuery('dealers'), sellerA)).toStrictEqual([firstGroup]);
    }),
  );

  it.effect('a 500-unit name is matched whole, shown bounded, and live and backfill write one entry', () =>
    Effect.gen(function* longName() {
      const database = yield* makeDatabase;
      yield* database.rebuild();
      const scope = sellerScope(sellerA);
      const name = `Dealers${' x'.repeat(146)}\u{1F600} tail${' y'.repeat(97)}`;
      expect(name).toHaveLength(500);
      // The live create commits after the rebuild opened its epoch and before it reads the owner,
      // so the backfill meets the live entry of the same revision in the building epoch.
      database.setHooks({
        beforeRead: (routine) =>
          routine === SELLERS_ROUTINE
            ? database
                .change(scope, (services) => services.create(createCommand(sellerA, name)))
                .pipe(Effect.orDie, Effect.asVoid)
            : Effect.void,
      });

      expect(yield* database.rebuild()).toStrictEqual({ servingEpoch: '2' });

      const after = yield* database.inspect(scope);
      expect((yield* after.detail(firstGroup))?.currentDefinition.name).toBe(name);
      // The whole name is matched, including the text after the bounded hit title.
      expect(yield* after.find(textQuery('tail'), sellerA)).toStrictEqual([firstGroup]);
      const [hit] = (yield* after.page(textQuery('dealers'), sellerA)).hits;
      expect(hit?.document.ref.resourceId).toBe(firstGroup);
      expect(hit?.document.title).toBe(name.slice(0, 299));
    }),
  );

  it.effect('bootstraps from persisted Groups of two sellers page by page and lets a live archive win', () =>
    Effect.gen(function* bootstrap() {
      const database = yield* makeDatabase;
      const a1 = groupId('a1');
      const a2 = groupId('a2');
      const a3 = groupId('a3');
      const a4 = groupId('a4');
      const b1 = groupId('b1');
      const b2 = groupId('b2');
      database.seed(persistedGroup(a1, DEALERS, 'DEALERS'), sellerA);
      database.seed(persistedGroup(a2, 'Retailers', 'RETAILERS'), sellerA);
      database.seed(persistedGroup(a3, 'Distributors', 'DISTRIBUTORS'), sellerA);
      const retired = archivedGroup(persistedGroup(a4, 'Retired dealers', 'RETIRED'));
      expect(retired.currentState).toBe('ARCHIVED');
      database.seed(retired, sellerA);
      database.seed(persistedGroup(b1, 'Installers', 'INSTALLERS'), sellerB);
      database.seed(persistedGroup(b2, 'Integrators', 'INTEGRATORS'), sellerB);
      const pages: string[] = [];
      // While the first page of seller A is backfilled, A1 is archived in its own committed transaction.
      database.setHooks({
        page: (rows, scope) => {
          pages.push(`${scope.legalEntityId ?? ''}:${String(rows.length)}`);
          return rows.some(({ customer_group_id: id }) => id === a1)
            ? database
                .change(sellerScope(sellerA), (services) =>
                  services.archive(lifecycleCommand(sellerA, a1, 1, ARCHIVED_AT)),
                )
                .pipe(Effect.orDie, Effect.as(rows))
            : Effect.succeed(rows);
        },
      });

      expect(yield* database.rebuild(2)).toStrictEqual({ servingEpoch: '1' });

      expect(pages).toStrictEqual([`${sellerA}:2`, `${sellerA}:2`, `${sellerA}:0`, `${sellerB}:2`, `${sellerB}:0`]);
      const atA = yield* database.inspect(sellerScope(sellerA));
      expect((yield* atA.detail(a1))?.currentState).toBe('ARCHIVED');
      expect(yield* atA.find(textQuery('dealers'), sellerA)).toStrictEqual([]);
      expect(yield* atA.find(textQuery('retailers'), sellerA)).toStrictEqual([a2]);
      expect(yield* atA.find(textQuery('distributors'), sellerA)).toStrictEqual([a3]);
      expect(yield* atA.find(codeQuery('RETIRED'), sellerA)).toStrictEqual([]);
      expect(yield* atA.find(textQuery('installers'), sellerA)).toStrictEqual([]);
      expect(yield* atA.find(textQuery('installers'), sellerB)).toStrictEqual([b1]);
      expect(yield* atA.find(codeQuery('INTEGRATORS'), sellerB)).toStrictEqual([b2]);
    }),
  );

  it.effect('a page row of another tenant or seller fails the rebuild before it writes, and nothing flips', () =>
    Effect.forEach(
      [
        // An archived Group of another Tenant behind a valid row of the seller.
        {
          group: archivedGroup(persistedGroup(groupId('f1'), 'Foreign dealers', 'FOREIGN', foreignTenantId)),
          seller: sellerA,
        },
        // An active Group of another seller of the Tenant.
        { group: persistedGroup(groupId('f2'), 'Foreign dealers', 'FOREIGN'), seller: sellerB },
      ],
      (foreign) =>
        Effect.gen(function* foreignRow() {
          const database = yield* makeDatabase;
          yield* database.rebuild();
          const scope = sellerScope(sellerA);
          yield* database.change(scope, (services) => services.create(createCommand(sellerA)));
          // Persisted but not indexed: it appears only once a rebuild serves its epoch.
          database.seed(persistedGroup(groupId('a9'), 'Retailers', 'RETAILERS'), sellerA);
          const staffBefore = database.committedStaffCount();
          database.setHooks({
            page: (rows) =>
              Effect.succeed([
                ...rows,
                {
                  customer_group_id: foreign.group.groupRef.resourceId,
                  group_json: foreign.group,
                  legal_entity_id: foreign.seller,
                  tenant_id: foreign.group.groupRef.tenantId,
                },
              ]),
          });

          const failure = yield* Effect.flip(database.rebuild());

          expect(failure).toBeInstanceOf(CustomerGroupPersistenceUnavailable);
          // Only the committed begin of the abandoned rebuild was published; no backfill and no flip.
          expect(database.committedStaffCount()).toBe(staffBefore + 1);
          const after = yield* database.inspect(scope);
          expect(yield* after.find(textQuery('dealers'), sellerA)).toStrictEqual([firstGroup]);
          expect(yield* after.find(textQuery('retailers'), sellerA)).toStrictEqual([]);
          expect(yield* after.find(textQuery('foreign'), sellerA)).toStrictEqual([]);
          expect(yield* after.find(textQuery('foreign'), sellerB)).toStrictEqual([]);
        }),
      { discard: true },
    ),
  );
});
