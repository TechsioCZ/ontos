import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
import { proveIssuance, provision } from './stage-akros-currency.mjs';

const pin = `stable-t1ljmn3DRDafgi8AuPvhdQ-a ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`;
const readPin = () => pin;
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
  const keys = new Set();
  const run = (mode) =>
    Effect.runPromise(
      reconcileCurrency(client, mode, configured, (payload, key) => {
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
        return state.generation === 1 ? Effect.fail('lost reply') : Effect.void;
      }),
    );
  scheduled = true;
  await assert.rejects(run('apply'), { reason: /scheduled change/ });
  assert.equal(keys.size, 0);
  scheduled = false;
  reads = 0;
  await run('dry-run');
  await assert.rejects(run('verify'));
  assert.equal(keys.size, 0);
  await assert.rejects(run('apply'), /lost reply/);
  assert.equal(reads, 4);
  await run('apply');
  await run('verify');
  await run('apply');
  assert.equal(keys.size, 6);
});
test('post-delivery operator invokes packaged command and requires actual B2C issuance for all three markets', async () => {
  const projectId = 't1ljmn3DRDafgi8AuPvhdQ';
  const env = {
    ONTOS_AKROS_DESTINATION_PASSWORD: randomUUID(),
    STAGE_SHELL_URL: 'https://ontos-stage.web-revolution.cz',
    ZEROPS_APP_SERVICE_ID: 'a',
    ZEROPS_PROJECT_ID: projectId,
    ZEROPS_STOREFRONT_SERVICE_ID: 'b',
    ZEROPS_TOKEN: randomUUID(),
  };
  const directory = markets.map(({ marketCode, marketId }) => ({
    effectivePeriod: { startsAt: validity.from },
    lifecycle: 'ACTIVE',
    marketCode,
    marketRef: { resourceId: marketId },
    sellingLegalEntityRef: { resourceId: sellingLegalEntityId },
    supportedLocales: locales.supported,
  }));
  const replies = [
    { id: projectId },
    ...['app', 'storefront'].map((name, i) => ({
      id: i ? 'b' : 'a',
      name,
      projectId,
      status: 'ACTIVE',
      subdomainAccess: false,
    })),
    {
      list: ['ID', 'SECRET'].map((id) => ({
        id,
        key: `ONTOS_STOREFRONT_CLIENT_${id}`,
        content: randomUUID(),
      })),
      total: 2,
    },
    { access_token: randomUUID() },
    { channel: 'B2C', markets },
    {
      associations: directory.map((m) => ({
        ...m,
        channel: 'B2C',
        storefrontRef: { tenantId, appId: 'akros-storefront' },
      })),
      markets: directory,
    },
    ...markets.map((m) => ({ market: { ...m, configured: true, currency: m.currencyCode } })),
  ];
  const expected = markets.map((m) => ({
    channelId: 'B2C',
    commerceMarketId: m.marketId,
    currency: m.currencyCode,
    sellingLegalEntityId,
    storefrontId: 'akros-storefront',
  }));
  let invoked = false;
  await provision('apply', {
    env,
    fetchImpl: async (url, options) => {
      if (url.endsWith('/oauth2/token')) {
        assert.ok(invoked);
      }
      if (url.endsWith('/markets')) {
        assert.ok(invoked);
        assert.equal(options.headers['ontos-channel'], 'B2C');
        assert.ok(url.endsWith('/storefront/v1/markets'));
      }
      return Response.json(replies.shift());
    },
    readPin,
    exec: (path, _args, { input: script }) => {
      if (path.endsWith('ssh-keygen')) return '';
      if (script.includes('STABLE_AKROS_APP')) return 'STABLE_AKROS_APP';
      assert.ok(script.endsWith('node scripts/demo/seed-akros-purchase-currency.mts --mode apply'));
      invoked = true;
      return `AKROS_MARKETS=${JSON.stringify(expected)}`;
    },
  });
  assert.equal(replies.length, 0);
  assert.throws(() =>
    proveIssuance(
      { channel: 'B2C', markets: [...markets, { ...markets[0], sellingLegalEntityId: randomUUID() }] },
      expected,
    ),
  );
  assert.throws(() =>
    proveIssuance({ channel: 'B2C', markets: markets.map((m) => ({ ...m, currencyCode: 'EUR' })) }, expected),
  );
});

test('new or switched offer currency flows through discovery and proof; missing or duplicate settings stop', async () => {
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
    proveIssuance(
      {
        channel: 'B2C',
        markets: [
          {
            currencyCode: currency,
            locales,
            marketCode: entry.marketCode,
            marketId,
            sellingLegalEntityId,
            state: 'ACTIVE',
            validity,
          },
        ],
      },
      expected,
    );
  }
  await assert.rejects(read([]));
  await assert.rejects(read([config, { ...config, currency: 'CHF' }]));
});
test('VPN operator pins services and remote origin without PAT and cannot declare issuance success', async () => {
  const env = {
    ZEROPS_PROJECT_ID: 't1ljmn3DRDafgi8AuPvhdQ',
    ZEROPS_APP_SERVICE_ID: 'a',
    ZEROPS_STOREFRONT_SERVICE_ID: 'b',
    STAGE_SHELL_URL: 'https://ontos-stage.web-revolution.cz',
  };
  const secret = randomUUID();
  const encoded = Buffer.from(secret).toString('base64');
  let reads = 0;
  const sessions = [];
  const options = {
    env,
    vpnOperator: true,
    readPin,
    readPassword: () => {
      reads++;
      return secret;
    },
    exec: (path, args, opts) => {
      if (path.endsWith('/zcli')) {
        assert.deepEqual(args, ['service', 'list', '--project-id', env.ZEROPS_PROJECT_ID]);
        return '│ a │ app │ ACTIVE │\n│ b │ storefront │ ACTIVE │';
      }
      if (path.endsWith('ssh-keygen')) return '';
      assert.equal(path, '/usr/bin/ssh');
      sessions.push([...args]);
      assert.deepEqual(args.slice(-2), ['app', 'sh -l -s']);
      for (const value of [
        'StrictHostKeyChecking=yes',
        'GlobalKnownHostsFile=/dev/null',
        'IdentityAgent=none',
        'HostKeyAlias=stable-t1ljmn3DRDafgi8AuPvhdQ-a',
      ])
        assert.ok(args.includes(value));
      const hosts = args.find((a) => a.startsWith('UserKnownHostsFile=')).split('=')[1];
      assert.equal(readFileSync(hosts, 'utf8'), `${pin}\n`);
      assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'pipe']);
      for (const value of [secret, encoded]) assert.ok(!JSON.stringify([args, opts.env]).includes(value));
      if (sessions.length === 1) {
        assert.equal(reads, 0);
        assert.ok(!opts.input.includes('PASSWORD'));
        return 'STABLE_AKROS_APP';
      }
      assert.ok(opts.input.includes(encoded));
      return 'AKROS_MARKETS=[{}]';
    },
  };
  await assert.rejects(provision('apply', { ...options, exec: () => '│ x │ app │ ACTIVE │' }), /mismatch/);
  for (const record of ['', pin.replace('-a ', '-other '), `${pin}\n${pin}`, pin.replace('AAA', 'xxx')])
    await assert.rejects(provision('apply', { ...options, readPin: () => record }), /pin/);
  assert.equal(sessions.length, 0);
  const failAt = (reply) =>
    provision('apply', {
      ...options,
      exec: (path, ...args) => (path.endsWith('/ssh') ? reply() : options.exec(path, ...args)),
    });
  await assert.rejects(
    failAt(() => {
      throw new Error('host key mismatch');
    }),
    /SSH operation failed/,
  );
  await assert.rejects(
    failAt(() => 'wrong origin'),
    /app mismatch/,
  );
  assert.equal(reads, 0);
  assert.equal(await provision('apply', options), 'issuance-pending');
  assert.equal(reads, 1);
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessions[0], sessions[1]);
  let checked = false;
  await assert.rejects(
    failAt(() => {
      if (checked) throw new Error(secret + encoded);
      checked = true;
      return 'STABLE_AKROS_APP';
    }),
    (error) => error.message === 'STABLE SSH operation failed' && !error.cause,
  );
});
