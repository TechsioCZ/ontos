import type { OperationalScope } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochState,
  CoreSearchStaffUnitInput,
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import type { CoreSearchStructuredDocumentInput } from '@app/core-runtime/search/structured/contracts';
import { Array as EffectArray, Context, Effect, Order, Schema } from 'effect';

import { PriceGroupPersistenceUnavailable } from '../../shared/domain/price-group-errors.ts';
import { priceGroupResourceDescriptor } from '../../shared/resources/price-group.ts';
import type { PriceGroupCatalogPersistence } from '../persistence/price-group-catalog-persistence.ts';
import { priceGroupCatalogPersistenceFromRoutineInvoker } from '../persistence/price-group-catalog-persistence.ts';
import {
  PRICE_GROUP_STAFF_INDEX_SOURCE_LIMIT,
  priceGroupStaffIndexSourceForTransaction,
} from '../persistence/price-group-staff-index-source.ts';
import type {
  PriceGroupStaffIndexSource,
  PriceGroupStaffIndexSourceTransaction,
  PriceGroupStaffRevision,
  PriceGroupStaffState,
} from '../persistence/price-group-staff-index-source.ts';

/*
 * The Price Group unit of the OntOS Search staff corpus (F-3, F-8). A Price Group belongs to the
 * one implicit catalog of its Tenant: every read and change is Tenant-scoped and refuses a legal
 * entity (`legalEntityScope: 'forbidden'`, O67-Q2), and one access gate decides the capability for
 * every Price Group of the Tenant; no row restriction and no field grant varies by caller. So the
 * unit is tenant-scoped: its entries carry no legal entity and are visible exactly to a caller the
 * unit's LIST decision admits tenant-wide; the record key is the only row dimension.
 *
 * The entry is a function of committed owner state, never of the clock: the immutable business code
 * (an exact identifier code) and every accepted definition revision in revision order (its display
 * name as title text, its classification purpose as secondary text and its description as body
 * text, one occurrence per revision with that revision's identity). Which revision is current
 * follows from effective periods at read time, so the corpus holds all of them and the governed
 * definition read remains the exact lookup of the current one. The hit title is the display name
 * of the latest accepted revision and the version its revision number: only creating a Price Group
 * and accepting a definition revision change the entry, both in their own business transaction. A
 * retirement changes no indexed fact and no visibility (a retired Price Group stays readable), and
 * a Price Group is never deleted, so no entry is ever tombstoned.
 */

/** The staff search unit of Price Groups; only the Price Group Catalog writes its entries. */
export const priceGroupStaffIndexUnit = {
  moduleId: priceGroupResourceDescriptor.owningModuleId,
  resourceType: priceGroupResourceDescriptor.key,
  writerModuleKey: priceGroupResourceDescriptor.owningModuleId,
} as const satisfies CoreSearchStaffUnitInput;

type StaffIndexUpsert = Extract<CoreSearchStaffEntryWriteInput, { readonly kind: 'upsert' }>;
type StaffIndexField = CoreSearchStructuredDocumentInput['fields'][number];

const BUSINESS_CODE = 'business-code';
/** Every Price Group value is matched and shown for every caller who sees the Price Group. */
const GRANTED = { display: true, match: true } as const;
const revisionOrder = Order.mapInput(Order.Number, ({ revisionNumber }: PriceGroupStaffRevision) => revisionNumber);

/** One occurrence per accepted revision of one owner field, with that revision's identity. */
const revisionTexts = (
  role: string,
  fact: string,
  revisions: readonly PriceGroupStaffRevision[],
  text: (revision: PriceGroupStaffRevision) => string,
): readonly StaffIndexField[] =>
  revisions.map((revision) => ({
    role,
    source: {
      fact,
      grants: GRANTED,
      locus: revision.definitionRevisionId,
      revision: String(revision.revisionNumber),
    },
    text: text(revision),
  }));

/**
 * The staff entry of one Price Group from its committed owner state: no legal entity (the unit is
 * tenant-scoped), the Price Group id as record key, and the facts of every accepted revision.
 */
export const priceGroupStaffIndexUpsert = (state: PriceGroupStaffState): StaffIndexUpsert => {
  const revisions = EffectArray.sort(state.revisions, revisionOrder);
  const latest = EffectArray.lastNonEmpty(revisions);
  const version = String(latest.revisionNumber);
  return {
    columns: {
      listAccess: { recordKey: state.priceGroupId, teamIds: [] },
      unit: priceGroupStaffIndexUnit,
    },
    kind: 'upsert',
    resourceId: state.priceGroupId,
    sourceRevision: latest.definitionRevisionId,
    structured: {
      codes: [
        {
          kind: BUSINESS_CODE,
          source: { fact: BUSINESS_CODE, grants: GRANTED, revision: version },
          state: 'current',
          target: state.priceGroupId,
          value: state.businessCode,
        },
      ],
      facets: [],
      fields: [
        ...revisionTexts('title', 'display-name', revisions, ({ displayName }) => displayName),
        ...revisionTexts(
          'secondary',
          'classification-purpose',
          revisions,
          (revision) => revision.classificationPurpose,
        ),
        ...revisionTexts('body', 'description', revisions, ({ description }) => description),
      ],
      members: [],
      metrics: [],
    },
    title: latest.displayName,
    version,
  };
};

const unavailable = (reason: string, cause?: unknown): PriceGroupPersistenceUnavailable => {
  const failure = new PriceGroupPersistenceUnavailable({
    code: 'price_group_persistence_unavailable',
    reason,
    retryable: true,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const isNotProvisioned = Schema.is(CoreSearchStaffNotProvisioned);

/**
 * A staff write that failed fails the owner's change, so the Price Group and its entry commit or
 * roll back together. A corpus Core has not provisioned for the Tenant is reported as such, for the
 * operator to activate the module for the Tenant; it is never a skipped write.
 */
const staffWriteUnavailable = (cause: unknown): PriceGroupPersistenceUnavailable =>
  isNotProvisioned(cause)
    ? unavailable(
        'The OntOS Search staff corpus is not provisioned for Price Groups in this Tenant; activate the module for the Tenant',
        cause,
      )
    : unavailable('The Price Group staff search entry was not written', cause);

/** One Core staff writer operation; it runs on the writer bound to the business transaction. */
type StaffWrite<Value> = Effect.Effect<Value, CoreSearchStaffWriteFailure, CoreSearchStaffWriter>;

/** The Core staff writer of one business transaction, resolved only when an indexed fact changes. */
type StaffWriterOfTransaction = ReturnType<CoreSearchStaffWritersService['forTransaction']>;

/** Runs `write` on the writer of its transaction; its failure fails the owner's transaction. */
const onWriter = <Value>(
  writer: StaffWriterOfTransaction,
  write: StaffWrite<Value>,
): Effect.Effect<Value, PriceGroupPersistenceUnavailable> =>
  writer.pipe(
    Effect.flatMap((service) => write.pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, service)))),
    Effect.mapError(staffWriteUnavailable),
  );

/** Upserts the entries of the given Price Group states, one after the other. */
const upsertStates = Effect.fn('PriceGroupStaffIndex.upsertStates')(function* upsertStates(
  states: readonly PriceGroupStaffState[],
  scope: OperationalScope,
  rebuildEpoch?: string,
): Effect.fn.Return<void, CoreSearchStaffWriteFailure, CoreSearchStaffWriter> {
  const writer = yield* CoreSearchStaffWriter;
  yield* Effect.forEach(
    states.map(priceGroupStaffIndexUpsert),
    (upsert) => writer.write(rebuildEpoch === undefined ? upsert : { ...upsert, rebuildEpoch }, scope),
    { concurrency: 1, discard: true },
  );
});

/** Opens or serves a rebuild epoch of the unit. */
const changeEpoch = Effect.fn('PriceGroupStaffIndex.changeEpoch')(function* changeEpoch(
  command: Parameters<CoreSearchStaffWriterService['changeEpoch']>[0],
  scope: OperationalScope,
): Effect.fn.Return<CoreSearchStaffEpochState, CoreSearchStaffWriteFailure, CoreSearchStaffWriter> {
  const writer = yield* CoreSearchStaffWriter;
  return yield* writer.changeEpoch(command, scope);
});

/**
 * The Price Group persistence of the changing Actions: a created Price Group and an accepted
 * definition revision write the Price Group's staff entry, from the owner state the change left,
 * through the staff writer of the same business transaction. A refused change writes nothing; an
 * idempotent replay writes the unchanged entry again, which Core answers as a replay.
 */
export const indexPriceGroupWrites = (
  persistence: PriceGroupCatalogPersistence,
  source: PriceGroupStaffIndexSource,
  scope: OperationalScope,
  writer: StaffWriterOfTransaction,
): PriceGroupCatalogPersistence => {
  const index = (priceGroupId: string) =>
    Effect.flatMap(source.states([priceGroupId]), (states) => onWriter(writer, upsertStates(states, scope)));
  const indexed: PriceGroupCatalogPersistence = {
    ...persistence,
    createDefinitionRevision: (input) =>
      Effect.tap(persistence.createDefinitionRevision(input), ({ priceGroupRef }) => index(priceGroupRef.resourceId)),
    createPriceGroup: (input) =>
      Effect.tap(persistence.createPriceGroup(input), ({ businessResult }) =>
        index(businessResult.identity.priceGroupRef.resourceId),
      ),
  };
  return Object.freeze(indexed);
};

/**
 * The service factory of the Actions that create a Price Group or accept a definition revision:
 * the owner persistence of the Action transaction, whose changes write the staff entry through the
 * Core staff writer of that very transaction.
 */
export const priceGroupCatalogWriteServiceFactory = Effect.fn('PriceGroupStaffIndex.writeServiceFactory')(
  function* priceGroupCatalogWriteServiceFactory(
    transaction: PriceGroupStaffIndexSourceTransaction,
    scope: OperationalScope,
  ): Effect.fn.Return<PriceGroupCatalogPersistence, never, CoreSearchStaffWriters> {
    const writers = yield* CoreSearchStaffWriters;
    return indexPriceGroupWrites(
      priceGroupCatalogPersistenceFromRoutineInvoker(transaction, scope),
      priceGroupStaffIndexSourceForTransaction(transaction),
      scope,
      writers.forTransaction(transaction),
    );
  },
);

/**
 * Opens one owner transaction of `scope` (Core's scope opener over the owner database), runs `work`
 * on its scoped executor and commits only when `work` succeeds.
 */
export type PriceGroupStaffIndexTransact<OpenError> = <Value, Failure>(
  scope: OperationalScope,
  work: (transaction: PriceGroupStaffIndexSourceTransaction) => Effect.Effect<Value, Failure>,
) => Effect.Effect<Value, Failure | OpenError>;

/** What the host mounting the rebuild supplies: the Tenant scope and its transaction opener. */
export interface PriceGroupStaffIndexRebuildInput<OpenError> {
  readonly pageSize?: number | undefined;
  /** The Tenant scope of the rebuild; Price Groups never carry a legal entity. */
  readonly scope: OperationalScope;
  readonly transact: PriceGroupStaffIndexTransact<OpenError>;
}

/**
 * Rebuilds the Price Group unit into a new unit epoch (the owner rebuild entry point a host
 * mounts). `begin` commits in its own Tenant transaction first; only then the owner is read: every
 * Price Group of the Tenant in Price Group id order, one keyset page per short transaction, each
 * backfilled into the building epoch at its own version. A change committed after `begin` reaches
 * the building epoch as a live write and Core never lets an older backfill replace it. After the
 * last page a Tenant transaction serves the building epoch by compare-and-set on the serving one.
 * Any failure, a row outside its page or a lost compare-and-set leaves the serving epoch as it was.
 */
export const rebuildPriceGroupStaffIndex = Effect.fn('PriceGroupStaffIndex.rebuild')(
  function* rebuildPriceGroupStaffIndex<OpenError>(input: PriceGroupStaffIndexRebuildInput<OpenError>) {
    const { scope, transact } = input;
    const pageSize = input.pageSize ?? PRICE_GROUP_STAFF_INDEX_SOURCE_LIMIT;
    if (scope.legalEntityId !== undefined) {
      return yield* unavailable('The Price Group staff search rebuild runs in the Tenant scope');
    }
    const writers = yield* CoreSearchStaffWriters;
    const { buildingEpoch, servingEpoch } = yield* transact(scope, (transaction) =>
      onWriter(
        writers.forTransaction(transaction),
        changeEpoch({ kind: 'begin', unit: priceGroupStaffIndexUnit }, scope),
      ),
    );
    if (buildingEpoch === undefined) {
      return yield* unavailable('The Price Group staff search rebuild did not open an epoch');
    }
    /** Backfills one page of one transaction; answers the Price Group id the next page continues after. */
    const backfillPage = Effect.fn('PriceGroupStaffIndex.backfillPage')(function* backfillPage(
      transaction: PriceGroupStaffIndexSourceTransaction,
      after: string | undefined,
    ) {
      const states = yield* priceGroupStaffIndexSourceForTransaction(transaction).page(after, pageSize);
      yield* onWriter(writers.forTransaction(transaction), upsertStates(states, scope, buildingEpoch));
      return states.length < pageSize ? undefined : states.at(-1)?.priceGroupId;
    });
    /** Backfills every page after `after`, each after the last Price Group of the one before. */
    const backfillFrom = (after?: string): Effect.Effect<void, PriceGroupPersistenceUnavailable | OpenError> =>
      transact(scope, (transaction) => backfillPage(transaction, after)).pipe(
        Effect.flatMap((next) => (next === undefined ? Effect.void : backfillFrom(next))),
      );
    yield* backfillFrom();
    return yield* transact(scope, (transaction) =>
      onWriter(
        writers.forTransaction(transaction),
        changeEpoch(
          { expectedEpoch: servingEpoch, kind: 'flip', nextEpoch: buildingEpoch, unit: priceGroupStaffIndexUnit },
          scope,
        ),
      ),
    );
  },
);
