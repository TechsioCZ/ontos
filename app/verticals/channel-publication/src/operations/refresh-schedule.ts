import { sql } from 'drizzle-orm';

/** When a schedule is next due, counted from the database's clock of the transaction that states it. */
export const nextDueIn = (intervalSeconds: number) => sql`now() + make_interval(secs => ${intervalSeconds})`;
