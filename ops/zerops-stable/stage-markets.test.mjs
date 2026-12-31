import { operationalError } from '../rejection-test-helper.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyStageMarkets } from './stage-markets.mjs';

const env = {
  STAGE_N1_URL: 'https://ontos-stage-n1.web-revolution.cz',
  STAGE_SHELL_URL: 'https://ontos-stage.web-revolution.cz',
  STAGE_SHOP_URL: 'https://ontos-stage-shop.web-revolution.cz',
  STAGE_STOREFRONT_URL: 'https://ontos-stage-akros.web-revolution.cz',
  ZEROPS_N1_STOREFRONT_SERVICE_ID: 'three',
  ZEROPS_PROJECT_ID: 't1ljmn3DRDafgi8AuPvhdQ',
  ZEROPS_SHOP_STOREFRONT_SERVICE_ID: 'two',
  ZEROPS_STOREFRONT_SERVICE_ID: 'one',
  ZEROPS_TOKEN: 'provider',
};
const market = {
  locales: { primary: 'cs', supported: ['cs'] },
  marketCode: 'CZ',
  marketId: 'cz',
  sellingLegalEntityId: '65abc445-cd25-4320-9e83-a3b6aaa94902',
  state: 'ACTIVE',
  validity: { from: '2026-01-01T00:00:00Z' },
};
const priced = { ...market, currencyCode: 'CZK' };

// Exercise the real read-only Zerops clients as well as both Shell requests with one offline transport.
const fixture = (issued = [priced], configured = [priced]) => {
  const reads = [];
  const effectivePeriod = { startsAt: market.validity.from };
  const directory = { associations: [], markets: [] };
  const offers = new Map();
  for (const { currencyCode, marketCode, marketId, sellingLegalEntityId } of configured) {
    const refs = {
      effectivePeriod,
      marketRef: { resourceId: marketId },
      sellingLegalEntityRef: { resourceId: sellingLegalEntityId },
    };
    directory.markets.push({
      ...refs,
      jurisdictions: [],
      lifecycle: 'ACTIVE',
      marketCode,
      supportedLocales: [...market.locales.supported],
    });
    directory.associations.push({
      ...refs,
      channel: 'B2C',
      storefrontRef: { appId: 'akros-storefront', tenantId: '5bcf0ddf-75d8-435d-b0ef-07a1e943feda' },
    });
    offers.set(marketId, { configured: true, currency: currencyCode, marketCode, marketId });
  }
  const requests = [];
  const replies = [];
  const api = 'https://api.app-prg1.zerops.io/api/rest/public';
  const add = (url, body) => replies.push({ body, status: 200, url });
  const services = [
    ['one', 'storefront', issued],
    ['two', 'shop', []],
    ['three', 'n1', [market]],
  ];
  add(`${api}/project/${env.ZEROPS_PROJECT_ID}`, { id: env.ZEROPS_PROJECT_ID });
  for (const [id, name] of services) {
    add(`${api}/service-stack/${id}`, {
      id,
      name,
      projectId: env.ZEROPS_PROJECT_ID,
      status: 'ACTIVE',
      subdomainAccess: false,
    });
  }
  for (const [id, , markets] of services) {
    add(`${api}/service-stack/${id}/user-data?limit=100&offset=0`, {
      list: [
        { id: 'a', key: 'ONTOS_STOREFRONT_CLIENT_ID', content: id },
        { id: 'b', key: 'ONTOS_STOREFRONT_CLIENT_SECRET', content: `secret-${id}` },
        ...(id === 'one'
          ? [
              { id: 'c', key: 'ONTOS_STOREFRONT_APP_ID', content: 'akros-storefront' },
              { id: 'd', key: 'ONTOS_STOREFRONT_LEGAL_ENTITY_ID', content: market.sellingLegalEntityId },
            ]
          : []),
      ],
      total: id === 'one' ? 4 : 2,
    });
    add(`${env.STAGE_SHELL_URL}/shell-super-app-api/auth/oauth2/token`, { access_token: `token-${id}` });
    add(`${env.STAGE_SHELL_URL}/commerce-storefront-api-api/storefront/v1/markets`, { channel: 'B2C', markets });
  }
  const fetchImpl = async (url, options) => {
    const base = `${env.STAGE_SHELL_URL}/commerce-storefront-api-api/storefront/v1`;
    if (url === `${base}/catalog-reads/market-catalog` || url === `${base}/merchandise/records`) {
      const body = JSON.parse(options.body);
      reads.push({ url, ...options, body });
      return Response.json(
        url.endsWith('/market-catalog') ? directory : { market: offers.get(body.view.storefrontCatalog.marketId) },
      );
    }
    const reply = replies[requests.length];
    requests.push({ url, ...options });
    assert.equal(url, reply.url);
    if (reply.raw) {
      return new Response(reply.raw, { status: reply.status });
    }
    return Response.json(reply.body, { status: reply.status });
  };
  return {
    directory,
    fetchImpl,
    offers,
    reads,
    replies,
    requests,
    run: async (override) => verifyStageMarkets({ env: { ...env, ...override }, fetchImpl }),
  };
};

test('all identities precede secret reads; each pair and bearer goes only to its pinned Shell endpoint', async () => {
  const { reads, requests, run } = fixture();
  await run();
  assert.equal(requests.length, 13);
  assert.equal(reads.length, 2);
  assert.ok(Number.isFinite(Date.parse(reads[0].body.at)));
  assert.deepEqual(reads[1].body, {
    view: {
      storefront: true,
      storefrontCatalog: { includeCategories: false, marketId: priced.marketId, mode: 'categories' },
    },
  });
  for (const read of reads) {
    assert.equal(read.method, 'POST');
    assert.deepEqual(read.headers, {
      authorization: 'Bearer token-one',
      'content-type': 'application/json',
      'ontos-channel': 'B2C',
    });
  }
  for (const request of [...requests, ...reads]) {
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
    if (request.url.startsWith('https://api.app-prg1.zerops.io/')) {
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.authorization, 'Bearer provider');
    }
  }
  for (const [index, id] of [
    [5, 'one'],
    [8, 'two'],
    [11, 'three'],
  ]) {
    const auth = requests[index];
    assert.equal(auth.method, 'POST');
    assert.equal(auth.body, 'grant_type=client_credentials');
    assert.equal(auth.headers.authorization, `Basic ${Buffer.from(`${id}:secret-${id}`).toString('base64')}`);
    assert.equal(requests[index + 1].method, 'GET');
    assert.deepEqual(requests[index + 1].headers, { authorization: `Bearer token-${id}`, 'ontos-channel': 'B2C' });
  }
});

test('refuses other targets before any access', async () => {
  for (const key of [
    'ZEROPS_PROJECT_ID',
    'STAGE_SHELL_URL',
    'STAGE_STOREFRONT_URL',
    'STAGE_SHOP_URL',
    'STAGE_N1_URL',
  ]) {
    const { requests, run } = fixture();
    await assert.rejects(run({ [key]: `${env[key]}.invalid` }), operationalError);
    assert.equal(requests.length, 0);
  }
});

test('foreign or misnamed last service blocks all secret reads and withholds provider details', async () => {
  for (const key of ['projectId', 'name']) {
    const { replies, requests, run } = fixture();
    replies[3].body[key] = 'private-provider-data';
    await assert.rejects(run(), operationalError);
    assert.equal(requests.length, 4);
  }
});

test('rejects duplicate and blank credentials before OAuth', async () => {
  for (const duplicate of [true, false]) {
    const { replies, requests, run } = fixture();
    const { list } = replies[4].body;
    if (duplicate) {
      list.push(list[1]);
    } else {
      list[1].content = ' ';
    }
    replies.splice(5, 2);
    await assert.rejects(run(), operationalError);
    assert.equal(requests.length, 11);
    assert.equal(requests[5].url, replies[5].url);
    assert.equal(requests.at(-1).headers.authorization, 'Bearer token-three');
  }
});

test('rejects invalid token or status even with otherwise valid JSON', async () => {
  for (const patch of [{ status: 401 }, { body: { access_token: ' ' } }]) {
    const { replies, requests, run } = fixture();
    Object.assign(replies[5], patch);
    replies.splice(6, 1);
    await assert.rejects(run(), operationalError);
    assert.equal(requests.length, 12);
    assert.equal(requests[6].url, replies[6].url);
    assert.equal(requests.at(-1).headers.authorization, 'Bearer token-three');
  }
});

test('requires a priced AKROS market and validates status, channel and market rows on every service', async () => {
  for (const [index, patch] of [
    [6, { body: { channel: 'B2C', markets: [] } }],
    [6, { body: { channel: 'B2C', markets: [market] } }],
    [6, { body: { channel: 'B2C', markets: [{ ...priced, state: 'SUSPENDED' }] } }],
    [9, { status: 201 }],
    [12, { status: 404 }],
    [12, { body: { channel: 'B2B', markets: [] } }],
    [12, { body: { channel: 'B2C', markets: {} } }],
    [12, { body: { channel: 'B2C', markets: [{ ...market, currencyCode: 'bad' }] } }],
    [6, { body: { channel: 'B2C', markets: [{ currencyCode: 'CZK' }] } }],
  ]) {
    const { replies, run } = fixture();
    Object.assign(replies[index], patch);
    await assert.rejects(run(), operationalError);
  }
});

test('continues checking independent storefronts after a failure', async () => {
  const { replies, requests, run } = fixture();
  Object.assign(replies[6], { body: { code: 'AUTHORIZATION_UNAVAILABLE', detail: 'secret-one' }, status: 403 });
  replies[9].raw = 'not JSON: token-two';
  replies[12].body.markets = [{ ...priced, currencyCode: 'tenant-private', state: 'RETIRED' }];
  await assert.rejects(run(), operationalError);
  assert.equal(requests.length, 13);
});

const changed = { ...priced, currencyCode: 'JPY' };
const extra = { ...priced, currencyCode: 'CAD', marketCode: 'NEXT', marketId: 'next' };

test('follows independent offer changes and market additions regardless of response order', async () => {
  await fixture([changed], [changed]).run();
  await fixture([extra, changed], [changed, extra]).run();
  for (const [issued, configured] of [
    [[priced], [changed]],
    [[changed], [priced]],
    [[priced], [priced, extra]],
    [[extra, priced], [priced]],
    [
      [priced, priced],
      [priced, extra],
    ],
    [
      [priced, extra],
      [priced, priced],
    ],
    [[priced], []],
    [
      [priced, { ...extra, currencyCode: undefined }],
      [priced, extra],
    ],
    [[{ ...priced, sellingLegalEntityId: 'foreign' }], [priced]],
  ]) {
    await assert.rejects(fixture(issued, configured).run(), operationalError);
  }
});

test('ignores unrelated or ineffective associations, not missing active offers', async () => {
  for (const patch of [
    { channel: 'B2B' },
    { storefrontRef: { appId: 'other' } },
    { effectivePeriod: { endsAt: '2021-01-01T00:00:00Z', startsAt: '2020-01-01T00:00:00Z' } },
  ]) {
    const { directory, run } = fixture([priced], [priced, extra]);
    Object.assign(directory.associations[1], patch);
    await run();
  }
  for (const mutate of [
    ({ offers }) => offers.clear(),
    ({ offers }) => {
      offers.get(priced.marketId).configured = false;
    },
    ({ offers }) => {
      offers.get(priced.marketId).marketId = 'private';
    },
    ({ offers }) => {
      delete offers.get(priced.marketId).currency;
    },
    ({ directory }) => directory.associations.push(directory.associations[0]),
    ({ directory }) => {
      directory.markets[0].lifecycle = 'SUSPENDED';
    },
    ({ directory }) => {
      directory.markets[0].effectivePeriod = { startsAt: 'invalid' };
    },
    ({ directory }) => {
      directory.associations[0].sellingLegalEntityRef = { resourceId: 'private' };
    },
  ]) {
    const proof = fixture();
    mutate(proof);
    await assert.rejects(proof.run(), operationalError);
    assert.equal(proof.requests.length, 13);
  }
});

test('pins the service identity even when both answers agree on another seller', async () => {
  const foreign = { ...priced, sellingLegalEntityId: 'a04552cf-86bb-46ad-b28d-4800e499b2ef' };
  await assert.rejects(fixture([foreign], [foreign]).run(), operationalError);
  const other = fixture([priced], [priced, { ...extra, sellingLegalEntityId: foreign.sellingLegalEntityId }]);
  await other.run();
  const mixed = fixture([priced, extra], [priced, extra]);
  mixed.directory.associations[1].storefrontRef.tenantId = 'c91ab628-68c2-41a1-9e6d-2f0db787a75a';
  await assert.rejects(mixed.run(), operationalError);
  for (const [index, value] of [
    [2, 'sroubshop-storefront'],
    [3, ' '],
  ]) {
    const proof = fixture();
    proof.replies[4].body.list[index].content = value;
    proof.replies.splice(5, 2);
    await assert.rejects(proof.run(), operationalError);
    assert.equal(proof.requests.length, 11);
  }
});

test('requires primary first and the same supported locales regardless of secondary order', async () => {
  for (const [primary, supported, ok] of [
    ['cs', ['cs', 'de', 'en'], true],
    ['en', ['en', 'de', 'cs'], false],
    ['cs', ['cs', 'de'], false],
    ['cs', ['cs', 'en', 'en'], false],
    ['cs', ['de', 'cs', 'en'], false],
  ]) {
    const proof = fixture([{ ...priced, locales: { primary, supported } }]);
    proof.directory.markets[0].supportedLocales = ['cs', 'en', 'de'];
    if (ok) {
      await proof.run();
    } else {
      await assert.rejects(proof.run(), operationalError);
    }
  }
});

test('issued validity is current and contained in both visible periods, allowing tighter lifecycle bounds', async () => {
  const from = '2026-02-01T00:00:00Z';
  const until = '2099-01-01T00:00:00Z';
  for (const [validity, ok] of [
    [{ from: '2026-02-01T01:00:00+01:00', until }, true],
    [{ from: '2026-03-01T00:00:00Z', until: '2098-01-01T00:00:00Z' }, true],
    [{ from }, false],
    [{ from: market.validity.from, until }, false],
    [{ from, until: '2026-02-02T00:00:00Z' }, false],
    [{ from: until }, false],
    [{ from, until: 'invalid' }, false],
  ]) {
    const proof = fixture([{ ...priced, validity }]);
    proof.directory.associations[0].effectivePeriod = { startsAt: from };
    proof.directory.markets[0].effectivePeriod = { endsAt: until, startsAt: market.validity.from };
    if (ok) {
      await proof.run();
    } else {
      await assert.rejects(proof.run(), operationalError);
    }
  }
});

test('app-akros reads only AKROS identity, credentials, token, markets and governed offers', async () => {
  const { fetchImpl, reads, replies, requests } = fixture();
  replies.splice(2, 2);
  replies.length = 5;
  const accessed = [];
  const scoped = new Proxy({ ...env, STAGE_DELIVERY_SCOPE: 'app-akros' }, {
    get(target, key) {
      accessed.push(key);
      return target[key];
    },
  });
  await verifyStageMarkets({ env: scoped, fetchImpl });
  assert.deepEqual(accessed.filter((key) => /SHOP|N1/u.test(key)), []);
  assert.deepEqual(requests.map(({ url }) => url), replies.map(({ url }) => url));
  assert.equal(requests[3].headers.authorization, `Basic ${Buffer.from('one:secret-one').toString('base64')}`);
  assert.equal(reads.length, 2);
  for (const request of [requests[4], ...reads]) {
    assert.equal(request.headers.authorization, 'Bearer token-one');
  }
});

test('invalid scopes fail before any provider or Shell request', async () => {
  for (const scope of ['', 'akros', 'ALL']) {
    const { requests, reads, run } = fixture();
    await assert.rejects(run({ STAGE_DELIVERY_SCOPE: scope }), operationalError);
    assert.deepEqual([...requests, ...reads], []);
  }
});

test('explicit all still verifies all three storefronts', async () => {
  const { requests, run } = fixture();
  await run({ STAGE_DELIVERY_SCOPE: 'all' });
  assert.equal(requests.length, 13);
});

/** @param {(attempt: number) => Response | null | false} answer */
const ownerProof = (answer, issued = [priced]) => {
  const proof = fixture(issued);
  /** @type {string[]} */
  const logs = [];
  let elapsed = 0;
  let attempts = 0;
  const run = () => verifyStageMarkets({
    env,
    fetchImpl: async (url, options) => {
      if (String(url).endsWith('/market-catalog')) {
        const response = answer(++attempts);
        if (response) return response;
      }
      return proof.fetchImpl(url, options);
    },
    now: () => elapsed,
    pause: async (ms) => { elapsed += ms; },
    log: (message) => logs.push(message),
  });
  return { run, logs, attempts: () => attempts, elapsed: () => elapsed };
};

const gatewayTimeout = () => Response.json({ code: 'OWNER_SERVICE_TIMEOUT' }, { status: 504 });

test('cold owner read recovers after a 504 without replaying successful reads', async () => {
  const proof = ownerProof((attempt) => attempt === 1 && gatewayTimeout());
  await proof.run();
  assert.equal(proof.attempts(), 2);
  assert.equal(proof.logs.length, 1);
  assert.match(proof.logs[0] ?? '', /HTTP 504 \(OWNER_SERVICE_TIMEOUT\)/u);
});

test('persistent owner timeout reports the last answer at the shared deadline', async () => {
  const proof = ownerProof(gatewayTimeout);
  await assert.rejects(proof.run(), /HTTP 504 \(OWNER_SERVICE_TIMEOUT\)/u);
  assert.equal(proof.elapsed(), 180_000);
  assert.ok(proof.attempts() > 1);
});

test('wrong currency and forbidden reads never retry', async () => {
  for (const proof of [ownerProof(() => null, [changed]), ownerProof(() => new Response(null, { status: 403 }))]) {
    await assert.rejects(proof.run(), operationalError);
    assert.equal(proof.attempts(), 1);
    assert.deepEqual(proof.logs, []);
  }
});

test('markets GET retries gateway failures and network timeouts within the same budget', async () => {
  const proof = fixture();
  let attempts = 0;
  /** @type {string[]} */
  const logs = [];
  await verifyStageMarkets({
    env,
    fetchImpl: async (url, options) => {
      if (String(url).endsWith('/markets')) {
        attempts++;
        if (attempts === 1) throw new DOMException('private', 'TimeoutError');
        if (attempts <= 3) return new Response('private', { status: 500 + attempts });
      }
      return proof.fetchImpl(url, options);
    },
    pause: async () => {},
    log: (message) => logs.push(message),
  });
  assert.equal(logs.length, 3);
  assert.doesNotMatch(logs.join(''), /private|\n/u);
});
