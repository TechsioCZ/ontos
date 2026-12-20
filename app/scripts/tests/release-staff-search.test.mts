import { Effect, Exit, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../packages/core-runtime/src/db/database-identities.ts';
import {
  reconcileReleaseStaffSearch,
  RELEASE_STAFF_SEARCH_PRINCIPAL,
} from '../../packages/core-runtime/src/install/release-staff-search.ts';
import {
  staffFirstBuildScope,
  staffFirstBuildTransaction,
  StaffTransactionGuard,
} from '../../packages/core-runtime/src/search/foundation/staff-first-build.ts';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../../packages/core-runtime/tests/support/database-identities.ts';
import { staffReleaseGuard } from '../release-staff-search.mts';

const tenantId = '10000000-0000-4000-8000-0000000000b1';
const token = '0123456789abcdef0123456789abcdef';
const fixture = (admit: boolean) =>
  Effect.gen(function* makeFixture() {
    const events: string[] = [];
    const executor = yield* makeTestDatabase((sql) => {
      if (sql.startsWith('select distinct')) {
        return Effect.succeed([{ tenantId }]);
      }
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) {
        events.push(sql);
      }
      if (sql.includes('pg_try_advisory_xact_lock_shared')) {
        events.push('gate');
        return Effect.succeed([{ ok: true }]);
      }
      if (sql.includes('pg_locks')) {
        events.push('verify');
        return Effect.succeed([{ ok: admit }]);
      }
      if (sql.includes('set_config')) {
        events.push('scope');
      }
      if (sql.includes('set_config') || sql.includes("current_setting('ontos.tenant_id'")) {
        return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: tenantId }]);
      }
      if (sql.includes('from "core"."tenants"') && sql.includes('for update')) {
        events.push('reconcile');
        return Effect.succeed([{ tenantId }]);
      }
      return Effect.succeed([]);
    });
    const scope = yield* staffFirstBuildScope('core.release', RELEASE_STAFF_SEARCH_PRINCIPAL, tenantId);
    const write = Effect.sync(() => events.push('write'));
    const run = Effect.gen(function* runTransactions() {
      yield* reconcileReleaseStaffSearch({ contracts: [] });
      return yield* staffFirstBuildTransaction(scope, () => write);
    }).pipe(
      Effect.provideService(CoreDatabase, { executor }),
      Effect.provideService(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
    );
    return { events, executor, run };
  });

it.effect('admits reconciliation and each owner transaction after BEGIN and before scope or writes', () =>
  Effect.gen(function* admitted() {
    const { events, run } = yield* fixture(true);
    const guard = yield* staffReleaseGuard(true, token);
    yield* run.pipe(Effect.provideService(StaffTransactionGuard, guard));
    expect(events).toEqual([
      'BEGIN',
      'gate',
      'verify',
      'scope',
      'reconcile',
      'COMMIT',
      'BEGIN',
      'gate',
      'verify',
      'scope',
      'write',
      'COMMIT',
    ]);
  }),
);

it.effect(
  'rejects missing release tokens, malformed attempts, absent pins and stale attempts even without the flag',
  () =>
    Effect.gen(function* rejected() {
      expect(Exit.isFailure(yield* Effect.exit(staffReleaseGuard(true)))).toBe(true);
      expect(Exit.isFailure(yield* Effect.exit(staffReleaseGuard(false, 'invalid')))).toBe(true);
      expect(Exit.isFailure(yield* Effect.exit(staffReleaseGuard(false, '')))).toBe(true);
      const { events, executor, run } = yield* fixture(false);
      const guard = yield* staffReleaseGuard(false, token);
      yield* Effect.flip(
        guard(
          executor,
          Effect.sync(() => events.push('unpinned')),
        ),
      );
      yield* Effect.flip(run.pipe(Effect.provideService(StaffTransactionGuard, guard)));
      expect(events).toEqual(['BEGIN', 'gate', 'verify', 'ROLLBACK', 'BEGIN', 'gate', 'verify', 'ROLLBACK']);
    }),
);

it.effect('keeps standalone staff provisioning independent when neither release nor attempt is supplied', () =>
  Effect.gen(function* standalone() {
    const { events, run } = yield* fixture(false);
    const guard = yield* staffReleaseGuard(false);
    yield* run.pipe(Effect.provideService(StaffTransactionGuard, guard));
    expect(events).toEqual(['BEGIN', 'scope', 'reconcile', 'COMMIT', 'BEGIN', 'scope', 'write', 'COMMIT']);
  }),
);

it.effect('refuses a completed transaction before attempting the staff fence', () =>
  Effect.gen(function* ended() {
    const { events, executor } = yield* fixture(true);
    const client = executor.$client;
    const pin = Option.getOrThrow(yield* client.withTransaction(Effect.serviceOption(client.transactionService)));
    const guard = yield* staffReleaseGuard(false, token);
    yield* guard(
      executor,
      Effect.sync(() => events.push('write')),
    ).pipe(Effect.provideService(client.transactionService, pin), Effect.flip);
    expect(events).toEqual(['BEGIN', 'COMMIT']);
  }),
);
