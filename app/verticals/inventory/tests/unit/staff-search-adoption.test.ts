import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope } from '@app/core-runtime';
import { admitCoreSearchStaffUnit } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffUnitRegistration,
  CoreSearchStaffWriteFailure,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import {
  compareCoreSearchText,
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  BackendConfigurationConflictCandidateSchema,
  InventorySourceConflictRejected,
  InventorySourceConflictResolutionInputSchema,
  InventorySourceConflictUnavailable,
  OpenFactValueInventorySourceConflictSchema,
} from '../../shared/domain/inventory-source-conflict.ts';
import type { InventorySourceConflict } from '../../shared/domain/inventory-source-conflict.ts';
import { InventorySourceAssertionProposalSchema } from '../../shared/domain/inventory-source-assertion.ts';
import { InventoryBackendConfigurationSchema } from '../../shared/domain/inventory-backend-configuration.ts';
import { inventoryReservationResourceDescriptor } from '../../shared/resources/inventory-reservation.ts';
import { inventorySourceConflictResourceDescriptor } from '../../shared/resources/inventory-source-conflict.ts';
import { stockLocationResourceDescriptor } from '../../shared/resources/stock-location.ts';
import type { InventorySourceConflictStaffSource } from '../../src/persistence/inventory-source-conflict-repository.ts';
import {
  indexInventorySourceConflictWrites,
  inventorySourceConflictStaffEntry,
  inventorySourceConflictStaffIndexUnit,
  rebuildInventorySourceConflictStaffIndex,
} from '../../src/search/inventory-source-conflict-staff-index.ts';
import type { InventorySourceConflictStaffTransact } from '../../src/search/inventory-source-conflict-staff-index.ts';
import { makeInventorySourceConflictService } from '../../src/services/inventory-source-conflict.service.ts';
import type { InventorySourceConflictPersistence } from '../../src/services/inventory-source-conflict.service.ts';
import { inventoryManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of Inventory (F-3, F-4, F-8), proven on both sides of a commit. The Source
 * Conflict unit is tenant-scoped: its entries carry no legal entity and are visible exactly to a
 * caller whose LIST decision admits it tenant-wide. The owner world below keeps the conflicts and
 * the staff corpus as one committed state: each transaction works on a copy of the committed
 * conflicts and on Core's in-memory staff corpus replayed from every committed staff write, and
 * only a successful transaction publishes its conflict revisions and its staff writes together.
 */

const moduleId = inventoryManifest.module.id;
const tenantId = '11111111-1111-4111-8111-111111111111';
const companyA = '33333333-3333-4333-8333-333333333333';
const configurationId = '00000000-0000-4000-8000-000000000002';
const conflictId = '00000000-0000-4000-8000-000000000010';
const otherConflictId = '00000000-0000-4000-8000-000000000020';
const positionId = '00000000-0000-4000-8000-000000000003';
const unitId = '00000000-0000-4000-8000-000000000007';
const assertionOneId = '00000000-0000-4000-8000-000000000008';
const assertionTwoId = '00000000-0000-4000-8000-000000000009';
const customerConfigurationId = 'customer-configuration-a';
const selectedAt = '2026-09-24T08:00:00.000Z';
const detectedAt = '2026-09-24T10:00:00.000Z';
const resolvedAt = '2026-09-24T11:00:00.000Z';
const staffConsumer = 'ontos-search';
const SELECTED_BACKEND = 'erp-primary';
const ATTEMPTED_BACKEND = 'ontos-wms-primary';
const NOT_EVALUATED = 'Core Access does not evaluate the visibility dimension';

const principal = {
  authBindingId: '44444444-4444-4444-8444-444444444441',
  authContextRef: 'better-auth-session:inventory-staff-search-test',
  authMethod: 'session',
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId,
} as const;
const correlationId = 'inventory-staff-search-test';
const decodePrincipal = Schema.decodeSync(TrustedPrincipalContextSchema);
/** The Tenant scope every conflict Action and the rebuild run in. */
const tenantScope: OperationalScope = { ...decodePrincipal(principal), correlationId };
/** A staff request with company A selected. */
const companyScope: OperationalScope = { ...decodePrincipal({ ...principal, legalEntityId: companyA }), correlationId };

/* Registration --------------------------------------------------------------------------------- */

const registrations: readonly CoreSearchStaffUnitRegistration[] = (
  inventoryManifest.publicSurface.staffSearch ?? []
).map(({ declaration, unit }) => ({ declaration, unit }));
const registrationOf = (resourceType: string) =>
  Option.getOrThrow(Option.fromNullishOr(registrations.find(({ unit }) => unit.resourceType === resourceType)));

/* The staff corpus ---------------------------------------------------------------------------- */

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
const binding: CoreSearchStructuredBinding = {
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
};
const makeCorpus = makeInMemoryCoreSearchStaffCorpus({
  binding,
  corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusUnit),
  units: registrations,
});

/** A LIST decision of the conflict read admitting every row: per company, or tenant-wide. */
const decision = (coverage: {
  readonly legalEntityIds: readonly string[];
  readonly tenantWide: boolean;
}): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: coverage.legalEntityIds,
      predicate: { groups: [] },
      tenantWide: coverage.tenantWide,
      unit: inventorySourceConflictStaffIndexUnit,
    },
  ],
});
const tenantWideReader = decision({ legalEntityIds: [], tenantWide: true });

/** The query of one staff read: an exact code probe or one token. */
type StaffQuery = { readonly code: string } | { readonly text: string };
const queryOf = (query: StaffQuery): Partial<CoreSearchStructuredPageRequestInput> => {
  if ('code' in query) {
    return { codes: { compatibility: 'strict', probes: [query.code] } };
  }
  const request: LexicalRequestInput = {
    policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
    rules: [],
    scope: lexicalScopeInput,
    slots: [{ alternatives: [{ kind: 'token', text: query.text }], id: 'slot-0' }],
  };
  return { lexical: { query: query.text, request } };
};

/* The owner world ----------------------------------------------------------------------------- */

/** One committed staff operation, replayed on every new transaction's corpus. */
type StaffOperation = (writer: CoreSearchStaffWriterService) => Effect.Effect<unknown, CoreSearchStaffWriteFailure>;

/** The writer of one transaction: each operation Core applies is recorded for the commit to publish. */
const recordingWriter = (
  writer: CoreSearchStaffWriterService,
  recorded: StaffOperation[],
): CoreSearchStaffWriterService => {
  const record = (operation: StaffOperation) =>
    Effect.sync(() => {
      recorded.push(operation);
    });
  return {
    changeEpoch: (command, scope) =>
      Effect.tap(writer.changeEpoch(command, scope), () => record((replayed) => replayed.changeEpoch(command, scope))),
    write: (input, scope) =>
      Effect.tap(writer.write(input, scope), () => record((replayed) => replayed.write(input, scope))),
  };
};

/** What one transaction of the world works with. */
interface WorldTransaction {
  readonly conflicts: InventorySourceConflictPersistence;
  readonly source: InventorySourceConflictStaffSource;
  /** The staff writer of this transaction; its writes publish only when the transaction commits. */
  readonly writer: CoreSearchStaffWriterService;
}

const unavailable = (reason: string) =>
  new InventorySourceConflictUnavailable({ code: 'inventory_source_conflict_unavailable', reason, retryable: true });
const rejected = (conflict: InventorySourceConflict, reason: InventorySourceConflictRejected['reason']) =>
  new InventorySourceConflictRejected({
    code: 'inventory_source_conflict_rejected',
    conflictRef: conflict.conflictRef,
    reason,
  });

/** The owner's conflict persistence over one transaction's copy of the committed conflicts. */
const memoryConflicts = (staged: Map<string, InventorySourceConflict>): InventorySourceConflictPersistence => ({
  appendOpen: (conflict) =>
    Effect.suspend(() => {
      if (staged.has(conflict.conflictRef.resourceId)) {
        return Effect.fail(rejected(conflict, 'CONFLICT_ID_CONFLICT'));
      }
      staged.set(conflict.conflictRef.resourceId, conflict);
      return Effect.succeed(conflict);
    }),
  appendResolution: (expected, resolved) =>
    Effect.suspend(() => {
      const latest = staged.get(expected.conflictRef.resourceId);
      if (latest?.status !== 'OPEN' || latest.revision !== expected.revision) {
        return Effect.fail(rejected(expected, 'CONFLICT_REVISION_CONFLICT'));
      }
      staged.set(resolved.conflictRef.resourceId, resolved);
      return Effect.succeed(resolved);
    }),
  findLatest: (conflictRef) => Effect.sync(() => Option.fromNullishOr(staged.get(conflictRef.resourceId))),
});

const memorySource = (staged: ReadonlyMap<string, InventorySourceConflict>): InventorySourceConflictStaffSource => ({
  page: (after, limit) =>
    Effect.sync(() =>
      [...staged.values()]
        .filter(({ conflictRef }) => after === undefined || conflictRef.resourceId > after)
        .toSorted((left, right) => compareCoreSearchText(left.conflictRef.resourceId, right.conflictRef.resourceId))
        .slice(0, limit),
    ),
});

const makeWorld = (writerModuleKey: string = moduleId) => {
  let committedConflicts: ReadonlyMap<string, InventorySourceConflict> = new Map();
  let committedStaff: readonly StaffOperation[] = [];
  /** The corpus with every committed staff operation applied. */
  const committedCorpus = Effect.gen(function* replay() {
    const corpus = yield* makeCorpus;
    const writer = corpus.writer(writerModuleKey);
    yield* Effect.forEach(committedStaff, (operation) => operation(writer), { concurrency: 1, discard: true });
    return { corpus, writer };
  }).pipe(Effect.orDie);
  const transact = <Value, Failure>(work: (transaction: WorldTransaction) => Effect.Effect<Value, Failure>) =>
    Effect.gen(function* transaction() {
      const staged = new Map(committedConflicts);
      const { writer } = yield* committedCorpus;
      const recorded: StaffOperation[] = [];
      const recording = recordingWriter(writer, recorded);
      const value = yield* work({
        conflicts: memoryConflicts(staged),
        source: memorySource(staged),
        writer: recording,
      });
      committedConflicts = staged;
      committedStaff = [...committedStaff, ...recorded];
      return value;
    });
  const read = (query: StaffQuery, authorization: CoreSearchStaffAuthorization, scope: OperationalScope) =>
    committedCorpus.pipe(
      Effect.flatMap(({ corpus }) =>
        corpus.queryPage(
          {
            binding: 'inventory-staff-index',
            counts: [],
            filters: [],
            include: { matchedMembers: 0, total: true },
            order: { kind: 'name' },
            pageSize: 10,
            profileFingerprint,
            unit: corpusUnit,
            ...queryOf(query),
          },
          authorization,
          scope,
        ),
      ),
      Effect.map(({ hits }) => hits.map(({ document }) => document.ref.resourceId)),
    );
  const committed = (id: string) => Effect.sync(() => committedConflicts.get(id));
  return { committed, read, transact };
};
type World = ReturnType<typeof makeWorld>;

/** The rebuild's transaction opener over the world, with the staff writer of each transaction. */
const transactOf =
  (world: World): InventorySourceConflictStaffTransact<never> =>
  (_scope, work) =>
    world.transact(({ source, writer }) => work(source).pipe(Effect.provideService(CoreSearchStaffWriter, writer)));

/* Conflicts ------------------------------------------------------------------------------------ */

const selectedConfiguration = Schema.decodeUnknownSync(InventoryBackendConfigurationSchema)({
  configurationId,
  customerConfigurationId,
  revision: 1,
  selectedAt,
  selection: {
    backend: 'external_business_system',
    backendId: SELECTED_BACKEND,
    exactReservationCapability: 'SUPPORTED',
    stockCorrectionCapability: 'SUPPORTED',
  },
  tenantId,
});

const conflictRefOf = (resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType: inventorySourceConflictResourceDescriptor.key,
  tenantId,
});

/** An external plus OntOS WMS authority conflict, as Select Inventory Backend registers it. */
const backendCandidate = (resourceId: string) =>
  Schema.decodeUnknownSync(BackendConfigurationConflictCandidateSchema)({
    _tag: 'BACKEND_CONFIGURATION',
    attemptedSelection: {
      backend: 'ontos_wms',
      backendId: ATTEMPTED_BACKEND,
      exactReservationCapability: 'SUPPORTED',
      stockCorrectionCapability: 'SUPPORTED',
    },
    conflictRef: conflictRefOf(resourceId),
    detectedAt,
    ownerEvidenceRef: 'owner-evidence-backend',
    selectedConfiguration,
  });

const resolution = (resourceId: string, expectedRevision: number) =>
  Schema.decodeUnknownSync(InventorySourceConflictResolutionInputSchema)({
    conflictRef: conflictRefOf(resourceId),
    expectedRevision,
    ownerEvidenceRef: 'owner-evidence-resolution',
    resolution: { _tag: 'BACKEND_CONFIGURATION', configurationId },
    resolvedAt,
  });

/** The conflict service of one transaction, its persistence writing the staff entry of every append. */
const conflictServiceOf = ({ conflicts, writer }: WorldTransaction) =>
  makeInventorySourceConflictService({
    assertions: { findById: () => Effect.succeedNone },
    backendConfigurations: { findCurrent: () => Effect.succeedSome(selectedConfiguration) },
    conflicts: indexInventorySourceConflictWrites(conflicts, Effect.succeed(writer), tenantScope),
    positions: { read: () => Effect.die('not used'), save: () => Effect.die('not used') },
  });
const resolver = { principalId: principal.principalId, tenantId };

const externalKey = (identifierKind: 'ITEM' | 'LOCATION', externalValue: string) => ({
  customerConfigurationId,
  externalScope: 'warehouse-a',
  externalValue,
  identifierKind,
  issuer: { backendId: SELECTED_BACKEND, backendKind: 'external_business_system' },
  namespace: 'inventory',
  tenantId,
});

const proposal = (assertionId: string, itemKey: string, locationKey: string, amount: string) =>
  Schema.decodeUnknownSync(InventorySourceAssertionProposalSchema)({
    assertionId,
    businessObservedAt: '2026-09-24T09:00:00.000Z',
    coverage: [],
    customerConfigurationId,
    factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
    issuer: { backendId: SELECTED_BACKEND, backendKind: 'external_business_system' },
    itemExternalKey: externalKey('ITEM', itemKey),
    locationExternalKey: externalKey('LOCATION', locationKey),
    orderingEvidence: { _tag: 'SOURCE_REVISION', revision: `revision-${amount}` },
    ownerEvidenceRef: `owner-evidence-${amount}`,
    positionRef: { moduleId, resourceId: positionId, resourceType: 'commerce.inventory.stock-position', tenantId },
    quantity: {
      amount,
      unitRef: {
        moduleId: 'commerce.catalog',
        resourceId: unitId,
        resourceType: 'commerce.catalog.product-unit',
        tenantId,
      },
    },
    receivedAt: detectedAt,
    sourceReference: `snapshot-${amount}`,
  });

describe('Inventory OntOS Search adoption', () => {
  it('registers every resource type and indexes the Source Conflict as a tenant-scoped unit', () => {
    const declared = inventoryManifest.publicSurface.resourceTypes?.map(({ key }) => key) ?? [];
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toStrictEqual(declared.toSorted());
    expect(registrations.every(({ unit }) => unit.moduleId === moduleId && unit.writerModuleKey === moduleId)).toBe(
      true,
    );
    const conflict = registrationOf(inventorySourceConflictResourceDescriptor.key);
    expect(admitCoreSearchStaffUnit(conflict.declaration)).toStrictEqual({ kind: 'indexed' });
    expect(conflict.declaration.legalEntityScope).toBe('forbidden');
    expect(conflict.declaration.dimensions).not.toContain('legal-entity');
    expect(conflict.unit).toStrictEqual(inventorySourceConflictStaffIndexUnit);
  });

  it('keeps the Reservation to exact lookup and blocks the Stock Location, each with its reason', () => {
    expect(
      admitCoreSearchStaffUnit(registrationOf(inventoryReservationResourceDescriptor.key).declaration),
    ).toStrictEqual({ kind: 'exact-lookup-only', reason: `${NOT_EVALUATED} unrecorded-legal-entity` });
    expect(admitCoreSearchStaffUnit(registrationOf(stockLocationResourceDescriptor.key).declaration)).toStrictEqual({
      kind: 'blocked',
      reason: `${NOT_EVALUATED} no-staff-read`,
    });
    const technical = registrations.filter(({ declaration }) => !declaration.searchable);
    expect(technical).toHaveLength(10);
    expect(technical.map(({ declaration }) => admitCoreSearchStaffUnit(declaration).kind)).toStrictEqual(
      technical.map(() => 'nothing-to-search'),
    );
  });

  it('indexes the external keys, backends and Customer Configuration of a conflict without a legal entity', () => {
    const conflict = Schema.decodeUnknownSync(OpenFactValueInventorySourceConflictSchema)({
      authorityConfiguration: selectedConfiguration,
      conflictRef: conflictRefOf(conflictId),
      conflictType: 'FACT_VALUE',
      currentTruth: 'INDETERMINATE',
      detectedAt,
      evidence: [
        proposal(assertionOneId, 'sku-1', 'warehouse-1', '8'),
        proposal(assertionTwoId, 'sku-1', 'warehouse-1', '12'),
      ],
      revision: 1,
      scope: {
        _tag: 'STOCK_POSITION_FACT',
        customerConfigurationId,
        factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
        positionRef: { moduleId, resourceId: positionId, resourceType: 'commerce.inventory.stock-position', tenantId },
        unitRef: {
          moduleId: 'commerce.catalog',
          resourceId: unitId,
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        },
      },
      status: 'OPEN',
    });
    const entry = inventorySourceConflictStaffEntry(conflict);
    expect(entry.columns).toStrictEqual({
      listAccess: { recordKey: conflictId, teamIds: [] },
      unit: inventorySourceConflictStaffIndexUnit,
    });
    expect(entry.version).toBe('1');
    expect(entry.title).toBe('fact value sku-1 warehouse-1');
    expect(entry.structured.codes.map(({ kind, value }) => [kind, value])).toStrictEqual([
      ['backend-id', SELECTED_BACKEND],
      ['customer-configuration-id', customerConfigurationId],
      ['external-value', 'sku-1'],
      ['external-value', 'warehouse-1'],
    ]);
    expect(entry.structured.fields.map(({ role, text }) => [role, text])).toStrictEqual([
      ['title', 'fact value'],
      ['secondary', 'open'],
    ]);
    expect(inventorySourceConflictStaffEntry(conflict, '7')).toStrictEqual({ ...entry, rebuildEpoch: '7' });
  });

  it.effect('writes a registered conflict and its resolution in the commits that append them', () =>
    Effect.gen(function* registerAndResolve() {
      const world = makeWorld();
      yield* rebuildInventorySourceConflictStaffIndex({ scope: tenantScope, transact: transactOf(world) });

      yield* world.transact((transaction) => conflictServiceOf(transaction).register(backendCandidate(conflictId)));
      expect(yield* world.read({ code: ATTEMPTED_BACKEND }, tenantWideReader, tenantScope)).toStrictEqual([conflictId]);
      expect(yield* world.read({ code: customerConfigurationId }, tenantWideReader, tenantScope)).toStrictEqual([
        conflictId,
      ]);
      expect(yield* world.read({ text: 'open' }, tenantWideReader, tenantScope)).toStrictEqual([conflictId]);

      yield* world.transact((transaction) =>
        conflictServiceOf(transaction).resolve(resolution(conflictId, 1), resolver),
      );
      expect((yield* world.committed(conflictId))?.status).toBe('RESOLVED');
      expect(yield* world.read({ text: 'open' }, tenantWideReader, tenantScope)).toStrictEqual([]);
      expect(yield* world.read({ text: 'resolved' }, tenantWideReader, tenantScope)).toStrictEqual([conflictId]);
      expect(yield* world.read({ text: 'backend' }, tenantWideReader, tenantScope)).toStrictEqual([conflictId]);
    }),
  );

  it.effect('shows a conflict only under a tenant-wide decision, also to a company-selected request', () =>
    Effect.gen(function* tenantScopedVisibility() {
      const world = makeWorld();
      yield* rebuildInventorySourceConflictStaffIndex({ scope: tenantScope, transact: transactOf(world) });
      yield* world.transact((transaction) => conflictServiceOf(transaction).register(backendCandidate(conflictId)));

      const companyOnly = decision({ legalEntityIds: [companyA], tenantWide: false });
      expect(yield* world.read({ code: SELECTED_BACKEND }, companyOnly, tenantScope)).toStrictEqual([]);
      expect(yield* world.read({ code: SELECTED_BACKEND }, companyOnly, companyScope)).toStrictEqual([]);
      expect(yield* world.read({ code: SELECTED_BACKEND }, { units: [] }, tenantScope)).toStrictEqual([]);
      expect(yield* world.read({ code: SELECTED_BACKEND }, tenantWideReader, companyScope)).toStrictEqual([conflictId]);
    }),
  );

  it.effect('commits neither the conflict nor its entry when the staff write or the owner append is refused', () =>
    Effect.gen(function* atomicCommit() {
      // A writer bound to another module: Core refuses every Inventory entry.
      const refusing = makeWorld('commerce.order');
      const refused = yield* Effect.flip(
        refusing.transact((transaction) => conflictServiceOf(transaction).register(backendCandidate(conflictId))),
      );
      expect(Schema.is(InventorySourceConflictUnavailable)(refused)).toBe(true);
      expect(yield* refusing.committed(conflictId)).toBeUndefined();

      const world = makeWorld();
      yield* rebuildInventorySourceConflictStaffIndex({ scope: tenantScope, transact: transactOf(world) });
      yield* world.transact((transaction) => conflictServiceOf(transaction).register(backendCandidate(conflictId)));
      // A resolution the owner refuses (stale revision) writes no resolved entry.
      const stale = yield* Effect.flip(
        world.transact((transaction) => conflictServiceOf(transaction).resolve(resolution(conflictId, 2), resolver)),
      );
      expect(Schema.is(InventorySourceConflictRejected)(stale)).toBe(true);
      expect((yield* world.committed(conflictId))?.status).toBe('OPEN');
      expect(yield* world.read({ text: 'resolved' }, tenantWideReader, tenantScope)).toStrictEqual([]);
      expect(yield* world.read({ text: 'open' }, tenantWideReader, tenantScope)).toStrictEqual([conflictId]);
    }),
  );

  it.effect('rebuilds conflicts appended before the unit served and keeps serving when a page fails', () =>
    Effect.gen(function* rebuild() {
      const world = makeWorld();
      // Appended before the unit has any epoch: Core stores nothing for them yet.
      yield* world.transact((transaction) => conflictServiceOf(transaction).register(backendCandidate(conflictId)));
      yield* world.transact((transaction) =>
        conflictServiceOf(transaction).register(backendCandidate(otherConflictId)),
      );
      expect(yield* world.read({ code: SELECTED_BACKEND }, tenantWideReader, tenantScope)).toStrictEqual([]);

      yield* rebuildInventorySourceConflictStaffIndex({ pageSize: 1, scope: tenantScope, transact: transactOf(world) });
      expect((yield* world.read({ code: SELECTED_BACKEND }, tenantWideReader, tenantScope)).toSorted()).toStrictEqual([
        conflictId,
        otherConflictId,
      ]);

      yield* world.transact((transaction) =>
        conflictServiceOf(transaction).resolve(resolution(conflictId, 1), resolver),
      );
      // The second page fails: the rebuild stops before its flip and the serving epoch stays served.
      let pages = 0;
      const failing: InventorySourceConflictStaffTransact<InventorySourceConflictUnavailable> = (scope, work) => {
        pages += 1;
        return pages === 3 ? Effect.fail(unavailable('page failed')) : transactOf(world)(scope, work);
      };
      const failure = yield* Effect.flip(
        rebuildInventorySourceConflictStaffIndex({ pageSize: 1, scope: tenantScope, transact: failing }),
      );
      expect(Schema.is(InventorySourceConflictUnavailable)(failure)).toBe(true);
      expect(yield* world.read({ text: 'resolved' }, tenantWideReader, tenantScope)).toStrictEqual([conflictId]);
      expect(yield* world.read({ text: 'open' }, tenantWideReader, tenantScope)).toStrictEqual([otherConflictId]);
    }),
  );

  it.effect('refuses a company-scoped rebuild before opening an epoch', () =>
    Effect.gen(function* companyRebuild() {
      const world = makeWorld();
      const failure = yield* Effect.flip(
        rebuildInventorySourceConflictStaffIndex({ scope: companyScope, transact: transactOf(world) }),
      );
      expect(Schema.is(InventorySourceConflictUnavailable)(failure)).toBe(true);
    }),
  );
});
