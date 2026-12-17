import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { Cause, Effect, Exit, Layer, ManagedRuntime, Redacted, Schema } from 'effect';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import { marketId, reset, snapshot } from './akros-currency-owners.mjs';
import { CurrencyConflictError } from '../../apps/shell-super-app/api/market-currency/currency-save-flow.ts';

const { legalEntityId, tenantId } = currencyTarget;
const runtime = ManagedRuntime.make(Layer.empty);
after(runtime.dispose);
/**
 * @param {string} name - Native test name.
 * @param {Effect.Effect<void>} program - Scenario and assertions, scoped to this suite's runtime.
 */
const testSave = (name, program) => {
  void test(name, (_context, done) => {
    runtime.runCallback(program, {
      onExit: (exit) => {
        if (Exit.isFailure(exit)) {
          done(Cause.squash(exit.cause));
        } else {
          done();
        }
      },
    });
  });
};
/** @typedef {import('../../apps/shell-super-app/api/market-currency/currency-save.ts').CurrencySaveIntent} Intent */
/** @type {Intent['command']} */
const command = {
  _tag: 'ConfigureMarket',
  currency: 'PLN',
  exchangeRate: '1',
  expectedRevision: 7,
  marketCode: 'SHOP',
  marketId,
  offerMode: 'WHOLE_CATALOGUE',
  roundingMinor: 10,
};
/** @type {Intent} */
const intent = { command, consent: 'extend-tenant-support-and-reconcile-seller', legalEntityId, marketId, tenantId };
// Redirect only the operation’s owner I/O; load the real planning code and schemas.
const clients = new Set([
  '@app/commerce-market-catalog/api/client',
  '@app/merchandise/apis/records/client',
  '@app/merchandise/apis/manage-markets-action/client',
  '@app/pricing-contracts/current-supported-currencies/client',
  '@app/pricing/api/client',
  '@app/shared-contracts/client-runtime',
]);
const operations = new URL('../../apps/shell-super-app/api/market-currency/operations.ts', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === operations.href && clients.has(specifier)) {
      return { shortCircuit: true, url: new URL('akros-currency-owners.mjs', import.meta.url).href };
    }
    return next(specifier, context);
  },
});
const { saveCurrency } = await import('../../apps/shell-super-app/api/market-currency/operations.ts').finally(() =>
  hooks.deregister(),
);
/** @param {Partial<ReturnType<typeof snapshot>>} [options] - Scenario overrides. */
const run = (options = {}) =>
  Effect.suspend(() => {
    reset({
      candidates: [],
      currencies: ['EUR', 'PLN'],
      generation: 1,
      pricingReads: 0,
      row: { ...command, currency: 'EUR', revision: 7 },
      sellerReads: 0,
      writes: [],
      ...options,
    });
    return Effect.exit(
      saveCurrency(
        {
          gateway: () =>
            Effect.succeed({
              credential: Redacted.make('test'),
              options: { baseUrl: 'https://owner.invalid', compositionRevision: 'test' },
            }),
          legalEntityId,
          tenantId,
        },
        intent,
      ),
    );
  });
/** @param {string} currencyCode - Seller policy currency. */
const choices = (currencyCode) =>
  ['ALLOWED_CURRENCY_CONSTRAINT', 'DEFAULT_CURRENCY'].map((kind) => ({
    policyRevisionId: kind,
    scope: { kind: 'SELLER', sellingLegalEntityId: legalEntityId },
    value: { currencyCode, kind },
  }));
const isConflict = Schema.is(CurrencyConflictError);
/**
 * @param {Exit.Exit<unknown, unknown>} exit - A refused save.
 * @returns {unknown} What the operator is told: the conflict's reason, or the bare failure.
 */
const refusal = (exit) => {
  const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
  return isConflict(failure) ? failure.reason : failure;
};
const policyReview = 'purchase-policy';
/** @type {Record<string, string>} */
const told = {
  'changed pricing schedule revision': 'changed',
  'changed seller generation': 'changed',
  'duplicate constraint': policyReview,
  'duplicate revision': policyReview,
  'EUR constraint': policyReview,
  'EUR default': policyReview,
  'ninth currency': 'pricing',
  'pricing read denied': 'unavailable',
  'pricing schedule': 'pricing',
  'seller read denied': 'unavailable',
  'seller schedule': policyReview,
};
for (const [name, options] of Object.entries({
  'changed pricing schedule revision': { drift: 'pricing' },
  'changed seller generation': { drift: 'seller' },
  'duplicate constraint': {
    candidates: [
      ...choices('PLN'),
      ...choices('PLN')
        .slice(0, 1)
        .map((entry) => ({ ...entry, policyRevisionId: 'another' })),
    ],
  },
  'duplicate revision': { candidates: choices('PLN').map((entry) => ({ ...entry, policyRevisionId: 'same' })) },
  'EUR constraint': { candidates: choices('EUR').slice(0, 1) },
  'EUR default': { candidates: choices('EUR').slice(1) },
  'ninth currency': { currencies: ['AUD', 'CAD', 'CZK', 'EUR', 'GBP', 'JPY', 'NOK', 'USD'] },
  'pricing read denied': { deny: 'pricing' },
  'pricing schedule': { schedule: 'pricing' },
  'seller read denied': { deny: 'commerce-customer-context' },
  'seller schedule': { schedule: 'seller' },
})) {
  testSave(
    `EUR to PLN refuses ${name} without any write and says why`,
    Effect.gen(function* refuses() {
      const result = yield* run(options);
      assert.ok(Exit.isFailure(result));
      assert.ok(Exit.hasFails(result));
      assert.equal(refusal(result), told[name]);
      assert.deepEqual(snapshot().writes, []);
      assert.equal(snapshot().row.currency, 'EUR');
    }),
  );
}
testSave(
  'compatible PLN policy is preserved and changed settings are read back',
  Effect.gen(function* preserves() {
    const result = yield* run({ candidates: choices('PLN') });
    assert.ok(Exit.isSuccess(result));
    assert.deepEqual(result.value, { revision: 8, status: 'verified' });
    assert.deepEqual(snapshot().writes, ['configure']);
  }),
);
testSave(
  'unchanged resave repairs the missing policy once, converged resave writes nothing',
  Effect.gen(function* repairs() {
    const row = { ...command, revision: 7 };
    const result = yield* run({ row });
    assert.ok(Exit.isSuccess(result));
    assert.deepEqual(result.value, { revision: 7, status: 'verified' });
    assert.deepEqual(snapshot().writes, ['ALLOWED_CURRENCY_CONSTRAINT', 'DEFAULT_CURRENCY']);
    const again = yield* run({ candidates: snapshot().candidates, generation: snapshot().generation, row });
    assert.ok(Exit.isSuccess(again));
    assert.deepEqual(again.value, { revision: 7, status: 'verified' });
    assert.deepEqual(snapshot().writes, []);
  }),
);

testSave(
  'adds PLN to existing support and verifies the owner receipt before provisioning',
  Effect.gen(function* provisions() {
    const result = yield* run({ currencies: ['CZK', 'EUR'] });
    assert.ok(Exit.isSuccess(result));
    assert.deepEqual(result.value, { revision: 8, status: 'verified' });
    assert.deepEqual(snapshot().currencies, ['CZK', 'EUR', 'PLN']);
    assert.deepEqual(snapshot().writes, ['configure', 'pricing', 'ALLOWED_CURRENCY_CONSTRAINT', 'DEFAULT_CURRENCY']);
  }),
);
testSave(
  'never replans against seller changes after settings commit',
  Effect.gen(function* pins() {
    const result = yield* run({ changeAfterSave: true, currencies: ['EUR'] });
    assert.ok(Exit.isSuccess(result));
    assert.deepEqual(result.value, { revision: 8, status: 'incomplete' });
    assert.deepEqual(snapshot().writes, ['configure']);
  }),
);
