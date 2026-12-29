import { ActionPermissionCheckError, makeActionAuthorizationPreflightPermit } from '../../src/index.ts';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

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
