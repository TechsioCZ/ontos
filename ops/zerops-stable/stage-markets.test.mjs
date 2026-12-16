import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyStageMarkets } from './stage-markets.mjs';

const env = {
  ZEROPS_PROJECT_ID: 't1ljmn3DRDafgi8AuPvhdQ', ZEROPS_TOKEN: 'provider',
  ZEROPS_STOREFRONT_SERVICE_ID: 'one', ZEROPS_SHOP_STOREFRONT_SERVICE_ID: 'two', ZEROPS_N1_STOREFRONT_SERVICE_ID: 'three',
  STAGE_SHELL_URL: 'https://ontos-stage.web-revolution.cz',
  STAGE_STOREFRONT_URL: 'https://ontos-stage-akros.web-revolution.cz',
  STAGE_SHOP_URL: 'https://ontos-stage-shop.web-revolution.cz',
  STAGE_N1_URL: 'https://ontos-stage-n1.web-revolution.cz',
};
const market = {
  marketId: 'cz', marketCode: 'CZ', sellingLegalEntityId: '65abc445-cd25-4320-9e83-a3b6aaa94902',
  locales: { primary: 'cs', supported: ['cs'] }, state: 'ACTIVE', validity: { from: '2026-01-01T00:00:00Z' },
};
const priced = { ...market, currencyCode: 'CZK' };

// Exercise the real read-only Zerops clients as well as both Shell requests with one offline transport.
const fixture = () => {
  const requests = [];
  const replies = [];
  const api = 'https://api.app-prg1.zerops.io/api/rest/public';
  const add = (url, body) => replies.push({ url, body, status: 200 });
  const services = [
    ['one', 'storefront', [market, priced]],
    ['two', 'shop', []],
    ['three', 'n1', [market]],
  ];
  add(`${api}/project/${env.ZEROPS_PROJECT_ID}`, { id: env.ZEROPS_PROJECT_ID });
  for (const [id, name] of services) {
    add(`${api}/service-stack/${id}`, { id, name, projectId: env.ZEROPS_PROJECT_ID, status: 'ACTIVE', subdomainAccess: false });
  }
  for (const [id, , markets] of services) {
    add(`${api}/service-stack/${id}/user-data?limit=100&offset=0`, { total: 2, list: [
      { id: 'a', key: 'ONTOS_STOREFRONT_CLIENT_ID', content: id },
      { id: 'b', key: 'ONTOS_STOREFRONT_CLIENT_SECRET', content: `secret-${id}` },
    ] });
    add(`${env.STAGE_SHELL_URL}/shell-super-app-api/auth/oauth2/token`, { access_token: `token-${id}` });
    add(`${env.STAGE_SHELL_URL}/commerce-storefront-api-api/storefront/v1/markets`, { channel: 'B2C', markets });
  }
  const fetchImpl = async (url, options) => {
    const reply = replies[requests.length];
    requests.push({ url, ...options });
    assert.equal(url, reply.url);
    if (reply.raw) return new Response(reply.raw, { status: reply.status });
    return Response.json(reply.body, { status: reply.status });
  };
  return { requests, replies, run: (override) => verifyStageMarkets({ env: { ...env, ...override }, fetchImpl }) };
};

test('all identities precede secret reads; each pair and bearer goes only to its pinned Shell endpoint', async () => {
  const { requests, run } = fixture();
  await run();
  assert.equal(requests.length, 13);
  for (const request of requests) {
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
    if (request.url.startsWith('https://api.app-prg1.zerops.io/')) {
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.authorization, 'Bearer provider');
    }
  }
  for (const [index, id] of [[5, 'one'], [8, 'two'], [11, 'three']]) {
    const auth = requests[index];
    assert.equal(auth.method, 'POST');
    assert.equal(auth.body, 'grant_type=client_credentials');
    assert.equal(auth.headers.authorization, `Basic ${Buffer.from(`${id}:secret-${id}`).toString('base64')}`);
    assert.equal(requests[index + 1].method, 'GET');
    assert.deepEqual(requests[index + 1].headers, { authorization: `Bearer token-${id}`, 'ontos-channel': 'B2C' });
  }
});

test('refuses other targets before any access', async () => {
  for (const key of ['ZEROPS_PROJECT_ID', 'STAGE_SHELL_URL', 'STAGE_STOREFRONT_URL', 'STAGE_SHOP_URL', 'STAGE_N1_URL']) {
    const { run, requests } = fixture();
    await assert.rejects(run({ [key]: `${env[key]}.invalid` }), /preserved STABLE/);
    assert.equal(requests.length, 0);
  }
});

test('foreign or misnamed last service blocks all secret reads and withholds provider details', async () => {
  for (const key of ['projectId', 'name']) {
    const { run, replies, requests } = fixture();
    replies[3].body[key] = 'private-provider-data';
    await assert.rejects(run(), { message: 'STABLE markets proof failed: service identity' });
    assert.equal(requests.length, 4);
  }
});

test('rejects duplicate and blank credentials before OAuth', async () => {
  for (const duplicate of [true, false]) {
    const { run, replies, requests } = fixture();
    const { list } = replies[4].body;
    if (duplicate) list.push(list[1]);
    else list[1].content = ' ';
    replies.splice(5, 2);
    await assert.rejects(run(), /storefront credentials/);
    assert.equal(requests.length, 11);
    assert.equal(requests[5].url, replies[5].url);
    assert.equal(requests.at(-1).headers.authorization, 'Bearer token-three');
  }
});

test('rejects invalid token or status even with otherwise valid JSON', async () => {
  for (const patch of [{ status: 401 }, { body: { access_token: ' ' } }]) {
    const { run, replies, requests } = fixture();
    Object.assign(replies[5], patch);
    replies.splice(6, 1);
    await assert.rejects(run(), patch.status ? /storefront OAuth: HTTP 401/ : /storefront OAuth: malformed response/);
    assert.equal(requests.length, 12);
    assert.equal(requests[6].url, replies[6].url);
    assert.equal(requests.at(-1).headers.authorization, 'Bearer token-three');
  }
});

test('requires a priced AKROS market and validates status, channel and market rows on every service', async () => {
  for (const [index, patch] of [
    [6, { body: { channel: 'B2C', markets: [] } }], [6, { body: { channel: 'B2C', markets: [market] } }],
    [6, { body: { channel: 'B2C', markets: [{ ...priced, state: 'SUSPENDED' }] } }],
    [9, { status: 201 }], [12, { status: 503 }],
    [12, { body: { channel: 'B2B', markets: [] } }], [12, { body: { channel: 'B2C', markets: {} } }],
    [12, { body: { channel: 'B2C', markets: [{ ...market, currencyCode: 'bad' }] } }],
    [6, { body: { channel: 'B2C', markets: [{ currencyCode: 'CZK' }] } }],
  ]) {
    const { run, replies } = fixture();
    Object.assign(replies[index], patch);
    await assert.rejects(run(), /B2C markets/);
  }
});

test('reports independent failures without disclosing response or credential data', async () => {
  const { run, replies, requests } = fixture();
  Object.assign(replies[6], { status: 503, body: { code: 'AUTHORIZATION_UNAVAILABLE', detail: 'secret-one' } });
  replies[9].raw = 'not JSON: token-two';
  replies[12].body.markets = [{ ...priced, state: 'RETIRED', currencyCode: 'tenant-private' }];
  await assert.rejects(run(), (error) => {
    assert.match(error.message, /storefront B2C markets: HTTP 503 \(AUTHORIZATION_UNAVAILABLE\)/);
    for (const name of ['shop', 'n1']) assert.ok(error.message.includes(`${name} B2C markets: malformed response`));
    assert.doesNotMatch(error.message, /secret|token|tenant|Bearer|Basic|provider|not JSON/);
    return true;
  });
  assert.equal(requests.length, 13);
});

test('only allowlisted codes accompany HTTP failures; valid but unpriced AKROS is distinct', async () => {
  const { run, replies } = fixture();
  replies[6].body.markets = [market, { ...priced, state: 'SUSPENDED' }];
  Object.assign(replies[9], { status: 403, body: { code: 'TENANT_PRIVATE', message: 'secret-two' } });
  Object.assign(replies[11], { status: 401, body: { error: 'invalid_client', error_description: 'secret-three' } });
  await assert.rejects(run(), (error) => {
    assert.match(error.message, /storefront B2C markets: missing active priced market/);
    assert.match(error.message, /shop B2C markets: HTTP 403;/);
    assert.match(error.message, /n1 OAuth: HTTP 401 \(invalid_client\)/);
    assert.doesNotMatch(error.message, /TENANT_PRIVATE|secret|token|Bearer|Basic/);
    return true;
  });
});
