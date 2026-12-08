import { Context } from 'effect';

import type { DatabasePoolSettings } from './pool-configuration.ts';

/**
 * The host's explicit pool for an owner's own client beside the Core pool: a client composed into
 * both a request host and a worker host takes its size from the host composition, never from a
 * constant (`DATABASE_POOLS.ownerPrivate` on a request host, `workerPrivate` on a worker host).
 */
export class OwnerDatabasePool extends Context.Service<OwnerDatabasePool, DatabasePoolSettings>()(
  '@app/core-runtime/db/owner-database-pool/OwnerDatabasePool',
) {}
