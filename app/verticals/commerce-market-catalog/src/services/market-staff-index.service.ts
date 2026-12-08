import type { OperationalScope } from '@app/core-runtime';
import { defineScopedRoutine } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriterTransaction } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { Context, Effect, Schema } from 'effect';

import { MarketDefinitionSchema, SellingLegalEntityRefSchema } from '../../shared/market-contracts.ts';
import { MarketDefinitionRevisionRefSchema } from '../../shared/resources/market-definition-revision.ts';
import { MarketRefSchema } from '../../shared/resources/market.ts';
import {
  backfillMarketsStaffIndexEntry,
  beginMarketsStaffIndexRebuild,
  flipMarketsStaffIndexRebuild,
  upsertMarketsStaffIndexEntry,
} from '../search/markets.staff-index.ts';
import type { MarketsStaffIndexEntry, MarketsStaffIndexValue } from '../search/markets.staff-index.ts';

/*
 * The Market unit of the OntOS staff corpus (`commerce.market-catalog.market`, registered in the
 * module manifest by the staff index generator).
 *
 * Staff visibility of a Market is complete in the dimensions Core Access evaluates: every governed
 * staff read of a Market is decided on its selling Legal Entity and the read permission alone (no
 * row selector, no field grant), and the seller of a Market never changes. The unit is indexed with
 * its legal entity and record key, and every indexed value is shown to every staff caller who may
 * read the Market.
 *
 * A Market is indexed as its head, the definition revision `markets.current_definition_revision_id`
 * names: the Market code (exact identifier and hit title), the purpose (title text), and its
 * jurisdictions, channels and supported locales (secondary text). The entry version is the
 * definition revision number, which grows with every change of those facts, and its content
 * depends on that immutable revision alone, so a live write and a rebuild backfill of one revision
 * are the same content. A lifecycle change or a Storefront association changes no indexed fact. A
 * Market is never deleted and never leaves its selling Legal Entity, so no owner change tombstones
 * it; a suspended or retired Market stays findable like its history.
 *
 * The other resource types of the module have nothing to search of their own: the catalog root is
 * the completeness anchor of the Tenant catalog, a definition revision is the history of its Market
 * (the head is indexed as the Market), and a Storefront association is a link reached through its
 * Market.
 *
 * Every owner read here is bound to the transaction it runs in: a row is projected only when its
 * Market, definition revision and selling Legal Entity belong to the transaction's Tenant and the
 * seller is the transaction's Legal Entity; anything else fails, it is never restamped with the
 * destination scope.
 */

const ownerModuleKey = 'commerce.market-catalog';
const routineSchema = 'commerce_market_catalog';
const TENANT_PARAMETER = { source: 'tenantId', type: 'uuid' } as const;
const INPUT_PARAMETER = { source: 'input', type: 'jsonb' } as const;
const SELLER_PARAMETERS = [TENANT_PARAMETER, { source: 'legalEntityId', type: 'uuid' }, INPUT_PARAMETER] as const;
const PayloadRowSchema = Schema.Struct({ payload: Schema.Unknown });
const DECODE_OPTIONS = { onExcessProperty: 'error' } as const;
const SHOWN = { display: true, match: true } as const;
/** Rows of one rebuild page; each page is read and backfilled in its own short owner transaction. */
export const MARKET_STAFF_INDEX_PAGE_SIZE = 200;

const SOURCE_UNAVAILABLE = 'The Market staff search source is temporarily unavailable';
const WRITE_UNAVAILABLE = 'The Market staff search entry could not be written';
const OUTSIDE_SCOPE = 'The Market staff search source row is outside the scope of its transaction';
const SCOPE_MISMATCH = 'The Market staff search transaction does not run in the requested scope';

/** The Market staff index could not read its owner source or write the staff corpus; the owner's change fails with it. */
export class MarketStaffIndexUnavailable extends Schema.TaggedError<MarketStaffIndexUnavailable>()(
  'MarketStaffIndexUnavailable',
  { reason: Schema.String },
) {}

const unavailable = (reason: string, cause?: unknown): MarketStaffIndexUnavailable => {
  const failure = new MarketStaffIndexUnavailable({ reason });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

/**
 * One definition revision of a Market with the Market's code, exactly as the owner persisted it,
 * with the Market the revision row itself belongs to (`definitionMarketId`) and the head the
 * Market row names (`currentDefinitionRevisionId`), read in one statement.
 */
export const MarketStaffIndexSourceSchema = Schema.Struct({
  channels: MarketDefinitionSchema.fields.channels,
  currentDefinitionRevisionId: MarketDefinitionRevisionRefSchema.fields.resourceId,
  definitionMarketId: MarketRefSchema.fields.resourceId,
  definitionRevisionRef: MarketDefinitionSchema.fields.definitionRevisionRef,
  jurisdictions: MarketDefinitionSchema.fields.jurisdictions,
  marketCode: MarketDefinitionSchema.fields.marketCode,
  marketRef: MarketDefinitionSchema.fields.marketRef,
  purpose: MarketDefinitionSchema.fields.purpose,
  revision: MarketDefinitionSchema.fields.revision,
  sellingLegalEntityRef: SellingLegalEntityRefSchema,
  supportedLocales: MarketDefinitionSchema.fields.supportedLocales,
});
export type MarketStaffIndexSource = typeof MarketStaffIndexSourceSchema.Type;
const decodeSources = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ payload: MarketStaffIndexSourceSchema })),
);
const decodeSellers = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ payload: Schema.Struct({ sellingLegalEntityRef: SellingLegalEntityRefSchema }) })),
);

/** The input of the definition read: the Market and the definition revision just written. */
interface DefinitionReadInput {
  readonly definitionRevisionId: string;
  readonly marketId: string;
}
/** The input of one keyset page: rows after `after` (absent on the first page), at most `limit`. */
interface PageReadInput {
  readonly afterMarketId?: string;
  readonly afterSellerId?: string;
  readonly limit: number;
}

/**
 * The definition revision `definitionRevisionId` of the Market `marketId` in the transaction's
 * Tenant and selling Legal Entity: at most one row, read by its identity alone (no lifecycle or
 * association history).
 */
const readDefinitionRoutine = defineScopedRoutine({
  name: 'read_market_staff_index_definition',
  ownerModuleKey,
  parameters: SELLER_PARAMETERS,
  resultSchema: PayloadRowSchema,
  routineKey: 'market-staff-index.read-definition',
  schema: routineSchema,
});

/**
 * The head definition of every Market of the transaction's selling Legal Entity, in ascending
 * Market id after `afterMarketId`, at most `limit` rows.
 */
const readHeadsRoutine: typeof readDefinitionRoutine = defineScopedRoutine({
  name: 'read_market_staff_index_heads',
  ownerModuleKey,
  parameters: SELLER_PARAMETERS,
  resultSchema: PayloadRowSchema,
  routineKey: 'market-staff-index.read-heads',
  schema: routineSchema,
});

/**
 * The selling Legal Entities of the Tenant's Markets under a tenant-wide scope, in ascending id
 * after `afterSellerId`, at most `limit` rows.
 */
const readSellersRoutine = defineScopedRoutine({
  name: 'read_market_staff_index_sellers',
  ownerModuleKey,
  parameters: [TENANT_PARAMETER, INPUT_PARAMETER] as const,
  resultSchema: PayloadRowSchema,
  routineKey: 'market-staff-index.read-sellers',
  schema: routineSchema,
});

const shown = (value: string): MarketsStaffIndexValue => ({ grants: SHOWN, value });

/** The staff index entry of one Market definition revision; it depends on that immutable revision alone. */
export const marketStaffIndexEntry = (source: MarketStaffIndexSource): MarketsStaffIndexEntry => ({
  fields: {
    channels: shown(source.channels.join(' ')),
    jurisdictions: shown(source.jurisdictions.map(({ code }) => code).join(' ')),
    marketCode: [shown(source.marketCode)],
    purpose: shown(source.purpose),
    supportedLocales: shown(source.supportedLocales.join(' ')),
  },
  legalEntityId: source.sellingLegalEntityRef.resourceId,
  listAccess: { recordKey: source.marketRef.resourceId },
  resourceId: source.marketRef.resourceId,
  sourceRevision: source.definitionRevisionRef.resourceId,
  title: source.marketCode,
  version: String(source.revision),
});

/** The transaction runs exactly in `scope`: the same Tenant and the same Legal Entity, or none for a tenant-wide one. */
const requireScope = (
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
): Effect.Effect<void, MarketStaffIndexUnavailable> =>
  transaction.scope.tenantId === scope.tenantId && transaction.scope.legalEntityId === scope.legalEntityId
    ? Effect.void
    : Effect.fail(unavailable(SCOPE_MISMATCH));

/**
 * A source row of the transaction's Tenant and seller whose revision belongs to its Market and is
 * that Market's head; a row of another Tenant, seller, Market or revision is never restamped.
 */
const isBound = (transaction: CoreSearchStaffWriterTransaction, source: MarketStaffIndexSource): boolean =>
  source.marketRef.tenantId === transaction.scope.tenantId &&
  source.definitionRevisionRef.tenantId === transaction.scope.tenantId &&
  source.sellingLegalEntityRef.tenantId === transaction.scope.tenantId &&
  source.sellingLegalEntityRef.resourceId === transaction.scope.legalEntityId &&
  source.definitionMarketId === source.marketRef.resourceId &&
  source.currentDefinitionRevisionId === source.definitionRevisionRef.resourceId;

/**
 * The source rows a seller routine of the owner answers on a transaction installed for exactly
 * the seller `scope`, each bound to that transaction's Tenant and seller; any other row fails.
 */
const readBoundSources = Effect.fn('MarketStaffIndex.readSources')(function* readBoundSources(
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  routine: typeof readDefinitionRoutine,
  input: DefinitionReadInput | PageReadInput,
) {
  const rows = yield* requireScope(transaction, scope).pipe(
    Effect.andThen(scope.legalEntityId === undefined ? Effect.fail(unavailable(SCOPE_MISMATCH)) : Effect.void),
    Effect.andThen(transaction.invoke(routine, [input])),
    Effect.mapError((cause) => unavailable(SOURCE_UNAVAILABLE, cause)),
  );
  const sources = yield* decodeSources(rows, DECODE_OPTIONS).pipe(
    Effect.mapError((cause) => unavailable(SOURCE_UNAVAILABLE, cause)),
  );
  if (!sources.every(({ payload }) => isBound(transaction, payload))) {
    return yield* unavailable(OUTSIDE_SCOPE);
  }
  return sources.map(({ payload }) => payload);
});

/**
 * The definition revision a create or revise command of this transaction just wrote, read by
 * Tenant, seller, Market and revision on the owner transaction: exactly one row of that Market and
 * revision in the transaction's scope, or the command fails.
 */
export const readMarketStaffIndexDefinition = Effect.fn('MarketStaffIndex.readDefinition')(
  function* readMarketStaffIndexDefinition(
    transaction: CoreSearchStaffWriterTransaction,
    scope: OperationalScope,
    input: DefinitionReadInput,
  ) {
    const sources = yield* readBoundSources(transaction, scope, readDefinitionRoutine, input);
    const [source] = sources;
    if (
      source === undefined ||
      sources.length !== 1 ||
      source.marketRef.resourceId !== input.marketId ||
      source.definitionRevisionRef.resourceId !== input.definitionRevisionId
    ) {
      return yield* unavailable('The written Market definition revision is not the one its transaction answers');
    }
    return source;
  },
);

/** Runs `effect` with the Core staff writer composition binds to this module for exactly this owner transaction. */
const withStaffWriter = Effect.fn('MarketStaffIndex.withStaffWriter')(function* withStaffWriter<Value, Failure>(
  transaction: CoreSearchStaffWriterTransaction,
  effect: Effect.Effect<Value, Failure, CoreSearchStaffWriter>,
) {
  const staffWriters = yield* CoreSearchStaffWriters;
  return yield* staffWriters.forTransaction(transaction).pipe(
    Effect.flatMap((writer) => effect.pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, writer)))),
    Effect.mapError((cause) => unavailable(WRITE_UNAVAILABLE, cause)),
  );
});

/** One committed create or changed revision of a Market, inside the business transaction that wrote it. */
export interface MarketStaffIndexWrite extends DefinitionReadInput {
  /** The trusted seller scope of the command; the transaction must be installed for exactly it. */
  readonly scope: OperationalScope;
  /** The owner's already open business transaction. */
  readonly transaction: CoreSearchStaffWriterTransaction;
}

/**
 * Writes the staff index entry of the Market at the revision its command wrote, through the staff
 * writer composition binds to this module for the same business transaction, so the corpus changes
 * in the same commit as the Market. Any failure fails the owner's change: no Market change commits
 * without its entry. Only a command that committed a new definition revision asks for the writer.
 */
export const indexMarketDefinition = Effect.fn('MarketStaffIndex.indexDefinition')(function* indexMarketDefinition(
  write: MarketStaffIndexWrite,
) {
  const { definitionRevisionId, marketId, scope, transaction } = write;
  const source = yield* readMarketStaffIndexDefinition(transaction, scope, { definitionRevisionId, marketId });
  return yield* withStaffWriter(transaction, upsertMarketsStaffIndexEntry(marketStaffIndexEntry(source), scope));
});

/**
 * Opens one short owner transaction installed for exactly `scope` (tenant-wide or one selling
 * Legal Entity, authorized by the governed rebuild driver), runs `use` in it with the staff
 * writers composition binds to this module, and commits on success; a failure of `use` or of the
 * driver (`DriverError`) rolls the transaction back.
 */
export type MarketStaffIndexTransactionRunner<DriverError, DriverRequirements> = <Value, Failure>(
  scope: OperationalScope,
  use: (transaction: CoreSearchStaffWriterTransaction) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
) => Effect.Effect<Value, DriverError | Failure, DriverRequirements>;

/** What the governed rebuild driver supplies. */
export interface MarketStaffIndexRebuild<DriverError, DriverRequirements> {
  /** The trusted tenant-wide scope of the rebuild. */
  readonly scope: OperationalScope;
  readonly transaction: MarketStaffIndexTransactionRunner<DriverError, DriverRequirements>;
}

/** The page input after `after`; the first page names no key. */
const pageAfter = (key: 'afterMarketId' | 'afterSellerId', after: string | null): PageReadInput =>
  after === null ? { limit: MARKET_STAFF_INDEX_PAGE_SIZE } : { [key]: after, limit: MARKET_STAFF_INDEX_PAGE_SIZE };

/**
 * Reads keyset pages from the start until a short page: each page answers its keys, which must be
 * strictly ascending after the previous page's last key and no more than one page.
 */
const scanPages = <Failure, Requirements>(
  page: (after: string | null) => Effect.Effect<readonly string[], Failure, Requirements>,
): Effect.Effect<void, Failure | MarketStaffIndexUnavailable, Requirements> => {
  const step = (after: string | null): Effect.Effect<void, Failure | MarketStaffIndexUnavailable, Requirements> =>
    page(after).pipe(
      Effect.flatMap((keys) => {
        const ordered = keys.every((key, index) => key > (index === 0 ? (after ?? '') : (keys[index - 1] ?? '')));
        if (!ordered || keys.length > MARKET_STAFF_INDEX_PAGE_SIZE) {
          return Effect.fail(unavailable('The Market staff search source answered an incomplete or unordered page'));
        }
        const last = keys.at(-1);
        return keys.length < MARKET_STAFF_INDEX_PAGE_SIZE || last === undefined ? Effect.void : step(last);
      }),
    );
  return step(null);
};

/** One page of the selling Legal Entities of the Tenant's Markets, read tenant-wide after `afterSellerId`. */
const readSellersPage = Effect.fn('MarketStaffIndex.readSellersPage')(function* readSellersPage(
  owner: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  afterSellerId: string | null,
) {
  const rows = yield* requireScope(owner, scope).pipe(
    Effect.andThen(owner.invoke(readSellersRoutine, [pageAfter('afterSellerId', afterSellerId)])),
    Effect.mapError((cause) => unavailable(SOURCE_UNAVAILABLE, cause)),
  );
  const sellers = yield* decodeSellers(rows, DECODE_OPTIONS).pipe(
    Effect.mapError((cause) => unavailable(SOURCE_UNAVAILABLE, cause)),
  );
  if (sellers.some(({ payload }) => payload.sellingLegalEntityRef.tenantId !== scope.tenantId)) {
    return yield* unavailable(OUTSIDE_SCOPE);
  }
  return sellers.map(({ payload }): string => payload.sellingLegalEntityRef.resourceId);
});

/**
 * One page of Market heads of the seller of `sellerScope` after `afterMarketId`, each bound to the
 * seller transaction and backfilled into the building epoch through the writer of that transaction.
 */
const backfillHeadsPage = Effect.fn('MarketStaffIndex.backfillHeadsPage')(function* backfillHeadsPage(
  owner: CoreSearchStaffWriterTransaction,
  sellerScope: OperationalScope,
  buildingEpoch: string,
  afterMarketId: string | null,
) {
  const heads = yield* readBoundSources(
    owner,
    sellerScope,
    readHeadsRoutine,
    pageAfter('afterMarketId', afterMarketId),
  );
  yield* withStaffWriter(
    owner,
    Effect.forEach(
      heads,
      (head) => backfillMarketsStaffIndexEntry(marketStaffIndexEntry(head), buildingEpoch, sellerScope),
      { concurrency: 1, discard: true },
    ),
  );
  return heads.map(({ marketRef }) => marketRef.resourceId);
});

/**
 * Rebuilds the Market unit into a new unit epoch under the trusted tenant-wide scope: commits the
 * opened epoch first, then reads the head of every Market of every selling Legal Entity of the
 * Tenant from the owner in short keyset-paged transactions (sellers tenant-wide, Markets in a
 * transaction of their seller), backfills each head into the opened epoch from the same
 * transaction, and only after every page serves the epoch by compare-and-set on the epoch it
 * replaces. Markets changed meanwhile reach the new epoch as live writes, which a stale backfill
 * never replaces. A source failure, a row outside its transaction's scope, an incomplete page or a
 * lost compare-and-set leaves the serving epoch untouched.
 */
export const rebuildMarketStaffIndex = Effect.fn('MarketStaffIndex.rebuild')(function* rebuildMarketStaffIndex<
  DriverError,
  DriverRequirements,
>(rebuild: MarketStaffIndexRebuild<DriverError, DriverRequirements>) {
  const { scope, transaction } = rebuild;
  if (scope.legalEntityId !== undefined) {
    return yield* unavailable('A Market staff search rebuild runs under a tenant-wide scope');
  }
  const tenantWide = <Value, Failure>(effect: Effect.Effect<Value, Failure, CoreSearchStaffWriter>) =>
    transaction(scope, (owner) => requireScope(owner, scope).pipe(Effect.andThen(withStaffWriter(owner, effect))));
  const { buildingEpoch, servingEpoch } = yield* tenantWide(beginMarketsStaffIndexRebuild(scope));
  if (buildingEpoch === undefined) {
    return yield* unavailable('The Market staff search rebuild did not open an epoch');
  }
  const backfillSeller = (legalEntityId: string) => {
    const sellerScope: OperationalScope = { ...scope, legalEntityId };
    return scanPages((afterMarketId) =>
      transaction(sellerScope, (owner) => backfillHeadsPage(owner, sellerScope, buildingEpoch, afterMarketId)),
    );
  };
  yield* scanPages((afterSellerId) =>
    transaction(scope, (owner) => readSellersPage(owner, scope, afterSellerId)).pipe(
      Effect.tap((sellers) => Effect.forEach(sellers, backfillSeller, { concurrency: 1, discard: true })),
    ),
  );
  return yield* tenantWide(flipMarketsStaffIndexRebuild(servingEpoch, buildingEpoch, scope));
});
