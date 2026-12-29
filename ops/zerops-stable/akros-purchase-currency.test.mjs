import { operationalError } from '../rejection-test-helper.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createRequire } from 'node:module';

const { Effect } = await import(createRequire(new URL('../../app/package.json', import.meta.url)).resolve('effect'));
import { discover, reconcileCurrency } from '../../app/scripts/demo/seed-akros-purchase-currency.mts';
import { akrosCopyDestination } from '../../app/scripts/demo/akros-playground-copy.mts';
import {
  administerPurchaseCurrencyPolicy,
  currentPurchaseCurrencyPolicySet,
  emptyCustomerCommercePolicySet,
  toTrustedPurchaseCurrencyPolicyAdministrationCommand,
} from '../../app/verticals/commerce-customer-context/shared/domain/customer-commerce-policy-administration.ts';

const { legalEntityId: sellingLegalEntityId, tenantId } = akrosCopyDestination;
const validity = { from: '2020-01-01T00:00:00.000Z' };
const locales = { primary: 'en', supported: ['en'] };
const markets = ['CZ', 'SK', 'EU'].map((code) => ({
  currencyCode: code === 'CZ' ? 'CZK' : 'EUR',
  locales,
  marketCode: `AKROS-${code}`,
  marketId: randomUUID(),
  sellingLegalEntityId,
  state: 'ACTIVE',
  validity,
}));
test('native owner lifecycle: no dry-run or verify writes, recover after lost commit reply and converge', async () => {
  /** @type {Parameters<typeof administerPurchaseCurrencyPolicy>[0]} */
  let state = emptyCustomerCommercePolicySet('PURCHASE_CURRENCY');
  const definitions = markets.map(({ marketCode, marketId }) => ({
    channels: ['B2C'],
    lifecycle: 'ACTIVE',
    marketCode,
    marketRef: { tenantId, resourceId: marketId },
    sellingLegalEntityRef: { tenantId, resourceId: sellingLegalEntityId },
  }));
  let scheduled = false;
  let reads = 0;
  const client = {
    call: (_audience, path, _schema, input) => {
      if (path === '/reads/current-market-catalog') {
        return Effect.succeed({
          markets: definitions,
          associations: definitions.map((m) => ({
            ...m,
            channel: 'B2C',
            storefrontRef: { tenantId, appId: 'akros-storefront' },
          })),
        });
      }
      if (path === '/reads/records') {
        return Effect.succeed({
          markets: markets.map((m) => ({ ...m, currency: m.currencyCode })),
        });
      }
      assert.equal(path, '/reads/purchase-currency-policy-current');
      reads++;
      const current = currentPurchaseCurrencyPolicySet(state, input.at);
      return Effect.succeed(
        scheduled
          ? {
              ...current,
              completeness: { ...current.completeness, nextApplicabilityBoundary: '2099-01-01T00:00:00.000Z' },
            }
          : current,
      );
    },
  };
  const configured = await Effect.runPromise(discover(client));
  const lostReply = new Error('lost reply');
  const keys = new Set();
  /** @type {Parameters<typeof reconcileCurrency<Error, never>>[3]} */
  const administer = (payload, key) => {
    assert.equal(payload._tag, 'CREATE_REVISION');
    assert.equal(payload.revision.idempotencyKey, key);
    assert.ok(!keys.has(key));
    keys.add(key);
    const command = toTrustedPurchaseCurrencyPolicyAdministrationCommand(
      payload,
      {
        actionInvocationId: randomUUID(),
        actorPrincipalId: randomUUID(),
        sellingLegalEntityId,
        tenantId,
      },
      payload.revision.effectiveFrom,
    );
    const result = administerPurchaseCurrencyPolicy(state, command);
    assert.equal(result._tag, 'CHANGED');
    state = result.state;
    return state.generation === 1 ? Effect.fail(lostReply) : Effect.void;
  };
  /** @param {Parameters<typeof reconcileCurrency>[1]} mode */
  const run = (mode) => Effect.runPromise(reconcileCurrency(client, mode, configured, administer));
  scheduled = true;
  await assert.rejects(run('apply'), operationalError);
  assert.equal(keys.size, 0);
  scheduled = false;
  reads = 0;
  await run('dry-run');
  await assert.rejects(run('verify'), operationalError);
  assert.equal(keys.size, 0);
  await assert.rejects(run('apply'), (error) => error === lostReply);
  assert.equal(reads, 4);
  await run('apply');
  await run('verify');
  await run('apply');
  assert.equal(keys.size, 6);
});
test('new or switched offer currency flows through discovery; missing or duplicate settings stop', async () => {
  const marketId = randomUUID();
  const entry = {
    channels: ['B2C'],
    lifecycle: 'ACTIVE',
    marketCode: 'new-market',
    marketRef: { resourceId: marketId, tenantId },
    sellingLegalEntityRef: { resourceId: sellingLegalEntityId },
  };
  const config = { currency: 'JPY', marketCode: entry.marketCode, marketId };
  const read = (settings) =>
    Effect.runPromise(
      discover({
        call: (_, path) =>
          Effect.succeed(
            path === '/reads/records'
              ? { markets: settings }
              : {
                  associations: [{ ...entry, channel: 'B2C', storefrontRef: { appId: 'akros-storefront', tenantId } }],
                  markets: [entry],
                },
          ),
      }),
    );
  for (const currency of ['JPY', 'CHF']) {
    const expected = await read([{ ...config, currency }]);
    assert.equal(expected[0].currency, currency);
  }
  await assert.rejects(read([]), operationalError);
  await assert.rejects(read([config, { ...config, currency: 'CHF' }]), operationalError);
});
