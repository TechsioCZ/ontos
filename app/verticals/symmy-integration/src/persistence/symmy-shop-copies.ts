import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, arrayOverlaps, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';
import { END_UNKNOWN_REASON, IMPRECISE_REASON, UNPRICED_REASON } from '../../shared/apis/symmy-copy-recovery.ts';
import type { RecordSymmyCopiesPayload, SymmyCopyAttempt } from '../../shared/actions/record-symmy-copies.ts';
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
/** The most products without a known change one read answers: more than one run checks. */
const DUE_CHECKS = 50;

/** A copy of every product is due again this long after the last one listed them. */
const EVERY_PRODUCT_AGAIN = sql`interval '1 day'`;

/** An executor works on a job for at most 24.6 hours: a step open for longer than this is not waited for. */
const LONGEST_IMPORT = sql`interval '26 hours'`;
/** An unfinished product is looked at again after this. Its last accepted step makes it due at once. */
const UNFINISHED_AGAIN = sql`interval '5 minutes'`;

/** What a change in Pricing or an import made due, or a copy that failed. The rest is only checked. */
const isChange = sql`(not check_only and num_nonnulls(job_id, catalog_product_id, codes) > 0)`;
/** The standing record of the next copy of every product, which survives every restart. */
const isEveryProduct = sql`(job_id is null and catalog_product_id is null and codes is null and state <> 'differs')`;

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
export const readDueShopCopies = (transaction: ScopedTransactionExecutor, scope: ShopCopyScope) => {
  const owned = sql`tenant_id = ${scope.tenantId} and legal_entity_id = ${scope.legalEntityId}
    and principal_id = ${scope.principalId}`;
  return transaction.select({
    attempt: sql<SymmyCopyAttempt | null>`page.attempt`,
    catalogProductId: sql<string | null>`page.catalog_product_id`,
    codes: sql<readonly string[]>`page.codes`,
    copyIds: sql<readonly string[]>`page.copy_ids`,
    kind: sql<'CHANGED' | 'EVERY_PRODUCT' | 'UNCHANGED' | 'UNFINISHED'>`page.kind`,
  }).from(sql`(
      with due as (
        select copy_id, job_id, item_id, catalog_product_id, codes, retry_at,
          ${isChange} as changed, ${isEveryProduct} as every_product
        from symmy_integration.shop_copies
        where ${owned}
          and state in ('due', 'failed') and retry_at <= clock_timestamp()
      ), ready as materialized (
        (select * from due where changed order by retry_at desc, copy_id limit ${HALF_OF_CHANGES})
        union
        (select * from due where changed order by retry_at, copy_id limit ${HALF_OF_CHANGES})
        union
        (select * from due where not changed order by every_product desc, retry_at, copy_id limit ${DUE_CHECKS})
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
        select array_agg(distinct c.copy_id) filter (where c.copy_id is not null) as copy_ids,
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
        select copy_ids, codes, null::uuid as catalog_product_id, retry_at, 'CHANGED' as kind
        from products where not unfinished and codes <> '{}'
        union all
        select array_agg(ready_id), '{}'::text[], null, min(retry_at), 'UNFINISHED'
        from products cross join lateral unnest(ready_ids) ready_id where unfinished having count(*) > 0
        union all
        select array_agg(copy_id), coalesce(max(codes), '{}'), catalog_product_id, min(retry_at),
          case when bool_or(changed) then 'CHANGED' else 'UNCHANGED' end
        from ready where catalog_product_id is not null group by catalog_product_id
        union all
        select array_agg(copy_id), codes, null, min(retry_at), case when bool_or(changed) then 'CHANGED' else 'UNCHANGED' end
        from ready where codes is not null and catalog_product_id is null group by codes
        union all
        select coalesce(array_agg(copy_id), '{}'), '{}'::text[], null, clock_timestamp(), 'EVERY_PRODUCT'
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
        select found.*, (
          select jsonb_build_object('digest', attempt_digest, 'id', attempt_id) from symmy_integration.shop_copies sent
          where ${owned} and attempt_id is not null and (sent.catalog_product_id = found.catalog_product_id
            or (found.catalog_product_id is null and sent.codes && found.codes))
          order by sent.created_at desc limit 1
        ) as attempt, least(
          row_number() over (partition by kind order by retry_at desc, copy_ids),
          row_number() over (partition by kind order by retry_at, copy_ids)
        ) as turn
        from found
      ) answered
      where turn <= ${DUE_PRODUCTS / 2}
      order by array_position(array['UNFINISHED', 'CHANGED', 'EVERY_PRODUCT', 'UNCHANGED'], kind), turn, retry_at
    ) page`);
};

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
      unchecked: sumWhere(sql`${symmyShopCopies.checkOnly} and ${symmyShopCopies.state} = 'due'`),
      unfinished: sumWhere(
        sql`${symmyShopCopies.state} = 'due' and ${symmyShopCopies.jobId} is not null and ${symmyShopCopies.retryAt} > clock_timestamp()`,
      ),
      unpriced: differingFor(UNPRICED_REASON),
    })
    .from(symmyShopCopies)
    .where(inScope(scope));
  return (
    row ?? {
      differing: 0,
      due: 0,
      endUnknown: 0,
      failed: 0,
      imprecise: 0,
      oldestDueSeconds: 0,
      unchecked: 0,
      unfinished: 0,
      unpriced: 0,
    }
  );
});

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
  const attempt = state === 'failed' ? copy.attempt : undefined;
  const earlier = and(eq(symmyShopCopies.state, state), naming([copy]), isNull(symmyShopCopies.jobId));
  const replaced = yield* transaction
    .delete(symmyShopCopies)
    .where(
      and(inScope(scope), copyIds.length === 0 ? earlier : or(inArray(symmyShopCopies.copyId, [...copyIds]), earlier)),
    )
    .returning({ createdAt: symmyShopCopies.createdAt, tries: symmyShopCopies.tries });
  const tries = Math.max(0, ...replaced.map((row) => row.tries)) + 1;
  const [oldest] = replaced.map((row) => row.createdAt).toSorted((left, right) => left.getTime() - right.getTime());
  yield* transaction.insert(symmyShopCopies).values({
    ...scope,
    attemptDigest: attempt?.digest ?? null,
    attemptId: attempt?.id ?? null,
    catalogProductId: catalogProductId ?? null,
    codes: codes.length === 0 ? null : [...codes],
    createdAt: oldest ?? sql`clock_timestamp()`,
    prices: variants,
    reason: reason ?? null,
    retryAt: sql`clock_timestamp() + ${pauseAfter(tries)}::integer * interval '1 second'`,
    state,
    tries,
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
        ne(symmyShopCopies.state, 'differs'),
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

/**
 * Records what a run left of each product. A copied product loses only the records the run read before it asked the
 * owners, and its earlier refusals; what was accepted since keeps its own record.
 */
export const recordShopCopies = Effect.fn('SymmyShopCopies.record')(function* record(
  transaction: ScopedTransactionExecutor,
  scope: ShopCopyScope,
  copies: readonly Copy[],
) {
  const copied = copies.filter(({ outcome }) => outcome === 'COPIED' || outcome === 'LISTED');
  const copyIds = copied.flatMap((copy) => copy.copyIds);
  if (copyIds.length > 0) {
    yield* transaction.delete(symmyShopCopies).where(and(inScope(scope), inArray(symmyShopCopies.copyId, copyIds)));
  }
  if (copied.some(({ catalogProductId, codes }) => catalogProductId !== undefined || codes.length > 0)) {
    yield* transaction
      .delete(symmyShopCopies)
      .where(and(inScope(scope), eq(symmyShopCopies.state, 'differs'), naming(copied)));
    // The shop took the product since: a write that waited before that is not repeated as the same request.
    yield* transaction
      .update(symmyShopCopies)
      .set({ attemptDigest: null, attemptId: null })
      .where(and(inScope(scope), isNotNull(symmyShopCopies.attemptId), naming(copied)));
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
    copies,
    (copy) => {
      if (copy.outcome === 'FAILED') {
        return recordKept(transaction, scope, copy, 'failed');
      }
      return copy.outcome === 'DIFFERS' ? recordKept(transaction, scope, copy, 'differs') : Effect.void;
    },
    { concurrency: 1, discard: true },
  );
  const due = copies.filter(({ outcome }) => outcome === 'DUE');
  if (due.length > 0) {
    yield* recordDue(transaction, scope, due);
  }
  const changes = copies.flatMap(({ nextPriceChange }) => nextPriceChange ?? []);
  if (changes.length > 0) {
    yield* recordPriceChanges(transaction, scope, changes);
  }
  if (copies.some(({ outcome }) => outcome === 'LISTED')) {
    yield* recordListed(transaction, scope);
  }
});
