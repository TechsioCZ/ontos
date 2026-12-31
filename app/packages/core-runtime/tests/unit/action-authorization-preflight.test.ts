import {
  ActionAuthorizationPreflightDatabase,
  ActionAuthorizationPreflightDatabaseLive,
  ActionPermissionCheckError,
  DatabaseIdentityEnrollmentContext,
  makeActionAuthorizationPreflightPermit,
  trustedNow,
} from '../../src/index.ts';
import { Context, DateTime, Effect, Layer, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { CoreDatabase } from '../../src/db/client.ts';
import { makeTestDatabase } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

const permitInput = {
  actionInvocationId: '70000000-0000-4000-8000-000000000001',
  actionKey: 'commerce.customer-context.claim-counterparty-access-invitation',
  principalId: '50000000-0000-4000-8000-000000000001',
} as const;

it.effect('consumes an invocation-bound preflight permit once', () =>
  Effect.gen(function* oneShotPreflightPermit() {
    const proof = { ...permitInput, raw: 'private-proof', secret: 'private-token' };
    const permit = makeActionAuthorizationPreflightPermit(proof);
    expect(permit).toMatchObject(permitInput);
    expect(Object.keys(permit).toSorted()).toEqual(['actionInvocationId', 'actionKey', 'consume', 'principalId']);
    const serialized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(permit);
    expect(serialized).not.toContain(proof.raw);
    expect(serialized).not.toContain(proof.secret);
    yield* permit.consume;
    const replay = yield* Effect.flip(permit.consume);
    expect(Schema.is(ActionPermissionCheckError)(replay)).toBe(true);
  }),
);

it.effect.each([-300_000, 300_000])(
  'gives a preflight transaction the database clock with the application clock %i ms off it',
  (offset) =>
    Effect.gen(function* applicationClockOff() {
      const stored = DateTime.makeUnsafe('2026-12-31T00:00:00.000Z');
      const executor = yield* makeTestDatabase((text) =>
        Effect.succeed(
          text === 'select clock_timestamp() as operation_at' ? [{ operation_at: DateTime.toDateUtc(stored) }] : [],
        ),
      );
      yield* TestClock.setTime(DateTime.toEpochMillis(stored) + offset);
      const services = yield* Layer.build(
        ActionAuthorizationPreflightDatabaseLive.pipe(
          Layer.provide(Layer.succeed(CoreDatabase, { executor })),
          Layer.provide(Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT)),
        ),
      );
      const database = Context.get(services, ActionAuthorizationPreflightDatabase);
      expect(yield* database.transaction(() => trustedNow)).toEqual(stored);
    }),
);
