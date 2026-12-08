import type { OperationalScope } from '@app/core-runtime';
import { defineScopedRoutine } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochCommandInput,
  CoreSearchStaffEpochState,
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { StorefrontApplicationIdSchema, StorefrontChannelSchema } from '@app/storefront-registry-contracts';
import { Effect, Schema } from 'effect';

import { StorefrontApplicationLifecycleSchema } from '../../shared/action-contracts.ts';
import { StorefrontApplicationRefSchema } from '../../shared/resources/storefront-application.ts';

/*
 * The Storefront application unit of the OntOS Search staff corpus (F-3, F-4, F-8).
 *
 * A Storefront application belongs to its Tenant and never to a Legal Entity. Every governed staff
 * read of it (Read Current Storefront Application, `legalEntityScope: 'optional'`) is decided on
 * the read-current grant alone: no row selector and no field grant varies by caller. So its
 * complete staff visibility is the record key under the read's company scope; the unit is
 * registered `optional` and every entry is written without a legal entity, visible exactly to a
 * caller the read's decision admits tenant-wide. The storefront client and machine callers the
 * read also admits are not staff and take no part in the corpus.
 *
 * The entry is the application's head revision (`storefront_applications.current_revision`): the
 * Storefront slug (title and hit title), and its allowed channels and lifecycle (secondary text).
 * Its version and source revision are the head revision number, which grows with every Register
 * and Revise, and its
 * content depends on that immutable revision alone, so a live write and a rebuild backfill of one
 * revision are the same content. An application is never deleted and keeps its slug; a suspended
 * or retired one stays findable with its lifecycle, so no owner change tombstones an entry. Client
 * binding changes touch no indexed fact and no visibility.
 */

const ownerModuleKey = 'commerce.storefront-registry';

/** The staff search unit of Storefront applications; only this module writes its entries. */
export const storefrontApplicationStaffIndexUnit = {
  moduleId: ownerModuleKey,
  resourceType: 'commerce.storefront-registry.storefront-application',
  writerModuleKey: ownerModuleKey,
} as const;

/** Rows of one rebuild page; each page is read and backfilled in its own short owner transaction. */
export const STOREFRONT_APPLICATION_STAFF_INDEX_PAGE_SIZE = 200;

const SHOWN = { display: true, match: true } as const;
const DECODE_OPTIONS = { onExcessProperty: 'error' } as const;
const SOURCE_UNAVAILABLE = 'The Storefront application staff search source is temporarily unavailable';
const OUTSIDE_SCOPE = 'The Storefront application staff search source row is outside the scope of its transaction';
const SCOPE_MISMATCH = 'The Storefront application staff search transaction does not run in the requested scope';

/** The staff index could not read its owner source or write the staff corpus; the owner's change fails with it. */
export class StorefrontApplicationStaffIndexUnavailable extends Schema.TaggedError<StorefrontApplicationStaffIndexUnavailable>()(
  'StorefrontApplicationStaffIndexUnavailable',
  { reason: Schema.String },
) {}

const unavailable = (reason: string, cause?: unknown): StorefrontApplicationStaffIndexUnavailable => {
  const failure = new StorefrontApplicationStaffIndexUnavailable({ reason });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

/** What a staff index operation of this unit fails with: its owner source, or the Core staff writer. */
export type StorefrontApplicationStaffIndexFailure =
  | CoreSearchStaffWriteFailure
  | StorefrontApplicationStaffIndexUnavailable;

/** The head revision of one application, exactly as the owner persisted it. */
export const StorefrontApplicationStaffIndexSourceSchema = Schema.Struct({
  allowedChannels: Schema.Array(StorefrontChannelSchema),
  lifecycle: StorefrontApplicationLifecycleSchema,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  storefrontAppId: StorefrontApplicationIdSchema,
  storefrontApplicationId: StorefrontApplicationRefSchema.fields.resourceId,
  tenantId: StorefrontApplicationRefSchema.fields.tenantId,
});
export type StorefrontApplicationStaffIndexSource = typeof StorefrontApplicationStaffIndexSourceSchema.Type;
const decodeSources = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ payload: StorefrontApplicationStaffIndexSourceSchema })),
);

/** One application (`storefrontApplicationId`) or one keyset page after `afterStorefrontApplicationId`. */
interface HeadsReadInput {
  readonly afterStorefrontApplicationId?: string;
  readonly limit: number;
  readonly storefrontApplicationId?: string;
}

/** The head revisions of the transaction's Tenant's applications, in ascending application id. */
const readHeadsRoutine = defineScopedRoutine({
  name: 'read_storefront_application_staff_index_heads',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ payload: Schema.Unknown }),
  routineKey: 'storefront-application-staff-index.read-heads',
  schema: 'storefront_registry',
});

/**
 * The upsert of one application's head revision: its slug as the title, its allowed channels and
 * lifecycle as secondary text, its record key, and no legal entity.
 */
export const storefrontApplicationStaffIndexUpsert = (
  source: StorefrontApplicationStaffIndexSource,
): Extract<CoreSearchStaffEntryWriteInput, { readonly kind: 'upsert' }> => {
  const version = String(source.revision);
  const text = (role: 'secondary' | 'title', fact: string, value: string) => ({
    role,
    source: { fact, grants: SHOWN, revision: version },
    text: value,
  });
  return {
    columns: {
      listAccess: { recordKey: source.storefrontApplicationId, teamIds: [] },
      unit: storefrontApplicationStaffIndexUnit,
    },
    kind: 'upsert',
    resourceId: source.storefrontApplicationId,
    sourceRevision: version,
    structured: {
      codes: [],
      facets: [],
      fields: [
        text('title', 'storefront-app-id', source.storefrontAppId),
        text('secondary', 'allowed-channels', source.allowedChannels.join(' ')),
        text('secondary', 'lifecycle', source.lifecycle),
      ],
      members: [],
      metrics: [],
    },
    title: source.storefrontAppId,
    version,
  };
};

/** The transaction runs exactly in `scope`: the same Tenant and the same Legal Entity, or none. */
const requireScope = (
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
): Effect.Effect<void, StorefrontApplicationStaffIndexUnavailable> =>
  transaction.scope.tenantId === scope.tenantId && transaction.scope.legalEntityId === scope.legalEntityId
    ? Effect.void
    : Effect.fail(unavailable(SCOPE_MISMATCH));

/** The head rows the owner routine answers on `transaction`; a row of another Tenant fails, it is never restamped. */
const readHeads = Effect.fn('StorefrontApplicationStaffIndex.readHeads')(function* readHeads(
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  input: HeadsReadInput,
) {
  const rows = yield* requireScope(transaction, scope).pipe(
    Effect.andThen(transaction.invoke(readHeadsRoutine, [input])),
    Effect.mapError((cause) => unavailable(SOURCE_UNAVAILABLE, cause)),
  );
  const sources = yield* decodeSources(rows, DECODE_OPTIONS).pipe(
    Effect.mapError((cause) => unavailable(SOURCE_UNAVAILABLE, cause)),
  );
  if (sources.some(({ payload }) => payload.tenantId !== transaction.scope.tenantId)) {
    return yield* unavailable(OUTSIDE_SCOPE);
  }
  return sources.map(({ payload }) => payload);
});

/** The writer Core binds to this module for exactly `transaction`. */
const writerFor = Effect.fn('StorefrontApplicationStaffIndex.writerFor')(function* writerFor(
  transaction: CoreSearchStaffWriterTransaction,
): Effect.fn.Return<CoreSearchStaffWriterService, CoreSearchStaffWriteFailure, CoreSearchStaffWriters> {
  const writers = yield* CoreSearchStaffWriters;
  return yield* writers.forTransaction(transaction);
});

/** One committed Register or Revise: the application and the head revision its command wrote. */
export interface StorefrontApplicationStaffIndexWrite {
  readonly revision: number;
  /** The trusted scope of the command; the transaction must be installed for exactly it. */
  readonly scope: OperationalScope;
  readonly storefrontApplicationId: string;
  /** The owner's already open business transaction. */
  readonly transaction: CoreSearchStaffWriterTransaction;
}

/**
 * Writes the entry of the application at the head revision its command just wrote, read back on
 * the same business transaction and written through the staff writer of that transaction, so the
 * corpus changes in the commit that changes the application. Any failure, a missing provisioning
 * (`CoreSearchStaffNotProvisioned`) included, fails the owner's change.
 */
export const indexStorefrontApplication = Effect.fn('StorefrontApplicationStaffIndex.index')(
  function* indexStorefrontApplication(write: StorefrontApplicationStaffIndexWrite) {
    const { revision, scope, storefrontApplicationId, transaction } = write;
    const sources = yield* readHeads(transaction, scope, { limit: 1, storefrontApplicationId });
    const [source] = sources;
    if (
      source === undefined ||
      sources.length !== 1 ||
      source.storefrontApplicationId !== storefrontApplicationId ||
      source.revision !== revision
    ) {
      return yield* unavailable('The written Storefront application revision is not the one its transaction answers');
    }
    const writer = yield* writerFor(transaction);
    return yield* writer.write(storefrontApplicationStaffIndexUpsert(source), scope);
  },
);

/**
 * Opens one short owner transaction installed for exactly `scope`, runs `use` in it and commits on
 * success; a failure of `use` or of the driver (`DriverError`) rolls the transaction back.
 */
export type StorefrontApplicationStaffIndexTransactionRunner<DriverError, DriverRequirements> = <Value, Failure>(
  scope: OperationalScope,
  use: (transaction: CoreSearchStaffWriterTransaction) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
) => Effect.Effect<Value, DriverError | Failure, DriverRequirements>;

/** What the governed rebuild driver supplies. */
export interface StorefrontApplicationStaffIndexRebuild<DriverError, DriverRequirements> {
  /** The trusted tenant-wide scope of the rebuild. */
  readonly scope: OperationalScope;
  readonly transaction: StorefrontApplicationStaffIndexTransactionRunner<DriverError, DriverRequirements>;
}

/** The input of the keyset page after `after`; the first page names no key. */
const pageAfter = (after: string | undefined): HeadsReadInput =>
  after === undefined
    ? { limit: STOREFRONT_APPLICATION_STAFF_INDEX_PAGE_SIZE }
    : { afterStorefrontApplicationId: after, limit: STOREFRONT_APPLICATION_STAFF_INDEX_PAGE_SIZE };

/** The ids of one page are strictly ascending after `after` and at most one page long. */
const isOrderedPage = (ids: readonly string[], after: string | undefined): boolean =>
  ids.length <= STOREFRONT_APPLICATION_STAFF_INDEX_PAGE_SIZE &&
  ids.every((id, index) => id > (index === 0 ? (after ?? '') : (ids[index - 1] ?? '')));

/**
 * One page of head revisions after `after`, read on the owner transaction of the rebuild scope and
 * backfilled into the building epoch through the writer of that same transaction.
 */
const backfillPage = Effect.fn('StorefrontApplicationStaffIndex.backfillPage')(function* backfillPage(
  owner: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  buildingEpoch: string,
  after: string | undefined,
) {
  const heads = yield* readHeads(owner, scope, pageAfter(after));
  const writer = yield* writerFor(owner);
  const backfill = (head: StorefrontApplicationStaffIndexSource) =>
    writer.write({ ...storefrontApplicationStaffIndexUpsert(head), rebuildEpoch: buildingEpoch }, scope);
  yield* Effect.forEach(heads, backfill, { concurrency: 1, discard: true });
  return heads.map(({ storefrontApplicationId }) => storefrontApplicationId);
});

/**
 * Reads keyset pages from the start until a short page; each page must answer ids strictly after
 * the previous page's last id, at most one page long.
 */
const scanPages = <Failure, Requirements>(
  page: (after: string | undefined) => Effect.Effect<readonly string[], Failure, Requirements>,
): Effect.Effect<void, Failure | StorefrontApplicationStaffIndexUnavailable, Requirements> => {
  const step = (
    after?: string,
  ): Effect.Effect<void, Failure | StorefrontApplicationStaffIndexUnavailable, Requirements> =>
    page(after).pipe(
      Effect.flatMap((ids) => {
        if (!isOrderedPage(ids, after)) {
          return Effect.fail(unavailable('The Storefront application staff search source answered an unordered page'));
        }
        const last = ids.at(-1);
        return ids.length < STOREFRONT_APPLICATION_STAFF_INDEX_PAGE_SIZE || last === undefined
          ? Effect.void
          : step(last);
      }),
    );
  return step();
};

/** The epoch command of the rebuild, on the owner transaction of the rebuild scope. */
const changeEpoch = Effect.fn('StorefrontApplicationStaffIndex.changeEpoch')(function* changeEpoch(
  owner: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  command: CoreSearchStaffEpochCommandInput,
) {
  yield* requireScope(owner, scope);
  const writer = yield* writerFor(owner);
  return yield* writer.changeEpoch(command, scope);
});

/**
 * Rebuilds the unit into a new unit epoch under the trusted tenant-wide scope: commits the opened
 * epoch first, then reads every application's head revision in short keyset-paged transactions and
 * backfills it into the opened epoch from the same transaction, and only after the last page serves
 * the epoch by compare-and-set on the epoch it replaces. Applications changed meanwhile reach the
 * new epoch as live writes, which a stale backfill never replaces. A source failure, a row outside
 * the Tenant, an unordered page or a lost compare-and-set leaves the serving epoch untouched.
 */
export const rebuildStorefrontApplicationStaffIndex = Effect.fn('StorefrontApplicationStaffIndex.rebuild')(
  function* rebuildStorefrontApplicationStaffIndex<DriverError, DriverRequirements>(
    rebuild: StorefrontApplicationStaffIndexRebuild<DriverError, DriverRequirements>,
  ): Effect.fn.Return<
    CoreSearchStaffEpochState,
    DriverError | StorefrontApplicationStaffIndexFailure,
    DriverRequirements
  > {
    const { scope, transaction } = rebuild;
    if (scope.legalEntityId !== undefined) {
      return yield* unavailable('A Storefront application staff search rebuild runs under a tenant-wide scope');
    }
    const unit = storefrontApplicationStaffIndexUnit;
    const { buildingEpoch, servingEpoch } = yield* transaction(scope, (owner) =>
      changeEpoch(owner, scope, { kind: 'begin', unit }),
    );
    if (buildingEpoch === undefined) {
      return yield* unavailable('The Storefront application staff search rebuild did not open an epoch');
    }
    yield* scanPages((after) => transaction(scope, (owner) => backfillPage(owner, scope, buildingEpoch, after)));
    return yield* transaction(scope, (owner) =>
      changeEpoch(owner, scope, { expectedEpoch: servingEpoch, kind: 'flip', nextEpoch: buildingEpoch, unit }),
    );
  },
);
