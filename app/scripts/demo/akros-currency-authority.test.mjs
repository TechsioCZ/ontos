import { currencyRequestCookie } from '../../apps/shell-super-app/api/market-currency/request.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Effect, Exit } from 'effect';
import { requireCurrencyAuthority } from '../../apps/shell-super-app/api/auth/currency-authority.ts';

const tenant = {
  authMethod: 'session',
  principalId: 'operator',
  tenantId: 'tenant',
  authBindingId: 'binding',
  authContextRef: 'better-auth-session:one',
};
const seller = { ...tenant, legalEntityId: 'seller' };
const run = ({ company = seller, pricing = tenant, refuse, changeScope = false } = {}) => {
  const calls = [];
  const result = Effect.runSyncExit(
    requireCurrencyAuthority(
      {
        resolve: ({ principal, legalEntityScope, correlationId }) =>
          Effect.succeed({
            ...principal,
            correlationId,
            legalEntityScope,
            ...(changeScope ? { tenantId: 'other' } : {}),
          }),
      },
      {
        checkActionAuthorities: ({ actionKeys, scope }) => {
          calls.push([actionKeys, scope.legalEntityScope, scope.legalEntityId]);
          return Effect.succeed(
            actionKeys.map((actionKey) => ({
              actionKey,
              execute: scope.legalEntityScope === refuse ? 'denied' : 'allowed',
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
await test('direct execution requires the two exact registered actions in their owner scopes', () => {
  assert.deepEqual(run(), {
    allowed: true,
    calls: [
      [['commerce.customer-context.administer-purchase-currency-policy'], 'required', 'seller'],
      [['commerce.pricing.set-supported-currencies'], 'forbidden', undefined],
    ],
  });
});
await test('proposal-only and revoked execution fail closed for either owner', () => {
  for (const refuse of ['required', 'forbidden']) assert.equal(run({ refuse }).allowed, false);
});
await test('tenant, session, actor, company and resolved scope drift fail before probing any action', () => {
  for (const change of [
    { tenantId: 'other' },
    { authContextRef: 'better-auth-session:two' },
    { authBindingId: 'other' },
    { principalId: 'other' },
    { authMethod: 'api_key' },
    { impersonatedByPrincipalId: 'other' },
    { legalEntityId: 'other' },
  ]) {
    for (const input of [{ company: { ...seller, ...change } }, { pricing: { ...tenant, ...change } }])
      assert.deepEqual(run(input), { allowed: false, calls: [] });
  }
  assert.deepEqual(run({ changeScope: true }), { allowed: false, calls: [] });
});

await test('only a same-origin cookie is admitted; no forwarded identity headers', () => {
  const origin = 'https://shell.example';
  const request = { origin, cookie: 'session=test', 'x-principal-id': 'ignored' };
  const headers = currencyRequestCookie(request, origin);
  assert.ok(headers);
  assert.deepEqual([...headers], [['cookie', request.cookie]]);
  for (const invalid of [
    { origin },
    { cookie: 'test' },
    { ...request, origin: 'https://another.example' },
    { ...request, 'sec-fetch-site': 'cross-site' },
    { ...request, authorization: 'Bearer test' },
    { ...request, 'x-api-key': 'test' },
  ])
    assert.equal(currencyRequestCookie(invalid, origin), undefined);
});
