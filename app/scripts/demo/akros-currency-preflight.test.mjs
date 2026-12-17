import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { Effect, Exit, Redacted } from 'effect';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import { marketId, reset, state } from './akros-currency-owners.mjs';

const { tenantId, legalEntityId } = currencyTarget;
const command = {
  _tag: 'ConfigureMarket',
  marketId,
  marketCode: 'SHOP',
  expectedRevision: 7,
  currency: 'PLN',
  exchangeRate: '1',
  roundingMinor: 10,
  offerMode: 'WHOLE_CATALOGUE',
};
const intent = { command, marketId, tenantId, legalEntityId, consent: 'extend-tenant-support-and-reconcile-seller' };
// Redirect only the operation’s owner I/O; load the real planning code and schemas.
const clients = new Set([
  '@app/commerce-market-catalog/api/client',
  '@app/merchandise/apis/records/client',
  '@app/merchandise/apis/manage-markets-action/client',
  '@app/pricing-contracts/current-supported-currencies/client',
  '@app/pricing/api/client',
  '@app/commerce-customer-context/api/client',
]);
const operations = new URL('../../apps/shell-super-app/api/market-currency/operations.ts', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === operations.href && clients.has(specifier)) {
      return { shortCircuit: true, url: new URL('./akros-currency-owners.mjs', import.meta.url).href };
    }
    return next(specifier, context);
  },
});
const { saveCurrency } = await import('../../apps/shell-super-app/api/market-currency/operations.ts').finally(() =>
  hooks.deregister(),
);
const run = async (options = {}) => {
  reset({
    row: { ...command, currency: 'EUR', revision: 7 },
    currencies: ['EUR', 'PLN'],
    writes: [],
    candidates: [],
    generation: 1,
    pricingReads: 0,
    sellerReads: 0,
    ...options,
  });
  return Effect.runPromiseExit(
    saveCurrency(
      {
        tenantId,
        legalEntityId,
        gateway: () => Effect.succeed({ credential: Redacted.make('test'), options: {} }),
      },
      intent,
    ),
  );
};
const choices = (currencyCode) =>
  ['ALLOWED_CURRENCY_CONSTRAINT', 'DEFAULT_CURRENCY'].map((kind) => ({
    scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
    value: { kind, currencyCode },
    policyRevisionId: kind,
  }));
for (const [name, options] of Object.entries({
  'duplicate constraint': { candidates: [...choices('PLN'), { ...choices('PLN')[0], policyRevisionId: 'another' }] },
  'duplicate revision': { candidates: choices('PLN').map((entry) => ({ ...entry, policyRevisionId: 'same' })) },
  'EUR default': { candidates: choices('EUR').slice(1) },
  'EUR constraint': { candidates: choices('EUR').slice(0, 1) },
  'seller read denied': { deny: 'commerce-customer-context' },
  'pricing read denied': { deny: 'pricing' },
  'seller schedule': { schedule: 'seller' },
  'pricing schedule': { schedule: 'pricing' },
  'ninth currency': { currencies: ['AUD', 'CAD', 'CZK', 'EUR', 'GBP', 'JPY', 'NOK', 'USD'] },
  'changed seller generation': { drift: 'seller' },
  'changed pricing schedule revision': { drift: 'pricing' },
}))
  await test(`EUR to PLN refuses ${name} without any write`, async () => {
    assert.ok(Exit.isFailure(await run(options)));
    assert.deepEqual(state.writes, []);
    assert.equal(state.row.currency, 'EUR');
  });
await test('compatible PLN policy is preserved and changed settings are read back', async () => {
  const result = await run({ candidates: choices('PLN') });
  assert.ok(Exit.isSuccess(result));
  assert.deepEqual(result.value, { revision: 8, status: 'verified' });
  assert.deepEqual(state.writes, ['configure']);
});
await test('unchanged resave repairs the missing policy once, converged resave writes nothing', async () => {
  const row = { ...command, revision: 7 };
  const result = await run({ row });
  assert.ok(Exit.isSuccess(result));
  assert.deepEqual(result.value, { revision: 7, status: 'verified' });
  assert.deepEqual(state.writes, ['ALLOWED_CURRENCY_CONSTRAINT', 'DEFAULT_CURRENCY']);
  const again = await run({ row, candidates: state.candidates, generation: state.generation });
  assert.ok(Exit.isSuccess(again));
  assert.deepEqual(again.value, { revision: 7, status: 'verified' });
  assert.deepEqual(state.writes, []);
});

await test('adds PLN to existing support and verifies the owner receipt before provisioning', async () => {
  const result = await run({ currencies: ['CZK', 'EUR'] });
  assert.ok(Exit.isSuccess(result));
  assert.deepEqual(result.value, { revision: 8, status: 'verified' });
  assert.deepEqual(state.currencies, ['CZK', 'EUR', 'PLN']);
  assert.deepEqual(state.writes, ['configure', 'pricing', 'ALLOWED_CURRENCY_CONSTRAINT', 'DEFAULT_CURRENCY']);
});
await test('never replans against seller changes after settings commit', async () => {
  const result = await run({ currencies: ['EUR'], changeAfterSave: true });
  assert.ok(Exit.isSuccess(result));
  assert.deepEqual(result.value, { revision: 8, status: 'incomplete' });
  assert.deepEqual(state.writes, ['configure']);
});
