import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setupBusiness } from './business-storefront.mjs';
import { DEV_PROJECT_ID, DEV_SHOP_ID } from './lifecycle.mjs';
import { DEMO_TENANT_ID as tenantId, STOREFRONT_LAUNCHER } from './demo-storefront.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'demo-business-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'client');
  const config = JSON.parse(readFileSync(new URL('../zerops-stable/example.config.json', import.meta.url)));
  config.projectId = DEV_PROJECT_ID;
  for (const key of ['shop', 'n1']) {
    delete config.services[key];
    delete config.variables[key];
  }
  config.origins = {
    shell: 'https://ontos.web-revolution.cz',
    shop: 'https://ontos-shop.web-revolution.cz',
    storefront: 'https://ontos-akros.web-revolution.cz',
    n1: 'https://ontos-n1.web-revolution.cz',
  };
  const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
  const owner = { email: 'demo-owner@ontos.web-revolution.cz', principalId: randomUUID(), password: 'owner-fixture' };
  const input = { config, apply: true, output, demo: { tenantId, legalEntityId, owner } };
  const view = {
    tenantId,
    legalEntityId,
    marketId: '2e3f187e-edd1-5139-807d-a7ecc48ca3a9',
    origin: config.origins.shop,
    channel: 'B2B',
    marketCode: 'ONTOS-DEMO-B2B-CZ',
    locale: 'cs',
    storefrontAppId: 'ontos-demo-b2b',
    storefrontApplicationId: randomUUID(),
  };
  const clientId = randomUUID();
  const principal = {
    tenantId,
    legalEntityId,
    principalId: clientId,
    trustedStorefrontId: view.storefrontAppId,
    trustedStorefrontResourceId: view.storefrontApplicationId,
  };
  const managed = [{ displayName: 'ontos-demo-reference-shop-client', principalId: randomUUID() }];
  const events = [];
  const deps = {
    client: {
      project: async () => ({ id: DEV_PROJECT_ID }),
      service: async (id) => ({
        id,
        projectId: DEV_PROJECT_ID,
        status: 'ACTIVE',
        name: Object.keys(config.services).find((k) => config.services[k] === id),
      }),
      shop: async () => ({ id: DEV_SHOP_ID, name: 'shop', projectId: DEV_PROJECT_ID, status: 'ACTIVE' }),
    },
    shell: {
      signIn: async () => 'cookie',
      listManaged: async () => [...managed],
      createServicePrincipal: async (_, displayName) => {
        events.push('create');
        managed.push({ displayName, principalId: clientId, principalStatus: 'active', kind: 'service', key: null });
        return clientId;
      },
      issueManagedKey: async (_, id, name) => {
        assert.equal(id, clientId);
        assert.equal(name, 'ontos-demo-b2b');
        events.push('issue');
        managed[1].key = { name, bindingStatus: 'active', enabled: true };
        return 'secret-fixture';
      },
    },
    post: async (_, route) => {
      events.push(route);
      return { secret: 'operator-fixture', authBindingId: randomUUID() };
    },
    launch: (args) => {
      assert.equal(args.businessSite, true);
      assert.equal(args.referenceSite, undefined);
      assert.equal(args.ownerPrincipalId, owner.principalId);
      return view;
    },
    remote: (script, options) => {
      assert.deepEqual(options, { withhold: true });
      assert.doesNotMatch(script, /identity-provider|projection|ontos-demo-reference|secret-fixture|operator-fixture/);
      if (script.includes('storefront-client.mts')) {
        assert.ok(
          script.includes(
            `--principal-id ${clientId} --storefront-app-id 'ontos-demo-b2b' --legal-entity-id ${legalEntityId}`,
          ),
        );
      }
      events.push('remote');
      return { status: 0 };
    },
    request: async (url, init) => {
      assert.equal(init.redirect, 'error');
      if (url.endsWith('/session'))
        return Response.json({
          state: 'authenticated',
          identity: { tenantId, legalEntityId, email: owner.email, principalId: owner.principalId },
        });
      assert.equal(init.headers.authorization, `Basic ${Buffer.from(`${clientId}:secret-fixture`).toString('base64')}`);
      events.push('verify');
      return Response.json({
        token_type: 'Bearer',
        access_token: `a.${Buffer.from(JSON.stringify({ tokenUse: 'storefront_client_access', principal })).toString('base64url')}.b`,
      });
    },
  };
  return { run: () => setupBusiness(input, deps), input, view, events, managed, deps, principal, output, clientId };
}

test('private proof handoff, one dedicated issuance, then read-only reuse', async (t) => {
  const f = fixture(t);
  assert.equal(await f.run(), undefined);
  assert.equal(statSync(f.output).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(f.output)), {
    clientId: f.clientId,
    marketId: f.view.marketId,
    secret: 'secret-fixture',
    sellingLegalEntityId: f.view.legalEntityId,
    storefrontAppId: 'ontos-demo-b2b',
    storefrontApplicationId: f.view.storefrontApplicationId,
  });
  await f.run();
  assert.deepEqual(f.events, [
    'create',
    '/identity/api-keys/self',
    'remote',
    '/identity/api-keys/self/status',
    'remote',
    'issue',
    'verify',
    '/sign-out',
    'verify',
    '/sign-out',
  ]);
  chmodSync(f.output, 0o644);
  await assert.rejects(f.run());
  assert.equal(f.events.at(-1), '/sign-out');
});
test('refuses other targets, B2C adoption, shared principals, and existing files', async (t) => {
  for (const change of [
    (f) => (f.input.apply = false),
    (f) => (f.input.config.origins.shop = 'https://invalid.example'),
    (f) => (f.input.demo.legalEntityId = randomUUID()),
    (f) => (f.view.channel = 'B2C'),
    (f) => (f.view.storefrontAppId = 'ontos-demo-reference'),
    (f) => (f.managed[0].displayName = 'ontos-demo-b2b-client'),
    (f) => (f.managed[0].principalId = f.clientId),
    (f) => writeFileSync(f.output, 'existing'),
  ]) {
    const f = fixture(t);
    change(f);
    await assert.rejects(f.run());
    assert.ok(!f.events.includes('remote') && !f.events.includes('issue'));
  }
});
test('registration refusal revokes operator and signs out without issuance', async (t) => {
  const f = fixture(t);
  f.deps.remote = () => ({ status: 1 });
  await assert.rejects(f.run());
  assert.deepEqual(f.events, ['create', '/identity/api-keys/self', '/identity/api-keys/self/status', '/sign-out']);
  await assert.rejects(f.run());
});
test('wrong token binding refuses without losing or rotating the issued key', async (t) => {
  const f = fixture(t);
  f.principal.trustedStorefrontId = 'ontos-demo-reference';
  await assert.rejects(f.run());
  f.principal.trustedStorefrontId = 'ontos-demo-b2b';
  await f.run();
  assert.equal(f.events.filter((e) => e === 'issue').length, 1);
});

test('assembled B2B launcher reaches company Registry read and closes both sessions on refusal', async (t) => {
  const f = fixture(t);
  let input;
  f.deps.launch = (args) => {
    input = args;
    throw new Error('captured');
  };
  await assert.rejects(f.run(), /captured/u);
  const offline = `
    let tenant = false;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/auth/context/tenant')) tenant = true;
      if (path.endsWith('/auth/session')) return Response.json({state: tenant ? 'tenant_authenticated' : 'authenticated',
        identity: { tenantId: input.tenantId, legalEntityId: input.legalEntityId, email: input.email, principalId: input.ownerPrincipalId }});
      if (path.endsWith('/shell/composition')) return Response.json({state:'available',compositionRevision:'fixture'});
      if (path.endsWith('/auth/gateway-context')) {
        const body = await new Response(init.body).json();
        if (tenant && body.legalEntityId === input.legalEntityId && body.audience === 'storefront-registry') console.error('company-registry');
        return Response.json({}, {status:403});
      }
      if (path.endsWith('/auth/sign-out')) console.error('closed');
      return Response.json({});
    };
  `;
  const result = spawnSync(
    process.execPath,
    ['--no-warnings', '--input-type=module', '-e', offline + STOREFRONT_LAUNCHER],
    {
      cwd: new URL('../../app/', import.meta.url),
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
      timeout: 15000,
    },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /company-registry\nclosed\nclosed/u);
  assert.ok(!result.stderr.includes(input.password));
});
