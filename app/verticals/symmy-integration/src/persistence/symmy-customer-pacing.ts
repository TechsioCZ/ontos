import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { symmyCustomerOpenEffectsLimit } from '@app/shared-contracts/symmy';
import { and, count, eq, sql } from 'drizzle-orm';
import { Clock, Context, Duration, Effect, Option, Semaphore } from 'effect';

import { symmyImportJobs, symmyJobEffects } from '../db/schema.ts';
import { symmyJobWorkerKey } from '../services/symmy-worker-identity.service.ts';

/**
 * Refusing ends at three quarters of the limit. Measured on stage on 2027-01-02, about 4,500 effects settle in an hour,
 * so with a limit of 6,000 the workers still have an hour of work when requests are taken again.
 */
const resumeAt = (limit: number) => Math.floor((limit * 3) / 4);

/** How long one count serves every request of this process. */
const COUNT_LIFETIME = Duration.seconds(30);
/** How long one count may take. Requests without an earlier decision wait for it. */
const COUNT_TIMEOUT = Duration.seconds(2);
/** When a refused request is worth repeating: the next count is made by then. */
const RETRY_AFTER_SECONDS = 60;

interface CustomerPace {
  readonly decidedAt: number;
  readonly refusing: boolean;
}
interface TenantPace {
  /** Held by the one request that counts, so decisions are made one after another and the newest one stays. */
  readonly counting: Semaphore.Semaphore;
  last: Option.Option<CustomerPace>;
}
/** The pace of each Tenant as this process last decided it. A test states its own map. */
export const SymmyCustomerPaces = Context.Reference<Map<string, TenantPace>>(
  '@app/symmy-integration/persistence/symmy-customer-pacing/SymmyCustomerPaces',
  { defaultValue: () => new Map() },
);

/**
 * The open effects of the customers route, however long ago they were admitted: work that does not settle is the very
 * reason to hold new work back. Only the partial index of unsettled effects is read, never the large table itself.
 *
 * A job whose delivery is dead, or was released by an operator, is left out with all its effects, blocked ones too: no
 * worker runs it, so waiting for it would never end. A redrive makes the delivery pending and its effects count again.
 * Those deliveries are read once per count, by the Core index on worker and status, and each costs one message read by
 * its key. `not in` keeps it that way: a correlated `not exists` is repeated for every job when statistics are old.
 */
const countOpenEffects = Effect.fn('SymmyCustomerPacing.countOpenEffects')(function* countOpenEffects(
  transaction: Pick<ScopedTransactionExecutor, 'select'>,
  tenantId: string,
) {
  const [row] = yield* transaction
    .select({ effects: count() })
    .from(symmyJobEffects)
    .innerJoin(
      symmyImportJobs,
      and(eq(symmyImportJobs.tenantId, symmyJobEffects.tenantId), eq(symmyImportJobs.jobId, symmyJobEffects.jobId)),
    )
    .where(
      and(
        eq(symmyJobEffects.tenantId, tenantId),
        sql`${symmyJobEffects.state} <> 'settled'`,
        eq(symmyImportJobs.routeKey, 'customersBatch'),
        sql`${symmyImportJobs.jobId}::text not in (
          select m.payload_json->>'jobId' from core.outbox_deliveries d
          join core.outbox_messages m on m.outbox_message_id = d.outbox_message_id
          where d.worker_key = ${symmyJobWorkerKey} and d.status in ('dead', 'released')
            and m.payload_json->>'jobId' is not null
        )`,
      ),
    );
  return row?.effects ?? 0;
});

const isCurrent = ({ decidedAt }: CustomerPace, now: number) => now - decidedAt < Duration.toMillis(COUNT_LIFETIME);

/**
 * Counts and decides, unless the request before this one just did. A count that fails or takes too long admits for its
 * lifetime: pacing only protects the workers, and a broken count must not stop an import. The request that counted
 * still fails as unavailable, because PostgreSQL has aborted its transaction; it saved nothing and its repeat is admitted.
 */
const decidePace = Effect.fn('SymmyCustomerPacing.decide')(function* decidePace(
  transaction: Pick<ScopedTransactionExecutor, 'select'>,
  tenantId: string,
  tenant: TenantPace,
  limit: number,
) {
  const decidedAt = yield* Clock.currentTimeMillis;
  if (Option.isSome(tenant.last) && isCurrent(tenant.last.value, decidedAt)) {
    return tenant.last.value;
  }
  const openEffects = yield* countOpenEffects(transaction, tenantId).pipe(
    Effect.timeout(COUNT_TIMEOUT),
    Effect.tapError((cause) => {
      tenant.last = Option.some({ decidedAt, refusing: false });
      return Effect.logWarning({ boundary: 'symmy-customer-pacing', cause, refusal: 'count_unavailable', tenantId });
    }),
  );
  const wasRefusing = Option.exists(tenant.last, ({ refusing }) => refusing);
  const pace: CustomerPace = { decidedAt, refusing: openEffects > (wasRefusing ? resumeAt(limit) : limit) };
  tenant.last = Option.some(pace);
  yield* Effect.logInfo({
    boundary: 'symmy-customer-pacing',
    limit,
    openEffects,
    refusing: pace.refusing,
    resumeAt: resumeAt(limit),
    tenantId,
  });
  return pace;
});

/**
 * After how many seconds a new bulk customers request is to be sent again; none when it may be admitted now. Refusing
 * starts above the limit and ends at three quarters of it, so it does not flap at the limit.
 *
 * One request of a Tenant counts at a time. Beside it the others use the last decision, however old, and wait for the
 * count only when there is none yet.
 */
export const paceSymmyCustomers = Effect.fn('SymmyCustomerPacing.pace')(function* paceSymmyCustomers(
  transaction: Pick<ScopedTransactionExecutor, 'select'>,
  { tenantId }: Pick<OperationalScope, 'tenantId'>,
) {
  const limit = yield* symmyCustomerOpenEffectsLimit;
  if (Option.isNone(limit)) {
    return Option.none<number>();
  }
  const paces = yield* SymmyCustomerPaces;
  const tenant = paces.get(tenantId) ?? { counting: Semaphore.makeUnsafe(1), last: Option.none() };
  paces.set(tenantId, tenant);
  const decide = decidePace(transaction, tenantId, tenant, limit.value);
  const { last } = tenant;
  const pace = Option.isNone(last)
    ? yield* tenant.counting.withPermit(decide)
    : Option.getOrElse(yield* tenant.counting.withPermitsIfAvailable(1)(decide), () => last.value);
  return pace.refusing ? Option.some(RETRY_AFTER_SECONDS) : Option.none<number>();
});
