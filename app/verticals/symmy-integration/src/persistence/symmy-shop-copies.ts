import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, arrayOverlaps, eq, inArray, isNotNull, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Cause, DateTime, Effect, Option, Schema } from 'effect';
import { END_UNKNOWN_REASON, IMPRECISE_REASON, UNPRICED_REASON } from '../../shared/apis/symmy-copy-recovery.ts';
import { SymmySentCopySchema } from '../../shared/actions/record-symmy-copies.ts';
import type { RecordSymmyCopiesPayload } from '../../shared/actions/record-symmy-copies.ts';
import { symmyShopCopies } from '../db/schema.ts';

/** The integration and the company whose copies a caller may read and record: of another integration's it sees none. */
interface ShopCopyScope {
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly tenantId: string;
}
type Copy = RecordSymmyCopiesPayload['copies'][number];

const inScope = ({ legalEntityId, principalId, tenantId }: ShopCopyScope) =>
  and(
    eq(symmyShopCopies.tenantId, tenantId),
    eq(symmyShopCopies.legalEntityId, legalEntityId),
    eq(symmyShopCopies.principalId, principalId),
  );
/** The same for the statements written as text. */
const ownedBy = ({ legalEntityId, principalId, tenantId }: ShopCopyScope) =>
  sql`tenant_id = ${tenantId} and legal_entity_id = ${legalEntityId} and principal_id = ${principalId}`;
/** The records of the products: by their Catalog id, and by a source code those that hold no id. */
const naming = (copies: readonly Pick<Copy, 'catalogProductId' | 'codes'>[]) => {
  const codes = copies.flatMap((copy) => copy.codes);
  const productIds = copies.flatMap(({ catalogProductId }) => catalogProductId ?? []);
  return or(
    productIds.length === 0 ? sql`false` : inArray(symmyShopCopies.catalogProductId, productIds),
    codes.length === 0
      ? sql`false`
      : and(isNull(symmyShopCopies.catalogProductId), arrayOverlaps(symmyShopCopies.codes, codes)),
  );
};

/**
 * The code a source record is found by: its source value, or the whole record id when that is no value but a digest
 * (`recordIdOf` of the product plan).
 */
const codeIn = (recordId: SQL) =>
  sql`coalesce(substring(${recordId} from '^(?:product|variant):[^:]+:(.+)$'), ${recordId})`;

/** The most due changes one read looks at: half are the newest, half the oldest. */
const HALF_OF_CHANGES = 250;
/** The most jobs whose plans one read opens, and the most changed products it answers. */
const DUE_PRODUCTS = 100;
/**
 * The most products without a known change one read answers: as many as one run checks, and a few that only a write asks
 * for. Neither takes the other's place, however many there are of it.
 */
const CHECKS = 100;
const LEFT_WRITES = 25;

/** A copy of every product is due again this long after the last one listed them. */
const EVERY_PRODUCT_AGAIN = sql`interval '1 day'`;

/** An executor works on a job for at most 24.6 hours: a step open for longer than this is not waited for. */
const LONGEST_IMPORT = sql`interval '26 hours'`;
/**
 * An unfinished product is looked at again after this. Its last accepted step makes it due at once. Nothing tells when
 * Inventory answered a stock import, so stock asked for a moment ago is looked at sooner.
 */
const UNFINISHED_AGAIN = sql`case when asked_at > clock_timestamp() - interval '10 minutes'
  then interval '15 seconds' else interval '5 minutes' end`;
/**
 * What the owner accepted is committed: its record goes with the copy of its product also when it was put off. Any other
 * record that is not due yet stays: an open call, or one that ended without an answer, may still commit.
 */
const IS_ACCEPTED = sql`e.outcome->>'status' in ('accepted_change', 'accepted_no_change', 'duplicate')`;
/** The most stock records one read asks Inventory's answers of: half are the newest, half wait the longest. */
const HALF_OF_STOCK = 50;

/** What a change in Pricing or an import made due, or a copy that failed. The rest is only checked. */
const isChange = sql`(not check_only and num_nonnulls(job_id, catalog_product_id, codes) > 0)`;
/** The standing record of the next copy of every product, which survives every restart. */
const isEveryProduct = sql`(job_id is null and catalog_product_id is null and codes is null and state <> 'differs')`;

/**
 * A write nothing else asks for: a run ended after it was kept, or another one settled what it was kept for. It comes
 * after what changed, since a record that knows only a code can still ask for the product, by turns with what is checked.
 */
const isLeftAlone = (scope: ShopCopyScope) => sql`not exists (
  select from symmy_integration.shop_copies other
  where other.tenant_id = ${scope.tenantId} and other.legal_entity_id = ${scope.legalEntityId}
    and other.principal_id = ${scope.principalId} and other.catalog_product_id = shop_copies.catalog_product_id
    and (other.state = 'failed' or (other.state = 'due' and other.retry_at <= clock_timestamp())))`;

/** What names the one call that asked Inventory for an item. */
interface StockCall {
  readonly actionKey: string;
  readonly authContextRef: string;
  readonly idempotencyKey: string;
  readonly originalPrincipalId: string;
  readonly requestHash: string;
}

/** Inventory is done with a call of one of these: it changed the stock, or it never will by this call. */
const ANSWERED: ReadonlySet<string> = new Set(['failed', 'rejected', 'replayed', 'succeeded']);

/**
 * The due stock, by whether Inventory answered for it: what was asked last and what waits the longest, so a new count
 * reaches the shop within a run or two whatever backlog there is, and the backlog still moves. A stock import is recorded when it is admitted, before
 * Inventory is asked; copied before the answer, its record would go with the old stock. Without an answer it waits as
 * long as a call can last, and is then copied as Inventory has it. An import sent again records its stock again.
 */
export const readDueStock = Effect.fn('SymmyShopCopies.dueStock')(function* dueStock<Failure>(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  readCall: (call: StockCall) => Effect.Effect<Option.Option<{ readonly status: string }>, Failure>,
) {
  const rows = yield* transaction.select({
    actionKey: sql<string | null>`stock.action_key`,
    authContextRef: sql<string | null>`stock.auth_context_ref`,
    copyId: sql<string>`stock.copy_id`,
    effectId: sql<string>`stock.effect_id`,
    overdue: sql<boolean>`stock.overdue`,
    principalId: sql<string | null>`stock.principal_id`,
    requestHash: sql<string | null>`stock.request_hash`,
  }).from(sql`(
      with due as (
        select copy_id, asked_effect_id as effect_id, admission_id, asked_at, retry_at,
          asked_at <= clock_timestamp() - ${LONGEST_IMPORT} as overdue
        from symmy_integration.shop_copies
        where ${ownedBy(scope)}
          and asked_at is not null and state = 'due' and retry_at <= clock_timestamp()
      ), waiting as materialized (
        (select * from due order by asked_at desc, copy_id limit ${HALF_OF_STOCK})
        union
        (select * from due order by retry_at, copy_id limit ${HALF_OF_STOCK})
      ), asked as (
        select a.admission_id, effect
        from (select distinct admission_id from waiting) w
        join symmy_integration.sync_admissions a
          on a.tenant_id = ${scope.tenantId} and a.admission_id = w.admission_id
        cross join lateral jsonb_array_elements(a.execution_plan->'items') item
        cross join lateral jsonb_array_elements(item->'effects') effect
      )
      select waiting.copy_id, waiting.effect_id, waiting.overdue,
        effect#>>'{ref,operation,entrypointKey}' as action_key, effect->>'authContextRef' as auth_context_ref,
        effect->>'executorPrincipalId' as principal_id, effect->>'requestHash' as request_hash
      from waiting left join asked on asked.admission_id = waiting.admission_id
        and effect#>>'{ref,effectId}' = waiting.effect_id::text
    ) stock`);
  const confirmed: string[] = [];
  const unanswered: string[] = [];
  yield* Effect.forEach(
    rows,
    Effect.fnUntraced(function* judge({
      actionKey,
      authContextRef,
      copyId,
      effectId,
      overdue,
      principalId,
      requestHash,
    }) {
      // An item without a call of its own never reached Inventory: there is no answer to wait for.
      if (overdue || actionKey === null || authContextRef === null || principalId === null || requestHash === null) {
        confirmed.push(copyId);
        return;
      }
      const call = yield* readCall({
        actionKey,
        authContextRef,
        idempotencyKey: effectId,
        originalPrincipalId: principalId,
        requestHash,
      });
      (Option.isSome(call) && ANSWERED.has(call.value.status) ? confirmed : unanswered).push(copyId);
    }),
    { concurrency: 1, discard: true },
  );
  return { confirmed, unanswered };
});

/**
 * The products to copy now. A read is bounded however much is due: it takes the newest and the oldest changes by turns,
 * so what an import just finished does not wait behind a long backlog, nor the backlog behind a busy import, and it
 * opens the plans of at most 100 jobs. A product its import still works on is not copied; its records are answered
 * together as UNFINISHED, and putting them off lets the others come up. A step that is blocked, or whose outcome is
 * unknown, is not waited for: nobody may ever settle it. Products that are only checked come after what changed, and a
 * few are always answered. A source value too long for a record id is kept by its digest, and that record id is then its
 * code. The copy of every product is due by its own record; a company without one was never copied whole, so the lack of the record makes the copy
 * due now.
 */
export const readDueShopCopies = (
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  /** The records of the stock Inventory answered for; any other stock is not copied yet. */
  confirmedStock: readonly string[],
) => {
  const owned = ownedBy(scope);
  return transaction.select({
    catalogProductId: sql<string | null>`page.catalog_product_id`,
    codes: sql<readonly string[]>`page.codes`,
    copyIds: sql<readonly string[]>`page.copy_ids`,
    kind: sql<'CHANGED' | 'EVERY_PRODUCT' | 'STOCK' | 'UNCHANGED' | 'UNFINISHED'>`page.kind`,
  }).from(sql`(
      with due as (
        select copy_id, job_id, item_id, catalog_product_id, codes, retry_at,
          asked_at is not null as stock, (state <> 'sent' and ${isChange}) as changed, ${isEveryProduct} as every_product, state = 'sent' as sent
        from symmy_integration.shop_copies
        where ${owned}
          and (state in ('due', 'failed') or (state = 'sent' and ${isLeftAlone(scope)})) and retry_at <= clock_timestamp()
          and (asked_at is null or copy_id = any(${`{${confirmedStock.join(',')}}`}::uuid[]))
      ), ready as materialized (
        (select * from due where changed order by retry_at desc, copy_id limit ${HALF_OF_CHANGES})
        union
        (select * from due where changed order by retry_at, copy_id limit ${HALF_OF_CHANGES})
        union
        (select * from due where not changed and not sent order by every_product desc, retry_at, copy_id limit ${CHECKS})
        union
        (select * from due where sent order by retry_at, copy_id limit ${LEFT_WRITES})
      ), planned as (
        select j.job_id, (item->>'itemId')::uuid as item_id, split_part(item->>'itemKey', '-', 2)::integer as position
        from (
          select job_id from ready where job_id is not null group by job_id
          order by least(row_number() over (order by max(retry_at) desc, job_id), row_number() over (order by min(retry_at), job_id))
          limit ${DUE_PRODUCTS}
        ) candidate
        join symmy_integration.import_jobs j on j.tenant_id = ${scope.tenantId} and j.job_id = candidate.job_id
        cross join lateral jsonb_array_elements(j.execution_plan->'items') item
        where item->>'itemKey' ~ '^product-[0-9]+(-|$)'
      ), products as (
        select array_agg(distinct c.copy_id) filter (where c.retry_at <= clock_timestamp() or (e.effect_id = c.effect_id
            and e.state = 'settled' and ${IS_ACCEPTED})) as copy_ids,
          array_agg(distinct r.copy_id) filter (where r.copy_id is not null) as ready_ids,
          bool_or(e.state <> 'settled') and min(c.created_at) > clock_timestamp() - ${LONGEST_IMPORT}
            and not bool_or(e.state = 'blocked' or (e.outcome is null and (e.state = 'indeterminate'
              or (e.state = 'attempting' and e.lease_until <= clock_timestamp())))) as unfinished,
          coalesce(array_agg(distinct code order by code) filter (where code is not null), '{}') as codes,
          max(r.retry_at) as retry_at
        from planned p
        join symmy_integration.job_effects e
          on e.tenant_id = ${scope.tenantId} and e.job_id = p.job_id and e.item_id = p.item_id
        left join symmy_integration.shop_copies c on c.tenant_id = ${scope.tenantId} and c.job_id = p.job_id
          and c.item_id = p.item_id and c.codes is null
        left join ready r on r.copy_id = c.copy_id
        cross join lateral unnest(array[
          ${codeIn(sql`e.effect#>>'{ref,occurrence,record,sourceRecordId}'`)},
          ${codeIn(sql`e.effect#>>'{intent,payload,sourceCorrelation,initialVariantRecordId}'`)},
          case when e.effect#>>'{intent,request,_tag}' = 'AssignVariantSku' then e.effect#>>'{intent,request,payload,code}' end
        ]) code
        group by p.job_id, p.position
        having count(r.copy_id) > 0
      ), found as (
        select copy_ids, codes, null::uuid as catalog_product_id, retry_at, 'CHANGED' as kind, false as sent
        from products where not unfinished and codes <> '{}'
        union all
        select array_agg(ready_id), '{}'::text[], null, min(retry_at), 'UNFINISHED', false
        from products cross join lateral unnest(ready_ids) ready_id where unfinished having count(*) > 0
        union all
        select coalesce(array_agg(copy_id) filter (where not sent), '{}'), coalesce(max(codes), '{}'), catalog_product_id, min(retry_at),
          case when bool_or(changed) then 'CHANGED' else 'UNCHANGED' end, bool_and(sent)
        from ready where catalog_product_id is not null group by catalog_product_id
        union all
        select array_agg(copy_id), codes, null, min(retry_at), case when bool_and(stock) then 'STOCK'
          when bool_or(changed) then 'CHANGED' else 'UNCHANGED' end, false
        from ready where codes is not null and catalog_product_id is null group by codes
        union all
        select coalesce(array_agg(copy_id), '{}'), '{}'::text[], null, clock_timestamp(), 'EVERY_PRODUCT', false
        from (
          select copy_id from ready where every_product
          union all select unnest(copy_ids) from products where not unfinished and codes = '{}'
        ) unnamed
        having count(*) > 0 or not exists (
          select from symmy_integration.shop_copies
          where ${owned} and ${isEveryProduct}
            and retry_at <= clock_timestamp() + ${EVERY_PRODUCT_AGAIN}
        )
      )
      select * from (
        select found.*, least(
          row_number() over (partition by kind, sent order by retry_at desc, copy_ids),
          row_number() over (partition by kind, sent order by retry_at, copy_ids)
        ) as turn
        from found
      ) answered
      where turn <= ${DUE_PRODUCTS / 2}
      order by array_position(array['UNFINISHED', 'CHANGED', 'STOCK', 'EVERY_PRODUCT', 'UNCHANGED'], kind), turn, retry_at
    ) page`);
};

/** An instant as the runs name it; a double holds every one of them exactly. */
const microseconds = (instant: SQL | typeof symmyShopCopies.createdAt) => sql`extract(epoch from ${instant}) * 1000000`;
const NOW = microseconds(sql`clock_timestamp()`);
/** Stock the shop refused for a reason only its source can end, and stock that is still to be copied. */
const isHeldStock = sql`(${symmyShopCopies.state} = 'differs' and ${symmyShopCopies.askedAt} is not null)`;
const isStockDue = sql`(${symmyShopCopies.state} = 'due' and ${symmyShopCopies.askedAt} is not null)`;

/** When the due records are read. */
export const readClock = Effect.fn('SymmyShopCopies.clock')(function* clock(transaction: ScopedTransactionExecutor) {
  const [row] = yield* transaction
    .select({
      readAt: sql<number>`present.read_at`,
    })
    .from(sql`(select (${NOW})::double precision as read_at) present`);
  return row === undefined ? yield* Effect.die('the database named no time') : row.readAt;
});

/** A change that is due; a scheduled price is not before its start. */
const dueChange = sql`${symmyShopCopies.state} = 'due' and ${isChange} and ${symmyShopCopies.retryAt} <= clock_timestamp()`;
/** How many variant prices the records stand for. */
const sumWhere = (condition: SQL) =>
  sql<number>`coalesce(sum(${symmyShopCopies.prices}) filter (where ${condition}), 0)::integer`;

const differingFor = (reason: string) =>
  sumWhere(sql`${symmyShopCopies.state} = 'differs' and ${symmyShopCopies.reason} = ${reason}`);

/** What the shop is behind by, from the rows alone: they are only what is not copied, so no catalogue is read. */
export const readShopPriceCounts = Effect.fn('SymmyShopCopies.counts')(function* counts(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
) {
  const failed = sql`${symmyShopCopies.state} = 'failed'`;
  const [row] = yield* transaction
    .select({
      differing: sumWhere(sql`${symmyShopCopies.state} = 'differs'`),
      due: sumWhere(dueChange),
      endUnknown: differingFor(END_UNKNOWN_REASON),
      failed: sumWhere(failed),
      imprecise: differingFor(IMPRECISE_REASON),
      oldestDueSeconds: sql<number>`coalesce(greatest(0, extract(epoch from clock_timestamp()
        - min(${symmyShopCopies.createdAt}) filter (where ${failed} or (${dueChange})))), 0)::integer`,
      stockDue: sql<number>`(count(*) filter (where ${isStockDue}))::integer`,
      stockFailed: sql<number>`(count(*) filter (where ${isStockDue} and ${symmyShopCopies.tries} > 0))::integer`,
      stockHeld: sql<number>`(count(*) filter (where ${isHeldStock}))::integer`,
      unchecked: sumWhere(sql`${symmyShopCopies.checkOnly} and ${symmyShopCopies.state} = 'due'`),
      unfinished: sumWhere(
        sql`${symmyShopCopies.state} = 'due' and ${symmyShopCopies.jobId} is not null and ${symmyShopCopies.retryAt} > clock_timestamp()`,
      ),
      unpriced: differingFor(UNPRICED_REASON),
    })
    .from(symmyShopCopies)
    .where(and(inScope(scope), inArray(symmyShopCopies.state, ['due', 'failed', 'differs'])));
  return (
    row ?? {
      differing: 0,
      due: 0,
      endUnknown: 0,
      failed: 0,
      imprecise: 0,
      oldestDueSeconds: 0,
      stockDue: 0,
      stockFailed: 0,
      stockHeld: 0,
      unchecked: 0,
      unfinished: 0,
      unpriced: 0,
    }
  );
});

/**
 * A write keeps its own row from before it was sent, so a refusal recorded after that is newer than what the write was
 * made from: it stays. When a refusal was recorded is its `retry_at`, on the database's clock as the write's own.
 */
const settledBySent = (scope: ShopCopyScope, copies: readonly Copy[]) => {
  const answered = copies.flatMap(({ codes, sentIds = [] }) =>
    sentIds.flatMap((sentId) => codes.map((code) => ({ code, sentId }))),
  );
  const sentIds = copies.flatMap((copy) => copy.sentIds ?? []);
  const codes = answered.map(({ code }) => code);
  return sql`exists (
    select from symmy_integration.shop_copies sent
    where sent.tenant_id = ${scope.tenantId} and sent.legal_entity_id = ${scope.legalEntityId}
      and sent.principal_id = ${scope.principalId} and sent.state = 'sent'
      and sent.copy_id = any(${`{${sentIds.join(',')}}`}::uuid[]) and sent.created_at >= shop_copies.retry_at
      and (sent.catalog_product_id = shop_copies.catalog_product_id
        or (shop_copies.catalog_product_id is null and exists (
          select from unnest(${`{${answered.map(({ sentId }) => sentId).join(',')}}`}::uuid[],
            ${sql.param(codes, symmyShopCopies.codes)}::text[]) as answered(sent_id, code)
          where answered.sent_id = sent.copy_id and answered.code = any(shop_copies.codes)))))`;
};

/** 10 s after the first failure, doubled by each one in a row, at most an hour. It is never given up. */
const pauseAfter = (tries: number) => Math.min(3600, 5 * 2 ** Math.min(tries, 10));

/**
 * Keeps one record of a product that did not reach the shop, in place of those the run read and of its earlier ones in
 * the same state: the product is counted once, from the time its oldest change became due.
 */
const recordKept = Effect.fn('SymmyShopCopies.recordKept')(function* recordKept(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  copy: Copy,
  state: 'differs' | 'failed',
) {
  const { catalogProductId, codes, copyIds, reason, variants = 0 } = copy;
  // Held stock is no report of the product: it stays until the shop took it.
  const earlier = and(
    eq(symmyShopCopies.state, state),
    naming([copy]),
    isNull(symmyShopCopies.jobId),
    isNull(symmyShopCopies.askedAt),
  );
  const replaced = yield* transaction
    .delete(symmyShopCopies)
    .where(
      and(inScope(scope), copyIds.length === 0 ? earlier : or(inArray(symmyShopCopies.copyId, [...copyIds]), earlier)),
    )
    .returning({ createdAt: symmyShopCopies.createdAt, tries: symmyShopCopies.tries });
  const tries = Math.max(0, ...replaced.map((row) => row.tries)) + 1;
  const [oldest] = replaced.map((row) => row.createdAt).toSorted((left, right) => left.getTime() - right.getTime());
  // Each reason has its own row, so none hides another.
  const differences = (state === 'differs' ? copy.differences : undefined) ?? [{ reason: reason ?? null, variants }];
  yield* transaction.insert(symmyShopCopies).values(
    differences.map((difference) => ({
      ...scope,
      catalogProductId: catalogProductId ?? null,
      codes: codes.length === 0 ? null : [...codes],
      createdAt: oldest ?? sql`clock_timestamp()`,
      prices: difference.variants,
      reason: difference.reason,
      retryAt:
        state === 'differs'
          ? sql`clock_timestamp()`
          : sql`clock_timestamp() + ${pauseAfter(tries)}::integer * interval '1 second'`,
      state,
      tries,
    })),
  );
});

/**
 * The reports of products that did not reach the shop, their due records locked in one order before anything is replaced.
 * When a record is gone, another run settled it, or it was erased or asked for anew: what stands now is newer than what
 * the report was read from, whose codes can be of the record that is gone. What is left of the records stays due, and
 * only the word of a write that stands is taken, without the codes: the product is not lost with its record.
 */
const stillDue = Effect.fn('SymmyShopCopies.stillDue')(function* stillDue(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  copies: readonly Copy[],
) {
  const reports = copies.filter(({ outcome }) => outcome === 'DIFFERS' || outcome === 'FAILED');
  const copyIds = [...new Set(reports.flatMap((copy) => copy.copyIds))];
  if (copyIds.length === 0) {
    return reports;
  }
  const rows = yield* transaction
    .select({ copyId: symmyShopCopies.copyId })
    .from(symmyShopCopies)
    .where(and(inScope(scope), inArray(symmyShopCopies.copyId, copyIds)))
    .orderBy(symmyShopCopies.copyId)
    .for('update');
  const left = new Set<string>(rows.map(({ copyId }) => copyId));
  return reports.flatMap((copy): Copy[] => {
    if (copy.copyIds.every((copyId) => left.has(copyId))) {
      return [copy];
    }
    return copy.sentIds === undefined ? [] : [{ ...copy, codes: [], copyIds: [] }];
  });
});

/** Records the products a copy of every product found, except those that wait for a copy already. */
const recordDue = Effect.fn('SymmyShopCopies.recordDue')(function* recordDue(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  copies: readonly Copy[],
) {
  const waiting = yield* transaction
    .select({ catalogProductId: symmyShopCopies.catalogProductId, codes: symmyShopCopies.codes })
    .from(symmyShopCopies)
    .where(
      and(
        inScope(scope),
        inArray(symmyShopCopies.state, ['due', 'failed']),
        naming(copies),
        // A price scheduled for later does not check the product now.
        sql`(check_only or state = 'failed' or retry_at <= clock_timestamp())`,
      ),
    );
  const products = new Set(waiting.flatMap(({ catalogProductId }) => catalogProductId ?? []));
  const known = new Set(waiting.flatMap((row) => (row.catalogProductId === null ? (row.codes ?? []) : [])));
  const added = copies.filter(
    ({ catalogProductId, codes }) =>
      !(catalogProductId !== undefined && products.has(catalogProductId)) &&
      !(codes.length > 0 && codes.every((code) => known.has(code))),
  );
  if (added.length > 0) {
    yield* transaction.insert(symmyShopCopies).values(
      added.map(({ catalogProductId, codes, variants }) => ({
        ...scope,
        catalogProductId: catalogProductId ?? null,
        checkOnly: true,
        codes: codes.length === 0 ? null : [...codes],
        prices: variants ?? 0,
      })),
    );
  }
});

/** Makes the products due when Pricing next changes a price of theirs, except those recorded for that instant already. */
const recordPriceChanges = Effect.fn('SymmyShopCopies.recordPriceChanges')(function* recordPriceChanges(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  changes: readonly NonNullable<Copy['nextPriceChange']>[],
) {
  const waiting = yield* transaction
    .select({ catalogProductId: symmyShopCopies.catalogProductId, retryAt: symmyShopCopies.retryAt })
    .from(symmyShopCopies)
    .where(
      and(
        inScope(scope),
        eq(symmyShopCopies.state, 'due'),
        eq(symmyShopCopies.checkOnly, false),
        inArray(
          symmyShopCopies.catalogProductId,
          changes.map(({ catalogProductId }) => catalogProductId),
        ),
      ),
    );
  const known = new Set(waiting.map((row) => `${String(row.catalogProductId)}|${String(row.retryAt.getTime())}`));
  const added = changes.filter(
    ({ at, catalogProductId }) => !known.has(`${catalogProductId}|${String(DateTime.toEpochMillis(at))}`),
  );
  if (added.length > 0) {
    yield* transaction.insert(symmyShopCopies).values(
      added.map(({ at, catalogProductId }) => {
        const moment = DateTime.toDateUtc(at);
        return { ...scope, catalogProductId, createdAt: moment, prices: 1, retryAt: moment };
      }),
    );
  }
});

/** Every product is recorded: the next copy of every product is due a day later, whatever restarts meanwhile. */
const recordListed = Effect.fn('SymmyShopCopies.recordListed')(function* recordListed(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
) {
  const again = sql`clock_timestamp() + ${EVERY_PRODUCT_AGAIN}`;
  const standing = yield* transaction
    .select({ copyId: symmyShopCopies.copyId })
    .from(symmyShopCopies)
    .where(and(inScope(scope), isEveryProduct, lte(symmyShopCopies.retryAt, again)))
    .limit(1);
  if (standing.length === 0) {
    yield* transaction.insert(symmyShopCopies).values({ ...scope, retryAt: again });
  }
});

/** How long an answered write is remembered, and how old a run's read may be at most: always less. */
const ANSWERED_FOR = sql`interval '1 day'`;
const OLDEST_READ = microseconds(sql`(clock_timestamp() - interval '12 hours')`);
/** The most forgotten at once: more than one call keeps, so they never pile up. */
const FORGOTTEN = 400;
/** A run answers for its writes long before this; after it the write itself makes the product due. */
const UNANSWERED_FOR = sql`interval '5 minutes'`;

/**
 * Refuses a run whose read is so old that an answered write it could be compared with may be forgotten. It is asked last,
 * after every wait for a lock, and undoes the whole record.
 */
const refuseOldRead = Effect.fn('SymmyShopCopies.refuseOldRead')(function* refuseOldRead(
  transaction: ScopedTransactionExecutor,
  readAt: number,
) {
  const [row] = yield* transaction.select({ usable: sql<boolean>`present.usable` }).from(
    sql`(select ${readAt}::bigint between ${OLDEST_READ}
      and ${NOW} as usable) present`,
  );
  if (row?.usable !== true) {
    return yield* new Cause.IllegalArgumentError('The run read what is due too long ago');
  }
  return yield* Effect.void;
});

/**
 * Keeps each write before it is sent and answers the one to send: the standing one while it says the same, else the new
 * one in its place. The database decides it by the product, so two runs, or two records of a product under different
 * names, never send two requests of the same content. A run that ends without a word leaves the write standing. A run
 * that read the owners before the last write was kept knows no better than that write: it gets none for the product.
 */
const recordSent = Effect.fn('SymmyShopCopies.recordSent')(function* recordSent(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  { copies, readAt }: RecordSymmyCopiesPayload,
) {
  const wanted = new Map(
    copies.flatMap(({ attempt, catalogProductId, outcome }) =>
      outcome === 'SENT' && attempt !== undefined && catalogProductId !== undefined
        ? [[catalogProductId, attempt] as const]
        : [],
    ),
  );
  if (wanted.size === 0) {
    return [];
  }
  const same = sql`${symmyShopCopies.attemptDigest} = excluded.attempt_digest`;
  const unansweredAt = sql`clock_timestamp() + ${UNANSWERED_FOR}`;
  const rows = yield* transaction
    .insert(symmyShopCopies)
    .values(
      // In one order everywhere: two runs that keep the same products wait for each other and never both ways.
      [...wanted]
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([catalogProductId, attempt]) => ({
          ...scope,
          attemptDigest: attempt.digest,
          attemptId: attempt.id,
          attemptObservedAt: attempt.observedAt,
          catalogProductId,
          retryAt: unansweredAt,
          state: 'sent' as const,
        })),
    )
    .onConflictDoUpdate({
      set: {
        attemptDigest: sql`excluded.attempt_digest`,
        attemptId: sql`case when ${same} then ${symmyShopCopies.attemptId} else excluded.attempt_id end`,
        attemptObservedAt: sql`case when ${same} then ${symmyShopCopies.attemptObservedAt} else excluded.attempt_observed_at end`,
        copyId: sql`gen_random_uuid()`,
        createdAt: sql`clock_timestamp()`,
        retryAt: unansweredAt,
        state: 'sent',
        tries: sql`case when ${same} then ${symmyShopCopies.tries} else 0 end`,
      },
      setWhere: sql`${same} or ${microseconds(symmyShopCopies.createdAt)} <= ${readAt}::bigint`,
      target: [
        symmyShopCopies.tenantId,
        symmyShopCopies.legalEntityId,
        symmyShopCopies.principalId,
        symmyShopCopies.catalogProductId,
      ],
      targetWhere: sql`state in ('sent', 'answered')`,
    })
    .returning({
      catalogProductId: symmyShopCopies.catalogProductId,
      digest: symmyShopCopies.attemptDigest,
      id: symmyShopCopies.attemptId,
      observedAt: symmyShopCopies.attemptObservedAt,
      sentId: symmyShopCopies.copyId,
    });
  // Only now, and never waiting: a run that forgets first holds writes another run is about to keep, and the two could
  // wait for each other. After this the record waits for nothing.
  yield* transaction.delete(symmyShopCopies).where(
    inArray(
      symmyShopCopies.copyId,
      transaction
        .select({ copyId: symmyShopCopies.copyId })
        .from(symmyShopCopies)
        .where(
          and(
            inScope(scope),
            eq(symmyShopCopies.state, 'answered'),
            lte(symmyShopCopies.retryAt, sql`clock_timestamp()`),
          ),
        )
        .orderBy(symmyShopCopies.retryAt)
        .limit(FORGOTTEN)
        .for('update', { skipLocked: true }),
    ),
  );
  return yield* Schema.decodeUnknownEffect(Schema.Array(SymmySentCopySchema))(
    rows.map(({ catalogProductId, digest, id, observedAt, sentId }) => ({
      attempt: { digest, id, observedAt },
      catalogProductId,
      sentId,
    })),
  );
});

/** What the run says of a product it sent nothing of. */
const isUnsent = ({ catalogProductId, outcome, sentIds }: Copy) =>
  catalogProductId !== undefined && sentIds === undefined && (outcome === 'DIFFERS' || outcome === 'FAILED');

/**
 * The records that still count: those that tell only of writes that stand, and of a product the run sent nothing of only
 * when nobody sent it since the run read the owners. Of any other product another run has sent a write since, and that
 * run says what is left of it. The writes stay locked until the record is made.
 */
const stillStanding = Effect.fn('SymmyShopCopies.stillStanding')(function* stillStanding(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  { copies, readAt }: RecordSymmyCopiesPayload,
) {
  const sentIds = copies.flatMap((copy) => copy.sentIds ?? []);
  const unsent = copies.flatMap((copy) => (isUnsent(copy) ? (copy.catalogProductId ?? []) : []));
  if (sentIds.length === 0 && unsent.length === 0) {
    return copies;
  }
  const rows = yield* transaction
    .select({
      catalogProductId: symmyShopCopies.catalogProductId,
      newer: sql<boolean>`${microseconds(symmyShopCopies.createdAt)} > ${readAt}::bigint`,
      sentId: symmyShopCopies.copyId,
      state: symmyShopCopies.state,
    })
    .from(symmyShopCopies)
    .where(
      and(
        inScope(scope),
        inArray(symmyShopCopies.state, ['sent', 'answered']),
        or(
          sentIds.length === 0 ? sql`false` : inArray(symmyShopCopies.copyId, sentIds),
          unsent.length === 0 ? sql`false` : inArray(symmyShopCopies.catalogProductId, unsent),
        ),
      ),
    )
    .orderBy(symmyShopCopies.catalogProductId)
    .for('update');
  const standing = new Set(rows.flatMap(({ sentId, state }) => (state === 'sent' ? [sentId] : [])));
  const sentSince = new Set(rows.flatMap(({ catalogProductId, newer }) => (newer ? [catalogProductId] : [])));
  return copies.filter((copy) =>
    isUnsent(copy)
      ? !sentSince.has(copy.catalogProductId ?? null)
      : (copy.sentIds ?? []).every((sentId) => standing.has(sentId)),
  );
});

/** Due again after a pause that grows with each time in a row, at most an hour. */
const laterEachTime = {
  retryAt: sql`clock_timestamp()
    + least(3600, 5 * power(2, least(${symmyShopCopies.tries} + 1, 10))) * interval '1 second'`,
  tries: sql`${symmyShopCopies.tries} + 1`,
};

/** Puts off when the standing writes of the products ask for them by themselves. */
const putOffWrites = (
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  productIds: readonly string[],
  retryAt: SQL,
) =>
  transaction
    .update(symmyShopCopies)
    .set({ ...laterEachTime, retryAt })
    .where(
      and(
        inScope(scope),
        eq(symmyShopCopies.state, 'sent'),
        inArray(symmyShopCopies.catalogProductId, [...productIds]),
      ),
    );

/**
 * Keeps refused stock without asking for it again: a retry would be refused alike. A record that was asked for anew
 * meanwhile has a new id and stays due. One record a code is enough, whatever count it came with: the copy that settles
 * it reads Inventory then.
 */
const holdStock = Effect.fn('SymmyShopCopies.holdStock')(function* holdStock(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  { copyIds, reason }: Copy,
) {
  const held = yield* transaction
    .update(symmyShopCopies)
    .set({ reason: reason ?? null, retryAt: sql`clock_timestamp()`, state: 'differs' })
    .where(
      and(
        inScope(scope),
        eq(symmyShopCopies.state, 'due'),
        isNotNull(symmyShopCopies.askedAt),
        inArray(symmyShopCopies.copyId, [...copyIds]),
      ),
    )
    .returning({ codes: symmyShopCopies.codes, copyId: symmyShopCopies.copyId });
  const codes = held.flatMap((row) => row.codes ?? []);
  if (codes.length > 0) {
    yield* transaction.delete(symmyShopCopies).where(
      and(
        inScope(scope),
        isHeldStock,
        arrayOverlaps(symmyShopCopies.codes, codes),
        notInArray(
          symmyShopCopies.copyId,
          held.map(({ copyId }) => copyId),
        ),
      ),
    );
  }
});

/** Held stock goes with a write the shop took it by, when the run read Inventory after the stock was held. */
const settleHeldStock = Effect.fn('SymmyShopCopies.settleHeldStock')(function* settleHeldStock(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  { copies, readAt }: RecordSymmyCopiesPayload,
) {
  const taken = copies.flatMap(({ sentIds, stockCodes = [] }) => (sentIds === undefined ? [] : stockCodes));
  if (taken.length > 0) {
    yield* transaction
      .delete(symmyShopCopies)
      .where(
        and(
          inScope(scope),
          isHeldStock,
          arrayOverlaps(symmyShopCopies.codes, taken),
          sql`${microseconds(symmyShopCopies.retryAt)} <= ${readAt}::bigint`,
        ),
      );
  }
});

/**
 * Records what a run left of each product. A copied product loses only the records the run read before it asked the
 * owners, and its earlier refusals; what was accepted since keeps its own record. Answers the writes to send.
 */
export const recordShopCopies = Effect.fn('SymmyShopCopies.record')(function* record(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  payload: RecordSymmyCopiesPayload,
) {
  const copies = yield* stillStanding(transaction, scope, payload);
  const copied = copies.filter(({ outcome }) => outcome === 'COPIED' || outcome === 'LISTED');
  const copyIds = copied.flatMap((copy) => copy.copyIds);
  if (copyIds.length > 0) {
    yield* transaction.delete(symmyShopCopies).where(and(inScope(scope), inArray(symmyShopCopies.copyId, copyIds)));
  }
  // Stock that was taken says nothing of a price: only the record of the product itself does.
  const shown = copied.filter(
    ({ catalogProductId, sentIds }) => catalogProductId !== undefined && sentIds !== undefined,
  );
  if (shown.length > 0) {
    yield* transaction
      .delete(symmyShopCopies)
      .where(
        and(
          inScope(scope),
          eq(symmyShopCopies.state, 'differs'),
          isNull(symmyShopCopies.askedAt),
          settledBySent(scope, shown),
        ),
      );
  }
  yield* settleHeldStock(transaction, scope, { copies, readAt: payload.readAt });
  yield* Effect.forEach(
    copies.filter(({ outcome }) => outcome === 'HELD'),
    (copy) => holdStock(transaction, scope, copy),
    { concurrency: 1, discard: true },
  );
  const kept = copies.flatMap((copy) => (copy.outcome === 'KEPT' ? copy.copyIds : []));
  if (kept.length > 0) {
    yield* transaction
      .update(symmyShopCopies)
      .set(laterEachTime)
      .where(and(inScope(scope), inArray(symmyShopCopies.copyId, kept)));
  }
  const unfinished = copies.flatMap((copy) => (copy.outcome === 'UNFINISHED' ? copy.copyIds : []));
  if (unfinished.length > 0) {
    // A step that settled meanwhile gave its record a new id: that one stays due.
    yield* transaction
      .update(symmyShopCopies)
      .set({ retryAt: sql`clock_timestamp() + ${UNFINISHED_AGAIN}` })
      .where(and(inScope(scope), inArray(symmyShopCopies.copyId, unfinished)));
  }
  yield* Effect.forEach(
    yield* stillDue(transaction, scope, copies),
    (copy) => recordKept(transaction, scope, copy, copy.outcome === 'FAILED' ? 'failed' : 'differs'),
    { concurrency: 1, discard: true },
  );
  const due = copies.filter(({ outcome }) => outcome === 'DUE');
  if (due.length > 0) {
    yield* recordDue(transaction, scope, due);
  }
  const changes = payload.copies.flatMap(({ nextPriceChange }) => nextPriceChange ?? []);
  if (changes.length > 0) {
    yield* recordPriceChanges(transaction, scope, changes);
  }
  if (copies.some(({ outcome }) => outcome === 'LISTED')) {
    yield* recordListed(transaction, scope);
  }
  // A write that still waits comes up by itself only after the records of its
  // product and its stock had their turn: those answer for both.
  // One the product cannot repeat waits a day: what would let it is a change, and that makes the product due.
  const waiting = copies.filter(
    ({ endsWrite, outcome }) => endsWrite !== true && ['DIFFERS', 'FAILED', 'KEPT'].includes(outcome),
  );
  const again = waiting.flatMap(({ catalogProductId, outcome }) =>
    outcome === 'DIFFERS' ? [] : (catalogProductId ?? []),
  );
  if (again.length > 0) {
    yield* putOffWrites(transaction, scope, again, sql`${laterEachTime.retryAt} + ${UNANSWERED_FOR}`);
  }
  const unusable = waiting.flatMap(({ catalogProductId, outcome }) =>
    outcome === 'DIFFERS' ? (catalogProductId ?? []) : [],
  );
  if (unusable.length > 0) {
    yield* putOffWrites(transaction, scope, unusable, sql`clock_timestamp() + ${EVERY_PRODUCT_AGAIN}`);
  }
  const ended = copies.flatMap(({ endsWrite, sentIds }) => (endsWrite === true ? (sentIds ?? []) : []));
  if (ended.length > 0) {
    yield* transaction
      .update(symmyShopCopies)
      .set({
        attemptDigest: null,
        attemptId: null,
        attemptObservedAt: null,
        retryAt: sql`clock_timestamp() + ${ANSWERED_FOR}`,
        state: 'answered',
      })
      .where(and(inScope(scope), eq(symmyShopCopies.state, 'sent'), inArray(symmyShopCopies.copyId, ended)));
  }
  const sent = yield* recordSent(transaction, scope, { copies, readAt: payload.readAt });
  yield* refuseOldRead(transaction, payload.readAt);
  return sent;
});
