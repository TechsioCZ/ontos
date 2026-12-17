import assert from 'node:assert/strict';
import test from 'node:test';
import { currencyPlan } from '../../app/verticals/commerce-customer-context/src/integrations/currency-plan.ts';

const markets = ['CZK', 'EUR', 'EUR', 'PLN'].map((currency, i) => ({
  channelId: 'B2C',
  commerceMarketId: ['CZ', 'SK', 'EU', 'PL'][i],
  currency,
  sellingLegalEntityId: 'seller',
  storefrontId: 'akros-storefront',
}));
test('each association gets its configured currency, partial and complete reruns converge', () => {
  const plan = currencyPlan([...markets, ...markets], []);
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(
    plan.writes.map(({ value }) => value.currencyCode),
    ['CZK', 'CZK', 'EUR', 'EUR', 'EUR', 'EUR', 'PLN', 'PLN'],
  );
  for (let i = 0; i <= plan.writes.length; i++) {
    assert.deepEqual(currencyPlan(markets, plan.writes.slice(0, i)), {
      problems: [],
      writes: plan.writes.slice(i),
    });
  }
});
test('preserve valid inherited choice, never widen a conflicting restriction', () => {
  const scope = { kind: 'SELLER', sellingLegalEntityId: 'seller' };
  const allow = {
    scope,
    value: { currencyCode: 'EUR', kind: 'ALLOWED_CURRENCY_CONSTRAINT' },
  };
  const choice = { scope, value: { currencyCode: 'EUR', kind: 'DEFAULT_CURRENCY' } };
  assert.deepEqual(currencyPlan(markets, [allow, choice]), {
    problems: ['CZ:B2C', 'PL:B2C'],
    writes: [],
  });
  assert.deepEqual(currencyPlan(markets, [allow]).problems, ['CZ:B2C', 'PL:B2C']);
  assert.equal(currencyPlan(markets, [allow, choice, choice]).problems.length, 4);
});
