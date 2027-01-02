import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, count, eq, sql } from 'drizzle-orm';
import { Clock, Config, Context, Duration, Effect, Option } from 'effect';

import { symmyImportJobs, symmyJobEffects } from '../db/schema.ts';

/**
 * How many customer-import effects of a Tenant may be open before a new bulk customers request waits; 0 turns pacing
 * off. Measured on stage on 2027-01-02: about 4,500 effects settle in an hour, so 6,000 is some 80 minutes of work.
 * Requests are taken again at three quarters of it, which still leaves the workers an hour of work, far more than the
 * half minute after which the partner repeats a refused request.
 */
const openEffectsLimit = Config.Int('ONTOS_SYMMY_CUSTOMER_OPEN_EFFECTS_LIMIT').pipe(
  Config.withDefault(6000),
  Effect.orElseSucceed(() => 6000),
);
const resumeAt = (limit: number) => Math.floor((limit * 3) / 4);

/** How long one count serves every request of this process. */
const COUNT_LIFETIME = Duration.seconds(30);
/** When a refused request is worth repeating: the next count is made by then. */
const RETRY_AFTER_SECONDS = 60;

interface CustomerPace {
  readonly countedAt: number;
  readonly openEffects: number;
  readonly refusing: boolean;
}
/** The pace of each Tenant as this process last counted it. A test states its own map. */
export const SymmyCustomerPaces = Context.Reference<Map<string, CustomerPace>>(
  '@app/symmy-integration/persistence/symmy-customer-pacing/SymmyCustomerPaces',
  { defaultValue: () => new Map() },
);

/**
 * The open effects of the customers route: each recent job looks its own up in the partial index of unsettled effects,
 * so the large table itself is never scanned. A job older than two days is stuck and waits for an operator, so it does
 * not hold new work back.
 */
const countOpenEffects = Effect.fn('SymmyCustomerPacing.countOpenEffects')(function* countOpenEffects(
  transaction: Pick<ScopedTransactionExecutor, 'select'>,
  tenantId: string,
) {
  const openOfJob = transaction
    .select({ effects: count() })
    .from(symmyJobEffects)
    .where(
      and(
        eq(symmyJobEffects.tenantId, symmyImportJobs.tenantId),
        eq(symmyJobEffects.jobId, symmyImportJobs.jobId),
        sql`${symmyJobEffects.state} <> 'settled'`,
      ),
    );
  const [row] = yield* transaction
    .select({ effects: sql<number>`coalesce(sum((${openOfJob})), 0)::integer` })
    .from(symmyImportJobs)
    .where(
      and(
        eq(symmyImportJobs.tenantId, tenantId),
        eq(symmyImportJobs.routeKey, 'customersBatch'),
        sql`${symmyImportJobs.admittedAt} > now() - interval '2 days'`,
      ),
    );
  return row?.effects ?? 0;
});

/**
 * After how many seconds a new bulk customers request is to be sent again; none when it may be admitted now. Refusing
 * starts above the limit and ends at three quarters of it, so it does not flap at the limit.
 */
export const paceSymmyCustomers = Effect.fn('SymmyCustomerPacing.pace')(function* paceSymmyCustomers(
  transaction: Pick<ScopedTransactionExecutor, 'select'>,
  { tenantId }: Pick<OperationalScope, 'tenantId'>,
) {
  const limit = yield* openEffectsLimit;
  if (limit <= 0) {
    return Option.none<number>();
  }
  const paces = yield* SymmyCustomerPaces;
  const now = yield* Clock.currentTimeMillis;
  let pace = paces.get(tenantId);
  if (pace === undefined || now - pace.countedAt >= Duration.toMillis(COUNT_LIFETIME)) {
    const openEffects = yield* countOpenEffects(transaction, tenantId);
    const refusing = openEffects > (pace?.refusing === true ? resumeAt(limit) : limit);
    pace = { countedAt: now, openEffects, refusing };
    paces.set(tenantId, pace);
    yield* Effect.logInfo({
      boundary: 'symmy-customer-pacing',
      limit,
      openEffects,
      refusing,
      resumeAt: resumeAt(limit),
      tenantId,
    });
  }
  return pace.refusing ? Option.some(RETRY_AFTER_SECONDS) : Option.none<number>();
});
