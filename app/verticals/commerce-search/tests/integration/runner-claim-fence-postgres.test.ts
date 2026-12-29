import { findPostgresFailure, loadDatabaseConnectionPair } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Effect, Option, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

const connect = (url: string) => PgClient.make({ maxConnections: 1, url: Redacted.make(url) });
const leaseMs = 60_000;
// Runner keys order by the delivery's message sequence: each one here is newer than the one before.
const retiredKey = '0000000000000000001:11111111-1111-4111-8111-111111111111';
const currentKey = '0000000000000000002:22222222-2222-4222-8222-222222222222';
const newerKey = '0000000000000000003:33333333-3333-4333-8333-333333333333';

/**
 * On the full Commerce Search chain: the claim the previous release's runner calls answers no row and writes nothing,
 * whoever asks, and this release's runner claims through its own routine as before.
 */
it.live('answers the retired runner claim with no row and claims through acquire_runner_lease', () =>
  Effect.gen(function* fencedClaim() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* connect(connections.admin.connectionString);
    const runtime = yield* connect(connections.runtime.connectionString);
    const tenant = crypto.randomUUID();
    const seller = crypto.randomUUID();
    const inSeller = <A, E, R>(use: Effect.Effect<A, E, R>, sessionSeller = seller) =>
      runtime.withTransaction(
        runtime`select set_config('ontos.tenant_id', ${tenant}, true),
        set_config('ontos.legal_entity_id', ${sessionSeller}, true)`.pipe(Effect.andThen(use)),
      );
    const retired = (runnerId: string, sessionSeller = seller) =>
      inSeller(
        runtime`select * from commerce_search.commerce_search_claim_runner_lease(
        ${tenant}, ${seller}, ${runnerId}, ${leaseMs})`,
        sessionSeller,
      );
    const acquire = (runnerId: string) =>
      inSeller(
        runtime`select * from commerce_search.commerce_search_acquire_runner_lease(
        ${tenant}, ${seller}, ${runnerId}, ${leaseMs})`,
      );
    const owners = admin<{ owner: string }>`select lease_owner as owner from commerce_search.projection_runners
      where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;

    // A retiring runner on a seller without a runner row: no row, and no runner row is created.
    expect(yield* retired(retiredKey)).toEqual([]);
    expect(yield* owners).toEqual([]);
    // This release's runner takes the seller.
    expect(yield* acquire(currentKey)).toEqual([{ applied: true }]);
    expect(yield* owners).toEqual([{ owner: currentKey }]);
    // The retired claim grants nothing, neither to the lease owner's key nor to a newer one, and moves no lease.
    expect(yield* retired(currentKey)).toEqual([]);
    expect(yield* retired(newerKey)).toEqual([]);
    expect(yield* owners).toEqual([{ owner: currentKey }]);
    expect(yield* acquire(currentKey)).toEqual([{ applied: true }]);
    // It still refuses a session of another seller before answering anything.
    const foreign = yield* retired(retiredKey, crypto.randomUUID()).pipe(Effect.flip);
    expect(Option.getOrNull(findPostgresFailure(foreign))?.code).toBe('42501');
  }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
);
