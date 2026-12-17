import { currencyRequestCookie } from '../../apps/shell-super-app/api/market-currency/request.ts';
import assert from 'node:assert/strict';
import { Headers } from 'effect/http';
import { after, test } from 'node:test';
import { Effect, Exit, Layer, ManagedRuntime } from 'effect';
import { requireCurrencyAuthority } from '../../apps/shell-super-app/api/auth/currency-authority.ts';

const runtime = ManagedRuntime.make(Layer.empty);
after(runtime.dispose);
/** @typedef {Parameters<typeof requireCurrencyAuthority>[2]} Principal */
/** @type {Principal} */
const tenant = {
  authBindingId: 'binding',
  authContextRef: 'better-auth-session:one',
  authMethod: 'session',
  principalId: 'operator',
  tenantId: 'tenant',
};
const seller = { ...tenant, legalEntityId: 'seller' };
/** @param {{ company?: Principal, pricing?: Principal, refuse?: string, changeScope?: boolean }} [options] - Scenario overrides. */
const run = ({ changeScope = false, company = seller, pricing = tenant, refuse } = {}) => {
  /** @type {unknown[][]} */
  const calls = [];
  /** @type {WeakMap<object, string>} */
  const scopes = new WeakMap();
  const result = runtime.runSyncExit(
    requireCurrencyAuthority(
      {
        resolve: ({ correlationId, legalEntityScope, principal }) => {
          const resolved = { ...principal, correlationId, tenantId: changeScope ? 'other' : principal.tenantId };
          scopes.set(resolved, legalEntityScope);
          return Effect.succeed(resolved);
        },
      },
      {
        checkActionAuthorities: ({ actionKeys, scope }) => {
          calls.push([actionKeys, scopes.get(scope), scope.legalEntityId]);
          return Effect.succeed(
            actionKeys.map((actionKey) => ({
              actionKey,
              execute: scopes.get(scope) === refuse ? 'denied' : 'allowed',
              propose: 'allowed',
            })),
          );
        },
      },
      company,
      pricing,
      seller,
    ),
  );
  return { allowed: Exit.isSuccess(result), calls };
};
void test('direct execution requires the two exact registered actions in their owner scopes', () => {
  assert.deepEqual(run(), {
    allowed: true,
    calls: [
      [['commerce.customer-context.administer-purchase-currency-policy'], 'required', 'seller'],
      [['commerce.pricing.set-supported-currencies'], 'forbidden', undefined],
    ],
  });
});
void test('proposal-only and revoked execution fail closed for either owner', () => {
  for (const refuse of ['required', 'forbidden']) {
    assert.equal(run({ refuse }).allowed, false);
  }
});
void test('tenant, session, actor, company and resolved scope drift fail before probing any action', () => {
  /** @type {Partial<Principal>[]} */
  const changes = [
    { tenantId: 'other' },
    { authContextRef: 'better-auth-session:two' },
    { authBindingId: 'other' },
    { principalId: 'other' },
    { authMethod: 'api_key' },
    { impersonatedByPrincipalId: 'other' },
    { legalEntityId: 'other' },
  ];
  for (const change of changes) {
    for (const input of [{ company: { ...seller, ...change } }, { pricing: { ...tenant, ...change } }]) {
      assert.deepEqual(run(input), { allowed: false, calls: [] });
    }
  }
  assert.deepEqual(run({ changeScope: true }), { allowed: false, calls: [] });
});

void test('only a same-origin cookie is admitted; no forwarded identity headers', () => {
  const origin = 'https://shell.example';
  const request = { cookie: 'session=test', origin, 'x-principal-id': 'ignored' };
  const headers = currencyRequestCookie(Headers.fromInput(request), origin);
  assert.ok(headers);
  assert.deepEqual([...headers], [['cookie', request.cookie]]);
  for (const invalid of [
    { origin },
    { cookie: 'test' },
    { ...request, origin: 'https://another.example' },
    { ...request, 'sec-fetch-site': 'cross-site' },
    { ...request, authorization: 'Bearer test' },
    { ...request, 'x-api-key': 'test' },
  ]) {
    assert.equal(currencyRequestCookie(Headers.fromInput(invalid), origin), undefined);
  }
});
