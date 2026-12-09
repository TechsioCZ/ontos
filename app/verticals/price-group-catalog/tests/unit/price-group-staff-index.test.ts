import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope, ScopedRoutineInvoker } from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { admitCoreSearchStaffUnit, CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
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
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { PriceGroupCodeConflict, PriceGroupPersistenceUnavailable } from '../../shared/domain/price-group-errors.ts';
import {
  ExpectedPriceGroupCurrentEvidenceSchema,
  PriceGroupActionInvocationIdSchema,
  PriceGroupActorPrincipalIdSchema,
  PriceGroupCodeSchema,
  PriceGroupCompatibilityContractSchema,
  PriceGroupDefinitionRevisionSchema,
  PriceGroupDescriptionSchema,
  PriceGroupIdSchema,
  PriceGroupInstantSchema,
  PriceGroupNameSchema,
  PriceGroupPurposeSchema,
  PriceGroupReasonSchema,
} from '../../shared/domain/price-group.ts';
import type { PriceGroupDefinitionRevision } from '../../shared/domain/price-group.ts';
import { createPriceGroupDefinitionRevisionAction } from '../../src/actions/create-price-group-definition-revision.action.ts';
import { createPriceGroupAction } from '../../src/actions/create-price-group.action.ts';
import { retirePriceGroupAction } from '../../src/actions/retire-price-group.action.ts';
import { priceGroupCatalogPersistenceForScope } from '../../src/persistence/price-group-catalog-persistence.ts';
import type { CreatePriceGroupInput } from '../../src/persistence/price-group-catalog-persistence.ts';
import {
  priceGroupCatalogWriteServiceFactory,
  rebuildPriceGroupStaffIndex,
} from '../../src/persistence/price-group-staff-index.ts';
import { priceGroupStaffIndexUnit } from '../../src/search/price-group.staff-index.ts';
import type { PriceGroupStaffIndexSourceTransaction } from '../../src/persistence/price-group-staff-index-source.ts';
import { priceGroupCatalogManifest } from '../../vertical.manifest.ts';

/*
 * The Price Group unit of the OntOS Search staff corpus, proven against Core's in-memory staff
 * corpus. The owner database below answers the Price Group owner routines from one committed state:
 * a transaction works on its own copy and publishes it only when it succeeds. Every change runs
 * through the service factory the Price Group Actions are registered with, and its staff writer is
 * the one Core composes for that very transaction.
 */

const MODULE = priceGroupStaffIndexUnit.writerModuleKey;
const CONSUMER = 'ontos-search';
const tenantId = '10000000-0000-4000-8000-000000000001';
const companyA = '30000000-0000-4000-8000-00000000000a';
const principalId = '40000000-0000-4000-8000-000000000001';
const DEALER = 'Dealer';
const DEALER_CODE = 'DEALER';
const WHOLESALE = 'Wholesale partners';
const TRUSTED_AT = '2026-09-01T00:00:00.000Z';
const EFFECTIVE_FROM = '2026-10-01T00:00:00.000Z';
const REVISED_FROM = '2026-11-01T00:00:00.000Z';
const FINGERPRINT = 'b20b0775b826310b625c71045cdb6d88401be2c86f8634373e6c3124a97b12fd';

const decodePrincipal = Schema.decodeSync(TrustedPrincipalContextSchema);
const principalInput = {
  authBindingId: '40000000-0000-4000-8000-000000000002',
  authContextRef: 'better-auth-session:price-group-staff-index-test',
  authMethod: 'session',
  principalId,
  tenantId,
} as const;
/** Every Price Group operation runs in the Tenant scope. */
const tenantScope: OperationalScope = { ...decodePrincipal(principalInput), correlationId: 'price-group-staff' };
/** A staff search request with company A selected. */
const companyScope: OperationalScope = {
  ...decodePrincipal({ ...principalInput, legalEntityId: companyA }),
  correlationId: 'price-group-staff-company',
};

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

/** The staff search registrations the module manifest publishes. */
const registrations = priceGroupCatalogManifest.publicSurface.staffSearch ?? [];

const makeCorpus = makeInMemoryCoreSearchStaffCorpus({
  binding,
  corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput),
  units: registrations.map(({ declaration, unit }) => ({ declaration, unit })),
});

const everyRow: ListAccessPredicate = { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] };
/** A staff caller whose Price Group LIST decision admits them tenant-wide. */
const tenantWideReader: CoreSearchStaffAuthorization = {
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [],
      predicate: everyRow,
      tenantWide: true,
      unit: priceGroupStaffIndexUnit,
    },
  ],
};
/** A caller admitted only in company A, never tenant-wide: no tenant-scoped entry is theirs. */
const companyOnlyReader: CoreSearchStaffAuthorization = {
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [companyA],
      predicate: everyRow,
      tenantWide: false,
      unit: priceGroupStaffIndexUnit,
    },
  ],
};

const pageRequest = (
  overrides: Partial<CoreSearchStructuredPageRequestInput>,
): CoreSearchStructuredPageRequestInput => ({
  binding: 'price-group-staff-index-test',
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
const hitTitles = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.title);

/* The owner database --------------------------------------------------------------------------- */

const idOf = (prefix: string, order: number) => `${prefix}-0000-4000-8000-${String(order).padStart(12, '0')}`;

/** What the definition-creating owner routines read from their input. */
const DefinitionInputSchema = Schema.Struct({
  actingPrincipalId: PriceGroupActorPrincipalIdSchema,
  actionInvocationId: PriceGroupActionInvocationIdSchema,
  classificationPurpose: PriceGroupPurposeSchema,
  compatibilityContracts: Schema.Array(PriceGroupCompatibilityContractSchema),
  description: PriceGroupDescriptionSchema,
  displayName: PriceGroupNameSchema,
  effectiveFrom: PriceGroupInstantSchema,
  reason: PriceGroupReasonSchema,
  trustedEffectiveAt: PriceGroupInstantSchema,
});
type DefinitionInput = typeof DefinitionInputSchema.Type;
/** One owner routine call of the test, decoded at the routine boundary. */
const RoutineCallSchema = Schema.Union([
  Schema.Struct({
    input: Schema.Struct({ ...DefinitionInputSchema.fields, businessCode: PriceGroupCodeSchema }),
    name: Schema.Literal('create_price_group_with_source_correlation'),
  }),
  Schema.Struct({
    input: Schema.Struct({ ...DefinitionInputSchema.fields, expectedCurrent: ExpectedPriceGroupCurrentEvidenceSchema }),
    name: Schema.Literal('create_definition_revision_with_source_correlation'),
  }),
  Schema.Struct({
    input: Schema.Union([
      Schema.Struct({ priceGroupIds: Schema.Array(PriceGroupIdSchema) }),
      Schema.Struct({ after: Schema.optionalKey(PriceGroupIdSchema), limit: Schema.Number }),
    ]),
    name: Schema.Literal('read_price_group_staff_index_entries'),
  }),
]);
type RoutineCall = typeof RoutineCallSchema.Type;
const decodeRoutineInput = Schema.decodeUnknownSync(Schema.Tuple([Schema.Unknown]));
const decodeRoutineCall = Schema.decodeUnknownSync(RoutineCallSchema);
const decodeRevision = Schema.decodeUnknownSync(PriceGroupDefinitionRevisionSchema);

interface StoredPriceGroup {
  readonly businessCode: string;
  readonly priceGroupId: string;
  readonly revisions: readonly PriceGroupDefinitionRevision[];
}
interface OwnerState {
  readonly catalogRevision: number;
  readonly groups: ReadonlyMap<string, StoredPriceGroup>;
  readonly issued: number;
}
/** The rows one owner routine call answers and the owner state it leaves in its transaction. */
interface RoutineAnswer {
  readonly rows: readonly { readonly payload: object }[];
  readonly state: OwnerState;
}
/** The owner state one open transaction works on. */
interface WorkingState {
  current: OwnerState;
}

/** The accepted definition revision a definition-creating routine records. */
const revisionOf = (
  state: OwnerState,
  priceGroupId: string,
  input: DefinitionInput,
  previous?: PriceGroupDefinitionRevision,
): PriceGroupDefinitionRevision => {
  const created = {
    actionInvocationId: input.actionInvocationId,
    actorPrincipalId: input.actingPrincipalId,
    reason: input.reason,
    trustedAt: input.trustedEffectiveAt,
  };
  return decodeRevision({
    acceptedCatalogRevision: state.catalogRevision + 1,
    classificationPurpose: input.classificationPurpose,
    compatibilityContracts: input.compatibilityContracts,
    created,
    definitionRevisionId: idOf('60000000', state.issued + 1),
    description: input.description,
    displayName: input.displayName,
    effectivePeriod: { effectiveFrom: input.effectiveFrom, effectiveTo: null },
    meaningFingerprint: FINGERPRINT,
    previousDefinitionRevisionId: previous?.definitionRevisionId ?? null,
    priceGroupRef: {
      moduleId: priceGroupStaffIndexUnit.moduleId,
      resourceId: priceGroupId,
      resourceType: priceGroupStaffIndexUnit.resourceType,
      tenantId,
    },
    revisionNumber: (previous?.revisionNumber ?? 0) + 1,
    semanticContinuity:
      previous === undefined
        ? null
        : {
            comparedDefinitionRevisionId: previous.definitionRevisionId,
            decision: 'SAME_MEANING',
            provenance: created,
          },
  });
};

/** The state after one more accepted revision of `group`. */
const withRevision = (state: OwnerState, group: StoredPriceGroup): OwnerState => ({
  catalogRevision: state.catalogRevision + 1,
  groups: new Map(state.groups).set(group.priceGroupId, group),
  issued: state.issued + 1,
});

/** One owner routine call against the transaction's state. */
const answer = (state: OwnerState, call: RoutineCall): RoutineAnswer => {
  const ordered = [...state.groups.values()].toSorted((left, right) =>
    left.priceGroupId < right.priceGroupId ? -1 : 1,
  );
  if (call.name === 'create_price_group_with_source_correlation') {
    const { input } = call;
    if (ordered.some(({ businessCode }) => businessCode === input.businessCode)) {
      return { rows: [{ payload: { _tag: 'business_code_conflict', conflictingCode: input.businessCode } }], state };
    }
    const priceGroupId = idOf('20000000', state.issued + 1);
    const definition = revisionOf(state, priceGroupId, input);
    const projection = { mutationId: idOf('70000000', state.issued + 1), operation: 'touch_containment', staged: true };
    return {
      rows: [{ payload: { _tag: 'accepted', definition, projection } }],
      state: withRevision(state, { businessCode: input.businessCode, priceGroupId, revisions: [definition] }),
    };
  }
  if (call.name === 'create_definition_revision_with_source_correlation') {
    const { input } = call;
    const group = state.groups.get(input.expectedCurrent.priceGroupRef.resourceId);
    if (group === undefined) {
      return { rows: [{ payload: { _tag: 'not_found' } }], state };
    }
    const definition = revisionOf(state, group.priceGroupId, input, group.revisions.at(-1));
    return {
      rows: [{ payload: { _tag: 'accepted', definition } }],
      state: withRevision(state, { ...group, revisions: [...group.revisions, definition] }),
    };
  }
  const selection = call.input;
  const selected =
    'priceGroupIds' in selection
      ? ordered.filter(({ priceGroupId }) => selection.priceGroupIds.includes(priceGroupId))
      : ordered
          .filter(({ priceGroupId }) => selection.after === undefined || priceGroupId > selection.after)
          .slice(0, selection.limit);
  return {
    rows: selected.map(({ businessCode, priceGroupId, revisions }) => ({
      payload: { businessCode, priceGroupId, revisions, tenantId },
    })),
    state,
  };
};

/** The owner routine invoker of one transaction over its working state. */
const invokerOver =
  (working: WorkingState): ScopedRoutineInvoker['invoke'] =>
  (routine, inputValues) =>
    Effect.suspend(() => {
      const [input] = decodeRoutineInput(inputValues);
      const answered = answer(working.current, decodeRoutineCall({ input, name: routine.name }));
      working.current = answered.state;
      return Effect.all(answered.rows.map((row) => Schema.decodeUnknownEffect(routine.resultSchema)(row)));
    }).pipe(Effect.orDie);

/** The owner database: one committed state, changed only by a transaction that succeeds. */
const makeOwnerDatabase = () => {
  const committed: WorkingState = { current: { catalogRevision: 0, groups: new Map(), issued: 0 } };
  /** Publishes the working state of a transaction that succeeded. */
  const commit = (working: WorkingState) =>
    Effect.sync(() => {
      committed.current = working.current;
    });
  const transact = <Value, Failure, Requirements>(
    scope: OperationalScope,
    work: (transaction: PriceGroupStaffIndexSourceTransaction) => Effect.Effect<Value, Failure, Requirements>,
  ): Effect.Effect<Value, Failure, Requirements> =>
    Effect.suspend(() => {
      const working: WorkingState = { current: committed.current };
      const transaction = {
        invoke: invokerOver(working),
        scope: { tenantId: scope.tenantId },
      } satisfies PriceGroupStaffIndexSourceTransaction;
      return work(transaction).pipe(Effect.tap(() => commit(working)));
    });
  return { committed: () => committed.current, transact };
};

const writersOf = (corpus: InMemoryCoreSearchStaffCorpus): CoreSearchStaffWritersService => ({
  forTransaction: () => Effect.succeed(corpus.writer(MODULE)),
});
const notProvisioned: CoreSearchStaffWritersService = {
  forTransaction: () =>
    Effect.fail(
      new CoreSearchStaffNotProvisioned({
        code: 'core_search_staff_not_provisioned',
        reason: 'The OntOS Search corpus of the Tenant is not provisioned',
      }),
    ),
};

const createInput = (businessCode: string, displayName: string): CreatePriceGroupInput => ({
  actingPrincipalId: principalId,
  actionInvocationId: idOf('50000000', businessCode.length),
  businessCode,
  classificationPurpose: `Classify ${displayName} pricing eligibility.`,
  compatibilityContracts: [{ contractId: 'pricing.v1', version: 1 }],
  description: `${displayName} price group for staff.`,
  displayName,
  effectiveFrom: new Date(EFFECTIVE_FROM),
  expectedCatalogRevision: 0,
  reason: 'Create the classification.',
  trustedEffectiveAt: new Date(TRUSTED_AT),
});

/** Creates a Price Group through the registered write services of one owner transaction. */
const createPriceGroup = (
  owner: ReturnType<typeof makeOwnerDatabase>,
  writers: CoreSearchStaffWritersService,
  input: CreatePriceGroupInput,
) =>
  owner
    .transact(tenantScope, (transaction) =>
      priceGroupCatalogWriteServiceFactory(transaction, tenantScope).pipe(
        Effect.flatMap((services) => services.createPriceGroup(input)),
      ),
    )
    .pipe(Effect.provideService(CoreSearchStaffWriters, writers));

/** Accepts a successor definition revision through the registered write services. */
const revisePriceGroup = (
  owner: ReturnType<typeof makeOwnerDatabase>,
  writers: CoreSearchStaffWritersService,
  priceGroupRef: PriceGroupDefinitionRevision['priceGroupRef'],
  displayName: string,
) =>
  owner
    .transact(tenantScope, (transaction) =>
      priceGroupCatalogWriteServiceFactory(transaction, tenantScope).pipe(
        Effect.flatMap((services) =>
          services.createDefinitionRevision({
            actingPrincipalId: principalId,
            actionInvocationId: idOf('51000000', displayName.length),
            // The successor keeps the classification meaning (its purpose); only the name is clarified.
            classificationPurpose: createInput(DEALER_CODE, DEALER).classificationPurpose,
            compatibilityContracts: [{ contractId: 'pricing.v1', version: 1 }],
            description: `${displayName} price group for staff.`,
            displayName,
            effectiveFrom: new Date(REVISED_FROM),
            expectedCurrent: Schema.decodeUnknownSync(ExpectedPriceGroupCurrentEvidenceSchema)({
              catalogRevision: 1,
              definitionRevisionId: idOf('60000000', 1),
              definitionRevisionNumber: 1,
              meaningFingerprint: FINGERPRINT,
              priceGroupRef,
            }),
            reason: 'Clarify the classification name.',
            semanticDecision: { comparedDefinitionRevisionId: idOf('60000000', 1), decision: 'SAME_MEANING' },
            trustedEffectiveAt: new Date(TRUSTED_AT),
          }),
        ),
      ),
    )
    .pipe(Effect.provideService(CoreSearchStaffWriters, writers));

/** Serves the unit: a rebuild of every Price Group the owner holds into a new unit epoch. */
const rebuild = (owner: ReturnType<typeof makeOwnerDatabase>, writers: CoreSearchStaffWritersService, pageSize = 2) =>
  rebuildPriceGroupStaffIndex({ pageSize, scope: tenantScope, transact: owner.transact }).pipe(
    Effect.provideService(CoreSearchStaffWriters, writers),
  );

describe('Price Group OntOS Search staff index', () => {
  it('registers Price Groups indexed and tenant-scoped and the catalog root as nothing to search', () => {
    expect(
      registrations.map(({ declaration, unit }) => ({
        adoption: admitCoreSearchStaffUnit(declaration).kind,
        legalEntityScope: declaration.legalEntityScope,
        resourceType: unit.resourceType,
      })),
    ).toEqual([
      {
        adoption: 'nothing-to-search',
        legalEntityScope: 'forbidden',
        resourceType: 'pricing.price-group-catalog.price-group-catalog-root',
      },
      { adoption: 'indexed', legalEntityScope: 'forbidden', resourceType: priceGroupStaffIndexUnit.resourceType },
    ]);
    expect(registrations[1]?.unit).toEqual(priceGroupStaffIndexUnit);
    // Creating a Price Group and accepting a revision write the entry; a retirement changes no indexed fact.
    expect(getActionServiceFactory(createPriceGroupAction)).toBe(priceGroupCatalogWriteServiceFactory);
    expect(getActionServiceFactory(createPriceGroupDefinitionRevisionAction)).toBe(
      priceGroupCatalogWriteServiceFactory,
    );
    expect(getActionServiceFactory(retirePriceGroupAction)).toBe(priceGroupCatalogPersistenceForScope);
  });

  it.effect('writes the entry of a created Price Group and of every accepted revision in its transaction', () =>
    Effect.gen(function* createdAndRevised() {
      const corpus = yield* makeCorpus;
      const owner = makeOwnerDatabase();
      const writers = writersOf(corpus);
      yield* rebuild(owner, writers);

      const created = yield* createPriceGroup(owner, writers, createInput(DEALER_CODE, DEALER));
      const { priceGroupRef } = created.businessResult.identity;
      const byName = yield* corpus.queryPage(textQuery(DEALER), tenantWideReader, tenantScope);
      expect(hitIds(byName)).toEqual([priceGroupRef.resourceId]);
      expect(hitTitles(byName)).toEqual([DEALER]);
      expect(hitIds(yield* corpus.queryPage(codeQuery(DEALER_CODE), tenantWideReader, tenantScope))).toEqual([
        priceGroupRef.resourceId,
      ]);

      yield* revisePriceGroup(owner, writers, priceGroupRef, WHOLESALE);
      const revised = yield* corpus.queryPage(textQuery('Wholesale'), tenantWideReader, tenantScope);
      expect(hitIds(revised)).toEqual([priceGroupRef.resourceId]);
      expect(hitTitles(revised)).toEqual([WHOLESALE]);
      // The earlier revision stays searchable: which revision is current is decided at read time.
      expect(hitIds(yield* corpus.queryPage(textQuery(DEALER), tenantWideReader, tenantScope))).toEqual([
        priceGroupRef.resourceId,
      ]);
    }),
  );

  it.effect('shows the tenant-scoped entries exactly to callers admitted tenant-wide', () =>
    Effect.gen(function* tenantScopedVisibility() {
      const corpus = yield* makeCorpus;
      const owner = makeOwnerDatabase();
      const writers = writersOf(corpus);
      yield* rebuild(owner, writers);
      const created = yield* createPriceGroup(owner, writers, createInput(DEALER_CODE, DEALER));
      const id = created.businessResult.identity.priceGroupRef.resourceId;

      // A company-selected request still sees the entries of a unit its LIST decision admits tenant-wide.
      expect(hitIds(yield* corpus.queryPage(textQuery(DEALER), tenantWideReader, companyScope))).toEqual([id]);
      // A caller admitted only per company never sees an entry without a legal entity.
      for (const scope of [tenantScope, companyScope]) {
        const page = yield* corpus.queryPage(textQuery(DEALER), companyOnlyReader, scope);
        expect(page.hits).toEqual([]);
        expect(page.total).toBe(0);
      }
    }),
  );

  it.effect('commits nothing for a refused change and refuses a change while the corpus is not provisioned', () =>
    Effect.gen(function* refusedChanges() {
      const corpus = yield* makeCorpus;
      const owner = makeOwnerDatabase();
      const writers = writersOf(corpus);
      yield* rebuild(owner, writers);
      const first = yield* createPriceGroup(owner, writers, createInput(DEALER_CODE, DEALER));

      // The same business code is refused by the owner: no second Price Group and no second entry.
      const conflict = yield* Effect.flip(createPriceGroup(owner, writers, createInput(DEALER_CODE, 'Other dealer')));
      expect(Schema.is(PriceGroupCodeConflict)(conflict)).toBe(true);
      expect(hitIds(yield* corpus.queryPage(textQuery('Other'), tenantWideReader, tenantScope))).toEqual([]);

      // Without its corpus the owner's change fails and rolls back: never a skipped staff write.
      const unprovisioned = yield* Effect.flip(
        createPriceGroup(owner, notProvisioned, createInput('WHOLESALE', WHOLESALE)),
      );
      expect(Schema.is(PriceGroupPersistenceUnavailable)(unprovisioned)).toBe(true);
      expect(unprovisioned.reason).toContain('not provisioned');
      expect([...owner.committed().groups.keys()]).toEqual([first.businessResult.identity.priceGroupRef.resourceId]);
      expect(hitIds(yield* corpus.queryPage(textQuery('Wholesale'), tenantWideReader, tenantScope))).toEqual([]);
    }),
  );

  it.effect('rebuilds every Price Group created before the unit served, page by page in id order', () =>
    Effect.gen(function* rebuildFromOwner() {
      const corpus = yield* makeCorpus;
      const owner = makeOwnerDatabase();
      const writers = writersOf(corpus);
      const names = ['Dealer', 'Distributor', 'Retail'];
      const created = yield* Effect.all(
        names.map((name) => createPriceGroup(owner, writers, createInput(name.toUpperCase(), name))),
      );
      // A unit no epoch serves yet holds nothing: the first rebuild reads the owner.
      expect(hitIds(yield* corpus.queryPage(pageRequest({}), tenantWideReader, tenantScope))).toEqual([]);

      const served = yield* rebuild(owner, writers, 2);
      expect(served.buildingEpoch).toBeUndefined();
      const page = yield* corpus.queryPage(pageRequest({}), tenantWideReader, tenantScope);
      expect(hitIds(page).toSorted()).toEqual(
        created.map(({ businessResult }) => businessResult.identity.priceGroupRef.resourceId).toSorted(),
      );
      expect(hitTitles(page)).toEqual(names);
    }),
  );
});
