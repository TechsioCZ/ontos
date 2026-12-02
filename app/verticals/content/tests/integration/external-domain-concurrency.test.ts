import { ExternalHostSchema } from '@app/content-contracts/external-url';
import { asc, eq, sql } from 'drizzle-orm';
import { Deferred, Effect, Fiber, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { contentChanges, externalHostEvents, externalHosts } from '../../src/database/schema.ts';
import { externalDomainDecisionService } from '../../src/services/external-domain-decision.service.ts';
import type { ContentTestDatabase } from '../support/persistence.fixture.ts';
import { makeContentDatabase, nativeServices, nextId, principalId } from '../support/persistence.fixture.ts';

/*
 * Two decisions about one host from the same version, in two transactions that are open at the same time. PostgreSQL
 * itself is asked whether the second one waits for the first before the first commits, so the two really overlap.
 */

const host = Schema.decodeUnknownSync(ExternalHostSchema)('contested.example');

interface Decided {
  readonly allowed: boolean;
  readonly expectedVersion: number;
}

/** What the Action does with the service in its one transaction, which also commits when the decision is stale. */
const decide = Effect.fn('ContentTest.decideHost')(function* decideHost(
  transaction: Parameters<typeof externalDomainDecisionService>[0],
  { allowed, expectedVersion }: Decided,
  locked: Effect.Effect<void> = Effect.void,
) {
  const service = yield* externalDomainDecisionService(transaction);
  const current = yield* service.lockHost(host);
  yield* locked;
  if (Option.match(current, { onNone: () => 0, onSome: (row) => row.version }) !== expectedVersion) {
    return 'stale' as const;
  }
  const recorded = yield* service.recordDecision({ allowed, current, host, principalId });
  return Option.isNone(recorded) ? ('stale' as const) : ('applied' as const);
});

/**
 * The first decision is held open, after its read or after its writes, until the second one waits for a lock of it. A
 * second one that waits for nothing runs to its end instead, so what it wrongly decided shows.
 */
const race = Effect.fnUntraced(function* race(
  database: ContentTestDatabase,
  tenantId: string,
  first: Decided,
  second: Decided,
  writtenBeforeSecond: boolean,
) {
  const holds = yield* Deferred.make<string>();
  const release = yield* Deferred.make<boolean>();
  const holding = yield* database
    .inTenant(tenantId, (transaction, raw) =>
      Effect.gen(function* held() {
        const [backend] = yield* raw.execute<{ readonly id: string }>(
          sql`select pg_backend_pid()::text as id`,
          'objects',
        );
        const wait = Deferred.succeed(holds, backend?.id ?? '').pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.asVoid,
        );
        if (!writtenBeforeSecond) {
          return yield* decide(transaction, first, wait);
        }
        const outcome = yield* decide(transaction, first);
        yield* wait;
        return outcome;
      }),
    )
    .pipe(Effect.forkScoped);
  const backend = yield* Deferred.await(holds);
  const contender = yield* database
    .inTenant(tenantId, (transaction) => decide(transaction, second))
    .pipe(Effect.forkScoped);
  const overlapped = yield* Effect.raceFirst(
    database.waitedFor(backend).pipe(Effect.as(true)),
    Fiber.join(contender).pipe(Effect.as(false)),
  );
  yield* Deferred.succeed(release, true);
  return { outcomes: [yield* Fiber.join(holding), yield* Fiber.join(contender)], overlapped };
});

/** The stored row, the history and the feed of the one host of a Tenant. */
const stored = (database: ContentTestDatabase, tenantId: string) =>
  database.inTenant(tenantId, (transaction) =>
    Effect.all(
      {
        events: transaction
          .select({ allowed: externalHostEvents.allowed, changePosition: externalHostEvents.changePosition })
          .from(externalHostEvents)
          .where(eq(externalHostEvents.tenantId, tenantId))
          .orderBy(asc(externalHostEvents.changePosition)),
        feed: transaction
          .select({ position: contentChanges.position })
          .from(contentChanges)
          .where(eq(contentChanges.tenantId, tenantId))
          .orderBy(asc(contentChanges.position)),
        hosts: transaction
          .select({ allowed: externalHosts.allowed, version: externalHosts.version })
          .from(externalHosts)
          .where(eq(externalHosts.tenantId, tenantId)),
      },
      { concurrency: 1 },
    ),
  );

describe('concurrent host decisions on native PostgreSQL', () => {
  it.live('1455-R4 applies one of two first decisions about a host and leaves no feed entry of the other', () =>
    Effect.gen(function* firstDecisions() {
      const database = yield* makeContentDatabase();
      const tenantId = yield* nextId;
      // No row exists to lock yet, so the first one writes before the second one reads.
      const decided = yield* race(
        database,
        tenantId,
        { allowed: true, expectedVersion: 0 },
        { allowed: false, expectedVersion: 0 },
        true,
      );

      expect(decided).toEqual({ outcomes: ['applied', 'stale'], overlapped: true });
      expect(yield* stored(database, tenantId)).toEqual({
        events: [{ allowed: true, changePosition: 1 }],
        feed: [{ position: 1 }],
        hosts: [{ allowed: true, version: 1 }],
      });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1455-R4 holds the host row from the read to the commit, so a later version is decided once', () =>
    Effect.gen(function* laterDecisions() {
      const database = yield* makeContentDatabase();
      const tenantId = yield* nextId;
      yield* database.inTenant(tenantId, (transaction) => decide(transaction, { allowed: true, expectedVersion: 0 }));
      // Both disallow what both read as allowed; the first one has only read when the second one arrives.
      const disallow = { allowed: false, expectedVersion: 1 };
      const decided = yield* race(database, tenantId, disallow, disallow, false);

      expect(decided).toEqual({ outcomes: ['applied', 'stale'], overlapped: true });
      expect(yield* stored(database, tenantId)).toEqual({
        events: [
          { allowed: true, changePosition: 1 },
          { allowed: false, changePosition: 2 },
        ],
        feed: [{ position: 1 }, { position: 2 }],
        hosts: [{ allowed: false, version: 2 }],
      });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
