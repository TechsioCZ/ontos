import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, OwnerAuthorizationInput } from '@app/core-runtime';
import { DateTime, Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { cartInactivityClassOfScopeKey } from '@app/commerce-cart-contracts/domain/cart-scope';
import { cartOwnerAuthorityPlan } from '../../src/policies/cart-draft-authority.policy.ts';
import { sweepInactiveCartsAuthorityPolicy } from '../../src/policies/sweep-inactive-carts-authority.policy.ts';
import {
  SWEEP_INACTIVE_CARTS_MAX_BATCH,
  SweepInactiveCartsPayloadSchema,
} from '../../shared/actions/sweep-inactive-carts.ts';

const sweepKey = 'commerce.cart.sweep-inactive-carts';
const scope = {
  authContextRef: 'cart-sweep-test',
  authMethod: 'session',
  correlationId: 'cart-sweep-test',
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: '10000000-0000-4000-8000-000000000001',
} satisfies OperationalScope;
const { legalEntityId: _legalEntityId, ...tenantScope } = scope;
const planOf = (scopeOf: OperationalScope): ReturnType<typeof cartOwnerAuthorityPlan> =>
  cartOwnerAuthorityPlan({
    capabilityKey: `${sweepKey}.capability`,
    operation: 'action',
    operationAt: DateTime.makeUnsafe(new Date('2026-11-03T09:00:00.000Z')),
    operationKey: sweepKey,
    owningModuleKey: 'commerce.cart',
    scope: scopeOf,
    targets: [],
  } satisfies OwnerAuthorizationInput);

it('refuses the sweep without a selected Legal Entity, and plans no population lock for one that has it', () => {
  expect(planOf(tenantScope)).toStrictEqual({ kind: 'denied' });
  // The first close takes the population root like a customer's write; the run itself holds no Tenant-wide lock.
  expect(planOf(scope)).toStrictEqual({ kind: 'allowed' });
});

const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '10000000-0000-4000-8000-000000000001',
  authContextRef: 'cart-sweep-test',
  authMethod: 'session',
  legalEntityId: scope.legalEntityId,
  principalId: scope.principalId,
  tenantId: scope.tenantId,
});
const evaluate = (actionKey: string, payload: { readonly batchSize?: number }) =>
  sweepInactiveCartsAuthorityPolicy
    .evaluate({
      action: { actionKey, owningModuleKey: 'commerce.cart', schemaVersion: '1' },
      payload,
      principal,
      target: {},
      transport: { correlationId: 'cart-sweep-test', traceId: 'cart-sweep-test' },
    })
    .pipe(Effect.exit);

it.effect('admits only the sweep itself with a bounded batch', () =>
  Effect.gen(function* policyDecides() {
    expect(Exit.isSuccess(yield* evaluate(sweepKey, {}))).toBe(true);
    expect(Exit.isSuccess(yield* evaluate(sweepKey, { batchSize: SWEEP_INACTIVE_CARTS_MAX_BATCH }))).toBe(true);
    expect(Exit.isFailure(yield* evaluate('commerce.cart.add-cart-item', {}))).toBe(true);
    expect(Exit.isFailure(yield* evaluate(sweepKey, { batchSize: 0 }))).toBe(true);
    expect(Exit.isFailure(yield* evaluate(sweepKey, { batchSize: SWEEP_INACTIVE_CARTS_MAX_BATCH + 1 }))).toBe(true);
  }),
);

it('bounds the batch size of the payload', () => {
  const accepts = Schema.is(SweepInactiveCartsPayloadSchema);
  expect(accepts({ batchSize: 1 })).toBe(true);
  expect(accepts({ batchSize: 100 })).toBe(true);
  expect(accepts({ batchSize: 0 })).toBe(false);
  expect(accepts({ batchSize: 101 })).toBe(false);
  expect(accepts({ batchSize: 1.5 })).toBe(false);
});

it('judges a Cart without a stored scope key by the Retail boundary', () => {
  expect(cartInactivityClassOfScopeKey(null)).toBe('RETAIL');
  expect(cartInactivityClassOfScopeKey('not a scope key')).toBe('RETAIL');
});
