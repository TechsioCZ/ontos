import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import type { OperationalScope } from '@app/core-runtime/operations/context';
import {
  admitCoreSearchStaffUnit,
  CoreSearchStaffUnitSchema,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochCommandInput,
  CoreSearchStaffWritersService,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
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
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type { PaymentTermDefinition } from '../../shared/domain/payment-term.ts';
import { AcceptPaymentTermSourceStatementPayloadSchema } from '../../shared/domain/payment-term-source.ts';
import type { AcceptPaymentTermSourceStatementPayload } from '../../shared/domain/payment-term-source.ts';
import { paymentTermCatalogRootResourceDescriptor } from '../../shared/resources/payment-term-catalog-root.ts';
import { paymentTermResourceDescriptor } from '../../shared/resources/payment-term.ts';
import type { PaymentTermRef } from '../../shared/resources/payment-term.ts';
import { acceptPaymentTermSourceStatementAction } from '../../src/actions/accept-payment-term-source-statement.action.ts';
import { correctPaymentTermAction } from '../../src/actions/correct-payment-term.action.ts';
import { createPaymentTermAction } from '../../src/actions/create-payment-term.action.ts';
import { paymentTermHistoryRead } from '../../src/api/payment-term-history.read.ts';
import {
  paymentTermCatalogIndexedPersistenceForScope,
  paymentTermSourceIndexedPersistenceForScope,
  paymentTermStaffIndexUnit,
  paymentTermStaffIndexWrite,
  rebuildPaymentTermStaffIndex,
} from '../../src/search/payment-term-staff-index.ts';
import { paymentTermCatalogManifest } from '../../vertical.manifest.ts';
import { paymentTermCatalogRegistration } from '../../vertical.registration.ts';

/*
 * OntOS Search adoption of the Payment Term Catalog (F-3, F-4, F-8), proven on both sides of a
 * commit. The owner database below keeps the Payment Terms and the staff corpus as one committed
 * state: a transaction reads committed terms plus its own changes, its staff writes run on Core's
 * in-memory staff corpus rebuilt from every committed staff write, and only a successful
 * transaction publishes its term changes and its staff writes together. Every change runs through
 * the registered Action service factory, and the staff writer is the one of the very executor the
 * owner change ran on.
 */

const moduleId = 'payment.term-catalog';
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityA = '88888888-8888-4888-8888-888888888888';
const legalEntityB = '99999999-9999-4999-8999-999999999999';
const staffConsumer = 'ontos-search';
const historyDeclaration = 'payment.term-catalog.payment-term.read-history';
const compositionRevision = 'a'.repeat(64);
const NET_30 = 'Net 30';
const NET_30_CODE = 'NET_30';
const NET_30_DESCRIPTION = 'Due thirty days after invoice issue.';
const CREATE_ROUTINE = 'create_term';
const CORRECT_ROUTINE = 'correct_term';
const ACCEPT_ROUTINE = 'accept_source_statement';
const PAGE_ROUTINE = 'staff_index_page';

const catalogRootUnit = {
  moduleId,
  resourceType: paymentTermCatalogRootResourceDescriptor.key,
  writerModuleKey: moduleId,
} as const;

/** The staff search registrations, read strictly as the manifest wire shape declares one unit. */
const StaffSearchRegistrationsSchema = Schema.Array(
  Schema.Struct({
    declaration: Schema.Struct({
      dimensions: Schema.Array(Schema.String),
      exactLookup: Schema.Boolean,
      fieldGrantsInexpressible: Schema.Boolean,
      legalEntityScope: Schema.Literals(['forbidden', 'optional', 'required']),
      searchable: Schema.Boolean,
    }),
    fields: Schema.Struct({
      body: Schema.Array(Schema.String),
      identifiers: Schema.Array(Schema.String),
      secondary: Schema.Array(Schema.String),
      title: Schema.String,
    }),
    unit: CoreSearchStaffUnitSchema,
  }),
);
/** The registration slot as the installed module contract carries it; every other key belongs to the manifest. */
const contractRegistrations = Schema.decodeUnknownSync(Schema.Struct({ staffSearch: Schema.Unknown }))(
  paymentTermCatalogManifest.publicSurface,
).staffSearch;
const registrations = Schema.decodeUnknownSync(StaffSearchRegistrationsSchema, { onExcessProperty: 'error' })(
  contractRegistrations,
);

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '44444444-4444-4444-8444-444444444441',
  authContextRef: 'better-auth-session:payment-term-staff-search-test',
  authMethod: 'session',
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId,
});
const correlationId = 'payment-term-staff-search-test';
/** The scope of a Payment Term Action in one Legal Entity. */
const sellerScope = (legalEntityId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({ ...principal, legalEntityId }),
  correlationId,
});
/** A rebuild of the unit affects every Legal Entity and runs tenant-wide. */
const tenantScope: OperationalScope = { ...principal, correlationId };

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
  consumer: staffConsumer,
  consumerScope: 'staff-corpus',
  tenantId,
} as const;
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeInput);
const binding = {
  fingerprint: profileFingerprint,
  lexicalScope,
  profile,
  slicePin: coreSearchStableJson(lexicalScope),
};
const corpusUnit = {
  moduleId: staffConsumer,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: staffConsumer },
  resourceType: 'ontos-search.entry',
  tenantId,
} as const;
const makeCorpus = makeInMemoryCoreSearchStaffCorpus({
  binding,
  corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusUnit),
  units: registrations.map(({ declaration, unit }) => ({ declaration, unit })),
});

/** A staff caller who may read every Payment Term of one Legal Entity. */
const readerOf = (legalEntityId: string): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [legalEntityId],
      predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
      tenantWide: false,
      unit: paymentTermStaffIndexUnit,
    },
  ],
});

const pageRequest = (
  overrides: Partial<CoreSearchStructuredPageRequestInput>,
): CoreSearchStructuredPageRequestInput => ({
  binding: 'payment-term-staff-index-test',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusUnit,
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
const everyTerm = pageRequest({});
const hitIds = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

const termId = (suffix: string) => `22222222-2222-4222-8222-${suffix.padStart(12, '0')}`;
const revisionId = (term: string, revision: number) =>
  `${term.slice(0, 24)}${String(revision).padStart(12, '0')}`.replace(/^2/u, '5');
const paymentTermRef = (resourceId: string): PaymentTermRef => ({
  moduleId,
  resourceId,
  resourceType: paymentTermResourceDescriptor.key,
  tenantId,
});
const provenance = {
  actionInvocationId: '55555555-5555-4555-8555-555555555551',
  actorPrincipalId: principal.principalId,
  at: '2026-09-09T10:00:00.000Z',
  reason: 'Catalog governance',
} as const;
const net30Semantics = {
  calculationRuleVersion: 2,
  calendarRule: 'CALENDAR_DAYS',
  days: 30,
  dueDateAnchor: 'INVOICE_ISSUE_DATE',
  kind: 'NET_DAYS',
} as const;

/** One Payment Term definition at a metadata revision, as the owner routines return it. */
const termDefinition = (input: {
  readonly code: string;
  readonly description: string;
  readonly id: string;
  readonly name: string;
  readonly revision: number;
}): PaymentTermDefinition => ({
  code: input.code,
  compatibilityId: 'net_days.invoice_issue_date.calendar_days.v2',
  created: provenance,
  definitionRevisionId: revisionId(input.id, input.revision),
  description: input.description,
  lifecycle: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null, state: 'ACTIVE' },
  metadataRevision: input.revision,
  name: input.name,
  paymentTermRef: paymentTermRef(input.id),
  retired: null,
  semanticFingerprint: 'a'.repeat(64),
  semanticRevisionId: '66666666-6666-4666-8666-666666666666',
  semantics: net30Semantics,
  updated: provenance,
});
const currentTerm = termDefinition({
  code: NET_30_CODE,
  description: NET_30_DESCRIPTION,
  id: termId('1'),
  name: NET_30,
  revision: 1,
});

/* The owner database ---------------------------------------------------------------------------- */

interface StoredTerm {
  readonly definition: PaymentTermDefinition;
  readonly legalEntityId: string;
}
type StaffStep =
  | { readonly command: CoreSearchStaffEpochCommandInput; readonly kind: 'epoch'; readonly scope: OperationalScope }
  | { readonly input: CoreSearchStaffEntryWriteInput; readonly kind: 'write'; readonly scope: OperationalScope };
interface OpenTransaction {
  readonly changes: Map<string, StoredTerm>;
  readonly corpus: InMemoryCoreSearchStaffCorpus;
  readonly legalEntityId: string | undefined;
  readonly staff: StaffStep[];
}

/** A Payment Term id as the owner routines receive it. */
const TermIdSchema = Schema.String.pipe(Schema.brand('PaymentTermId'));
const CreateInputSchema = Schema.Struct({
  businessCode: Schema.String,
  displayName: Schema.String,
  explanation: Schema.String,
});
const CorrectInputSchema = Schema.Struct({
  displayName: Schema.String,
  expectedMetadataRevision: Schema.Number,
  explanation: Schema.String,
  paymentTermId: TermIdSchema,
});
const PageValuesSchema = Schema.Tuple([Schema.OptionFromNullOr(TermIdSchema), Schema.Number]);
/** The routine values of one call, after its scope parameters. */
const RoutineValuesSchema = Schema.Array(Schema.Unknown);
type RoutineValues = typeof RoutineValuesSchema.Type;
/** The one JSON input of a mutation routine. */
const inputOf = (values: RoutineValues) => values[0];
type RoutineHandler = (state: OpenTransaction, values: RoutineValues) => readonly object[];

const publish = (corpus: InMemoryCoreSearchStaffCorpus, step: StaffStep) =>
  step.kind === 'epoch'
    ? Effect.asVoid(corpus.writer(moduleId).changeEpoch(step.command, step.scope))
    : Effect.asVoid(corpus.writer(moduleId).write(step.input, step.scope));

const byTermId = (left: StoredTerm, right: StoredTerm) =>
  left.definition.paymentTermRef.resourceId.localeCompare(right.definition.paymentTermRef.resourceId);

const makeDatabase = () => {
  const committedTerms = new Map<string, StoredTerm>();
  const committedStaff: StaffStep[] = [];
  const open = new Map<CoreSearchStaffWriterTransaction, OpenTransaction>();
  let created = 0;

  const visible = (state: OpenTransaction): readonly StoredTerm[] =>
    [...new Map([...committedTerms, ...state.changes]).values()].filter(
      (stored) => state.legalEntityId === undefined || stored.legalEntityId === state.legalEntityId,
    );
  const storedTerm = (state: OpenTransaction, id: string) =>
    visible(state).find(({ definition }) => definition.paymentTermRef.resourceId === id);
  const createTerm = (state: OpenTransaction, code: string, name: string, description: string) => {
    const legalEntityId = state.legalEntityId ?? '';
    const existing = visible(state).find(({ definition }) => definition.code === code);
    if (existing !== undefined) {
      return { _tag: 'business_code_conflict', existingPaymentTermId: existing.definition.paymentTermRef.resourceId };
    }
    created += 1;
    const definition = termDefinition({ code, description, id: termId(`c${String(created)}`), name, revision: 1 });
    state.changes.set(definition.paymentTermRef.resourceId, { definition, legalEntityId });
    return { _tag: 'created', definition };
  };
  const correctTerm: RoutineHandler = (state, values) => {
    const input = Schema.decodeUnknownSync(CorrectInputSchema)(inputOf(values));
    const stored = storedTerm(state, input.paymentTermId);
    if (stored === undefined) {
      return [{ payload: { _tag: 'not_found' } }];
    }
    const { definition } = stored;
    if (definition.metadataRevision !== input.expectedMetadataRevision) {
      return [{ payload: { _tag: 'revision_conflict', actualMetadataRevision: definition.metadataRevision } }];
    }
    const revision = definition.metadataRevision + 1;
    const corrected: PaymentTermDefinition = {
      ...definition,
      definitionRevisionId: revisionId(input.paymentTermId, revision),
      description: input.explanation,
      metadataRevision: revision,
      name: input.displayName,
    };
    state.changes.set(input.paymentTermId, { ...stored, definition: corrected });
    return [{ payload: { _tag: 'corrected', definition: corrected } }];
  };
  /** Accepts a statement: a CREATE mapping creates a canonical term, an EXISTING one names a stored term. */
  const acceptStatement: RoutineHandler = (state, values) => {
    const input = Schema.decodeUnknownSync(AcceptPaymentTermSourceStatementPayloadSchema)(inputOf(values));
    const { mapping } = input;
    const outcome =
      mapping.kind === 'CREATE'
        ? createTerm(state, mapping.code, mapping.name, mapping.description)
        : { _tag: 'existing', definition: storedTerm(state, mapping.paymentTermId)?.definition };
    const result = {
      _tag: 'ACCEPTED',
      authorityRevision: 1,
      definition: 'definition' in outcome ? outcome.definition : undefined,
      receivedAt: '2026-09-09T10:00:00.000Z',
      sourceRevision: input.sourceRevision,
      sourceStatementId: input.sourceStatementId,
    };
    return [{ payload: { canonicalCreated: mapping.kind === 'CREATE', changed: true, result } }];
  };
  const readPage: RoutineHandler = (state, values) => {
    const [after, limit] = Schema.decodeUnknownSync(PageValuesSchema)(values);
    return visible(state)
      .filter(({ definition }) => Option.isNone(after) || definition.paymentTermRef.resourceId > after.value)
      .toSorted(byTermId)
      .slice(0, limit)
      .map(({ definition, legalEntityId }) => ({ legal_entity_id: legalEntityId, payload: definition }));
  };
  const routines = new Map<string, RoutineHandler>([
    [
      CREATE_ROUTINE,
      (state, values) => {
        const input = Schema.decodeUnknownSync(CreateInputSchema)(inputOf(values));
        return [{ payload: createTerm(state, input.businessCode, input.displayName, input.explanation) }];
      },
    ],
    [CORRECT_ROUTINE, correctTerm],
    [ACCEPT_ROUTINE, acceptStatement],
    [PAGE_ROUTINE, readPage],
  ]);

  /** The owner routines of one open transaction, decided on what the transaction reads. */
  const invokeOn =
    (state: OpenTransaction): CoreSearchStaffWriterTransaction['invoke'] =>
    (routine, values) => {
      const run = routines.get(routine.name);
      const decode = Schema.decodeUnknownSync(Schema.Array(routine.resultSchema));
      const routineValues = Schema.decodeUnknownSync(RoutineValuesSchema)(values);
      return run === undefined
        ? Effect.die(`Unexpected owner routine ${routine.name}`)
        : Effect.sync(() => decode(run(state, routineValues)));
    };
  /** Opens a transaction: a staff corpus holding every committed staff write, and no own change yet. */
  const begin = (scope: OperationalScope) =>
    Effect.gen(function* beginTransaction() {
      const corpus = yield* makeCorpus;
      yield* Effect.forEach(committedStaff, (step) => publish(corpus, step), { discard: true });
      const state: OpenTransaction = { changes: new Map(), corpus, legalEntityId: scope.legalEntityId, staff: [] };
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
          committedTerms.set(id, stored);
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
  /** The Core staff writer of one open transaction, bound by composition to the module's writer key. */
  const writerOf = (state: OpenTransaction): CoreSearchStaffWriterService => {
    /** Keeps a staff step the corpus accepted, to publish with its transaction. */
    const record = (step: StaffStep) =>
      Effect.sync(() => {
        state.staff.push(step);
      });
    return {
      changeEpoch: (command, scope) =>
        state.corpus
          .writer(moduleId)
          .changeEpoch(command, scope)
          .pipe(Effect.tap(() => record({ command, kind: 'epoch', scope }))),
      write: (input, scope) =>
        state.corpus
          .writer(moduleId)
          .write(input, scope)
          .pipe(Effect.tap(() => record({ input, kind: 'write', scope }))),
    };
  };
  /** The staff writers of the deployment: only an open executor has a writer. */
  const writers: CoreSearchStaffWritersService = {
    forTransaction: (transaction) =>
      Effect.suspend(() => {
        const state = open.get(transaction);
        return state === undefined
          ? Effect.die('A staff writer was asked for an executor that is no open transaction')
          : Effect.succeed(writerOf(state));
      }),
  };
  /** A tenant Core has not provisioned: no staff writer for any transaction. */
  const unprovisioned: CoreSearchStaffWritersService = {
    forTransaction: () =>
      Effect.fail(
        new CoreSearchStaffNotProvisioned({
          code: 'core_search_staff_not_provisioned',
          reason: 'Core Search staff corpus has not provisioned this tenant',
        }),
      ),
  };

  /** The registered Payment Term services of one Action transaction. */
  const catalog = (transaction: CoreSearchStaffWriterTransaction, scope: OperationalScope, staff = writers) =>
    paymentTermCatalogIndexedPersistenceForScope(transaction, scope).pipe(
      Effect.provideService(CoreSearchStaffWriters, staff),
    );
  const source = (transaction: CoreSearchStaffWriterTransaction, scope: OperationalScope) =>
    paymentTermSourceIndexedPersistenceForScope(transaction, scope).pipe(
      Effect.provideService(CoreSearchStaffWriters, writers),
    );
  /** Reads the corpus from a fresh transaction as a caller authorized in `legalEntityId`. */
  const search = (query: CoreSearchStructuredPageRequestInput, legalEntityId: string) =>
    begin(tenantScope).pipe(
      Effect.tap(({ executor, state }) => close(executor, state, false)),
      Effect.flatMap(({ state }) => state.corpus.queryPage(query, readerOf(legalEntityId), tenantScope)),
      Effect.map(hitIds),
    );
  const rebuild = (pageSize?: number, scope: OperationalScope = tenantScope) =>
    rebuildPaymentTermStaffIndex<never>({ pageSize, scope, transact }).pipe(
      Effect.provideService(CoreSearchStaffWriters, writers),
    );
  return {
    catalog,
    committedStaffCount: () => committedStaff.length,
    committedTerm: (id: string) => committedTerms.get(id),
    rebuild,
    search,
    seed: (definition: PaymentTermDefinition, legalEntityId: string) =>
      committedTerms.set(definition.paymentTermRef.resourceId, { definition, legalEntityId }),
    source,
    transact,
    unprovisioned,
  };
};

const createInput = (code: string, name: string, description: string) => ({
  actingPrincipalId: principal.principalId,
  actionInvocationId: '77777777-7777-4777-8777-777777777771',
  activeFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
  businessCode: code,
  compatibilityKey: 'net_days.invoice_issue_date.calendar_days.v2',
  displayName: name,
  explanation: description,
  reason: 'Catalog governance',
  semantics: net30Semantics,
});
const acceptInput = (
  mapping: AcceptPaymentTermSourceStatementPayload['mapping'],
  sourceStatementId: string,
): AcceptPaymentTermSourceStatementPayload & {
  readonly actingPrincipalId: string;
  readonly actionInvocationId: string;
} => ({
  actingPrincipalId: principal.principalId,
  actionInvocationId: '77777777-7777-4777-8777-777777777772',
  businessObservedAt: '2026-09-09T10:00:00.000Z',
  externalBusinessSystemId: 'erp',
  integrationRoute: 'terms',
  mapping,
  namespace: 'payment-terms',
  reason: 'Source statement',
  semantics: net30Semantics,
  sourceCode: 'N30',
  sourceRecordId: 'term-1',
  sourceRevision: 1,
  sourceStatementId,
});

/** A database whose unit serves an empty first epoch, as after the owner's first rebuild. */
const servingDatabase = Effect.gen(function* servingDatabase() {
  const database = makeDatabase();
  yield* database.rebuild();
  return database;
});

/** Creates one term in its own committed transaction and answers its id. */
const createTerm = (
  database: ReturnType<typeof makeDatabase>,
  legalEntityId: string,
  code: string,
  name: string,
  description: string,
) =>
  database.transact(sellerScope(legalEntityId), (transaction) =>
    database.catalog(transaction, sellerScope(legalEntityId)).pipe(
      Effect.flatMap((services) => services.create(createInput(code, name, description))),
      Effect.map((outcome) =>
        Predicate.isTagged(outcome, 'created') ? outcome.definition.paymentTermRef.resourceId : '',
      ),
    ),
  );

describe('Payment Term Catalog OntOS Search adoption', () => {
  it('registers every declared resource type once: the Payment Term indexed in its Legal Entity, the root nothing to search', () => {
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toEqual(
      paymentTermCatalogManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted(),
    );
    expect(registrations.map(({ unit }) => unit)).toEqual([paymentTermStaffIndexUnit, catalogRootUnit]);
    expect(registrations.map(({ declaration }) => declaration.legalEntityScope)).toEqual(['required', 'required']);
    expect(registrations[0]?.fields).toEqual({
      body: ['description'],
      identifiers: ['code'],
      secondary: [],
      title: 'name',
    });
    expect(registrations.map(({ declaration }) => admitCoreSearchStaffUnit(declaration))).toEqual([
      { kind: 'indexed' },
      { kind: 'nothing-to-search' },
    ]);
    // The company scope of the unit is the one of the owner's Payment Term reads.
    expect(paymentTermHistoryRead.descriptor.legalEntityScope).toBe('required');
  });

  it('writes through the indexing service factory in every Action that creates or changes an indexed field', () => {
    expect(getActionServiceFactory(createPaymentTermAction)).toBe(paymentTermCatalogIndexedPersistenceForScope);
    expect(getActionServiceFactory(correctPaymentTermAction)).toBe(paymentTermCatalogIndexedPersistenceForScope);
    expect(getActionServiceFactory(acceptPaymentTermSourceStatementAction)).toBe(
      paymentTermSourceIndexedPersistenceForScope,
    );
  });

  it('maps a term to the neutral roles: name as title, business code as exact code, description as body', () => {
    const { resourceId } = currentTerm.paymentTermRef;
    const grants = { display: true, match: true };
    expect(paymentTermStaffIndexWrite(currentTerm, legalEntityA)).toStrictEqual({
      columns: {
        legalEntityId: legalEntityA,
        listAccess: { recordKey: resourceId, teamIds: [] },
        unit: paymentTermStaffIndexUnit,
      },
      kind: 'upsert',
      resourceId,
      sourceRevision: currentTerm.definitionRevisionId,
      structured: {
        codes: [
          {
            kind: 'code',
            source: { fact: 'code', grants, revision: '1' },
            state: 'current',
            target: resourceId,
            value: NET_30_CODE,
          },
        ],
        facets: [],
        fields: [
          { role: 'title', source: { fact: 'name', grants, revision: '1' }, text: NET_30 },
          { role: 'body', source: { fact: 'description', grants, revision: '1' }, text: NET_30_DESCRIPTION },
        ],
        members: [],
        metrics: [],
      },
      title: NET_30,
      version: '1',
    });
  });

  it.effect('makes a created term findable in its Legal Entity in the commit that creates it, and nowhere else', () =>
    Effect.gen(function* createdTerm() {
      const database = yield* servingDatabase;
      const id = yield* createTerm(database, legalEntityA, NET_30_CODE, NET_30, NET_30_DESCRIPTION);
      expect(yield* database.search(textQuery('Net'), legalEntityA)).toEqual([id]);
      expect(yield* database.search(codeQuery(NET_30_CODE), legalEntityA)).toEqual([id]);
      expect(yield* database.search(textQuery('thirty'), legalEntityA)).toEqual([id]);
      expect(yield* database.search(everyTerm, legalEntityB)).toEqual([]);
    }),
  );

  it.effect('replaces the entry when a term is corrected, so its old name no longer finds it', () =>
    Effect.gen(function* correctedTerm() {
      const database = yield* servingDatabase;
      const id = yield* createTerm(database, legalEntityA, NET_30_CODE, NET_30, NET_30_DESCRIPTION);
      const scope = sellerScope(legalEntityA);
      yield* database.transact(scope, (transaction) =>
        database.catalog(transaction, scope).pipe(
          Effect.flatMap((services) =>
            services.correct({
              actingPrincipalId: principal.principalId,
              actionInvocationId: '77777777-7777-4777-8777-777777777773',
              displayName: 'Thirty days net',
              expectedMetadataRevision: 1,
              explanation: 'Payable within a month of the invoice.',
              paymentTermId: id,
              reason: 'Clearer wording',
            }),
          ),
        ),
      );
      expect(yield* database.search(textQuery('Thirty'), legalEntityA)).toEqual([id]);
      expect(yield* database.search(textQuery('Net'), legalEntityA)).toEqual([id]);
      expect(yield* database.search(textQuery('invoice'), legalEntityA)).toEqual([id]);
      expect(yield* database.search(textQuery('issue'), legalEntityA)).toEqual([]);
    }),
  );

  it.effect('leaves term and corpus unchanged when the business transaction rolls back after the write', () =>
    Effect.gen(function* rolledBack() {
      const database = yield* servingDatabase;
      const scope = sellerScope(legalEntityA);
      const staffBefore = database.committedStaffCount();
      const failure = yield* Effect.flip(
        database.transact(scope, (transaction) =>
          database.catalog(transaction, scope).pipe(
            Effect.flatMap((services) => services.create(createInput(NET_30_CODE, NET_30, NET_30_DESCRIPTION))),
            Effect.flatMap(() => Effect.fail('a later step of the Action failed' as const)),
          ),
        ),
      );
      expect(failure).toBe('a later step of the Action failed');
      expect(database.committedStaffCount()).toBe(staffBefore);
      expect(yield* database.search(everyTerm, legalEntityA)).toEqual([]);
    }),
  );

  it.effect('fails the change with the Core refusal when Core has not provisioned the tenant', () =>
    Effect.gen(function* notProvisioned() {
      const database = yield* servingDatabase;
      const scope = sellerScope(legalEntityA);
      const failure = yield* Effect.flip(
        database.transact(scope, (transaction) =>
          database
            .catalog(transaction, scope, database.unprovisioned)
            .pipe(Effect.flatMap((services) => services.create(createInput(NET_30_CODE, NET_30, NET_30_DESCRIPTION)))),
        ),
      );
      expect(Predicate.isTagged(failure, 'PaymentTermCatalogPersistenceUnavailable')).toBe(true);
      expect(failure.reason).toContain('core_search_staff_not_provisioned');
      expect(yield* database.search(everyTerm, legalEntityA)).toEqual([]);
    }),
  );

  it.effect(
    'indexes the canonical term a source acceptance creates, and nothing for a mapping onto an existing term',
    () =>
      Effect.gen(function* acceptedSource() {
        const database = yield* servingDatabase;
        const scope = sellerScope(legalEntityA);
        const accept = (input: ReturnType<typeof acceptInput>) =>
          database.transact(scope, (transaction) =>
            database
              .source(transaction, scope)
              .pipe(Effect.flatMap((services) => services.acceptSourceStatement(input))),
          );
        const created = yield* accept(
          acceptInput(
            {
              activeFrom: '2026-01-01T00:00:00.000Z',
              code: 'NET_45',
              description: 'Due forty-five days after invoice issue.',
              kind: 'CREATE',
              name: 'Net 45',
            },
            'statement-1',
          ),
        );
        const id = Predicate.isTagged(created.result, 'ACCEPTED')
          ? created.result.definition.paymentTermRef.resourceId
          : '';
        expect(yield* database.search(codeQuery('NET_45'), legalEntityA)).toEqual([id]);
        const staffBefore = database.committedStaffCount();
        yield* accept(acceptInput({ kind: 'EXISTING', paymentTermId: id }, 'statement-2'));
        expect(database.committedStaffCount()).toBe(staffBefore);
      }),
  );

  it.effect('rebuilds every pre-existing term of the Tenant into a new epoch, each in its own Legal Entity', () =>
    Effect.gen(function* rebuilt() {
      const database = makeDatabase();
      const terms = [
        { definition: currentTerm, legalEntityId: legalEntityA },
        {
          definition: termDefinition({
            code: 'NET_60',
            description: 'Sixty days.',
            id: termId('2'),
            name: 'Net 60',
            revision: 3,
          }),
          legalEntityId: legalEntityA,
        },
        {
          definition: termDefinition({
            code: 'IMMEDIATE',
            description: 'Due now.',
            id: termId('3'),
            name: 'Immediate',
            revision: 1,
          }),
          legalEntityId: legalEntityB,
        },
      ];
      for (const { definition, legalEntityId } of terms) {
        database.seed(definition, legalEntityId);
      }
      // Before any rebuild the unit serves nothing.
      expect(yield* database.search(everyTerm, legalEntityA)).toEqual([]);
      const state = yield* database.rebuild(2);
      expect(state.buildingEpoch).toBeUndefined();
      expect((yield* database.search(everyTerm, legalEntityA)).toSorted()).toEqual([termId('1'), termId('2')]);
      expect(yield* database.search(everyTerm, legalEntityB)).toEqual([termId('3')]);
      expect(yield* database.search(codeQuery('NET_60'), legalEntityB)).toEqual([]);
      // A rebuild affects every Legal Entity of the unit and refuses a company-scoped scope.
      const refused = yield* Effect.flip(database.rebuild(2, sellerScope(legalEntityA)));
      expect(refused.reason).toBe('The Payment Term staff search rebuild needs a tenant-wide scope');
      expect(database.committedTerm(termId('2'))?.legalEntityId).toBe(legalEntityA);
    }),
  );
});

it.layer(NodeCrypto.layer)('the governed exact lookup of one Payment Term', (suite) => {
  suite.effect('reads one term by its reference in the legal entity of the caller', () =>
    Effect.gen(function* exactLookup() {
      expect(paymentTermHistoryRead.descriptor.accessKind).toBe('detail');
      expect(paymentTermHistoryRead.descriptor.legalEntityScope).toBe('required');
      expect(paymentTermHistoryRead.descriptor.accessActor).toBeUndefined();
      const scope = sellerScope(legalEntityA);
      const harness = yield* makeReadTestHarness({
        access: { [historyDeclaration]: 'allowed' },
        compositionRevision,
        executeOwnerQuery: () =>
          Effect.succeed([{ payload: { aliases: [], lifecycle: [], revisions: [currentTerm] } }]),
        operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-05T10:00:00.000Z')),
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: paymentTermCatalogRegistration,
        scope,
      });
      const result = yield* harness.runtime.runRead({
        input: { paymentTermRef: paymentTermRef(currentTerm.paymentTermRef.resourceId) },
        principal: Schema.decodeSync(TrustedPrincipalContextSchema)({ ...principal, legalEntityId: legalEntityA }),
        registration: paymentTermHistoryRead,
        transport: { correlationId },
      });
      expect(result.revisions).toEqual([currentTerm]);
      const queries = harness.snapshot().ownerQueries;
      expect(queries.map(({ scope: queryScope }) => queryScope)).toEqual([{ legalEntityId: legalEntityA, tenantId }]);
      expect(queries.map(({ sql }) => sql.includes('get_history'))).toEqual([true]);
      expect(queries.flatMap(({ params }) => params)).toContain(currentTerm.paymentTermRef.resourceId);
    }),
  );
});
