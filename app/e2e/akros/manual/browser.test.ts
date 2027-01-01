import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { BrowserContext } from 'playwright-core';
import type { Ask } from './browser-guard.ts';
import { BROWSER_ARGS, judge, kindOf, optionsOf, pageOf, SHOP } from './browser-guard.ts';
import { installFence, Tab } from './browser-page.ts';

const OWN = ['item-28', 'item-10912'];
const line = (change: object = {}) => ({ quantity: 10, sku: 'x', variantId: 'item-28', ...change });
const quote = (lines: unknown[], change: object = {}) => JSON.stringify({ cart: { lines, version: 3 }, ...change });
const ask = (change: Partial<Ask>) =>
  judge({ headers: {}, method: 'GET', type: 'Fetch', url: `${SHOP}/cs`, ...change }, OWN);
const post = (path: string, body?: string, change: Partial<Ask> = {}) =>
  ask({ body, method: 'POST', url: `${SHOP}${path}`, ...change });

test('the quote of own goods is the only write', () => {
  assert.equal(post('/api/ontos/cart', quote([line()])).allow, true);
  const pickup = { deliveryId: 'OSOBNI_ODBER', paymentMethodId: 'CASH_AT_STORE' };
  assert.equal(post('/api/ontos/cart', quote([line(), line({ variantId: 'item-10912' })], pickup)).allow, true);
  for (const path of [
    '/api/ontos/orders',
    '/api/ontos/orders/placement',
    '/api/ontos/carts',
    '/api/ontos/cart/import',
    '/api/ontos/cart?x=1',
    '/api/ontos/account',
    '/api/ontos/payments/mock/start',
    '/cs/kosik/shrnuti',
    '/cs/produkt/x',
  ])
    assert.deepEqual(post(path, quote([line()])), { allow: false, reason: 'write not listed', stop: true }, path);
  for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS'])
    assert.equal(post('/api/ontos/cart', quote([line()]), { method }).allow, false, method);
});

test('a quote of anything else is refused', () => {
  for (const body of [
    undefined,
    'no json',
    'null',
    quote([]),
    quote([line({ variantId: 'item-1' })]),
    quote([line(), line()]),
    quote([line({ quantity: 0 })]),
    quote([line({ quantity: 1e9 })]),
    quote([line({ cut: { pieceCount: 1 } })]),
    quote([line()], { order: true }),
    quote([line()], { deliveryId: 'PPL' }),
    JSON.stringify({ cart: { lines: [line()], version: 4 } }),
  ])
    assert.equal(post('/api/ontos/cart', body).allow, false, body);
  const headers = { 'X-Akros-Customer-Cart': '1' };
  assert.equal(post('/api/ontos/cart', quote([line()]), { headers }).allow, false);
});

test('only the pages and reads of a guest are open', () => {
  for (const path of [
    '/cs',
    '/cs/kategorie/srouby?page=2',
    '/cs/produkt/x-1?variantDetail=item-28',
    '/cs/kosik/shrnuti',
  ])
    assert.equal(ask({ type: 'Document', url: `${SHOP}${path}` }).allow, true, path);
  for (const path of ['/cs/prihlaseni', '/cs/muj-ucet', '/cs/kosik/potvrzeni', '/', '/api/ontos/checkout'])
    assert.equal(ask({ type: 'Document', url: `${SHOP}${path}` }).allow, false, path);
  for (const path of ['/api/ontos/checkout', '/api/ontos/product-variants/x-1', '/cs/kosik?_rsc=1'])
    assert.equal(ask({ url: `${SHOP}${path}` }).allow, true, path);
  for (const path of ['/api/ontos/orders', '/api/ontos/carts', '/api/ontos/order-status'])
    assert.equal(ask({ url: `${SHOP}${path}` }).allow, false, path);
  const look = SHOP.replace('https://', 'https://x.');
  assert.deepEqual(ask({ type: 'Document', url: `${look}/cs` }), { allow: false, reason: 'other origin', stop: true });
  assert.deepEqual(ask({ type: 'Ping', method: 'POST', url: 'https://example.com/' }), {
    allow: false,
    reason: 'other origin',
    stop: false,
  });
});

const FILE_TYPES = ['Image', 'Script', 'Stylesheet', 'Font', 'Media', 'Manifest'];
const TYPES = [...FILE_TYPES, 'Prefetch', 'Ping', 'EventSource', 'Other'];

test('no type of request reaches another origin or the API in disguise', () => {
  for (const type of TYPES) {
    assert.deepEqual(
      ask({ type, url: 'https://example.com/x.png' }),
      { allow: false, reason: 'other origin', stop: false },
      type,
    );
    const disguised = { allow: false, reason: 'disguised API request', stop: true };
    for (const path of ['/api/ontos/checkout', '/api/ontos/orders', '/api/x.png', '/cs/api/ontos/account', '/API/x.js'])
      assert.deepEqual(ask({ type, url: `${SHOP}${path}` }), disguised, `${type} ${path}`);
    assert.deepEqual(post('/api/ontos/cart', quote([line()]), { type }), disguised, type);
  }
  for (const path of ['/%61pi/x.png', '/akros/%2e%2e%2fapi/x.png', '//api/x.png', '/akros/%5capi', '/%25', '/%ff'])
    assert.deepEqual(
      ask({ type: 'Image', url: `${SHOP}${path}` }),
      { allow: false, reason: 'ambiguous address', stop: true },
      path,
    );
  assert.equal(ask({ url: SHOP.replace('https://', 'https://name:word@') }).allow, false);
});

test('the files of the shop are open, and only those', () => {
  const picture = (source: string) => `/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`;
  for (const [type, path] of [
    ['Script', '/_next/static/chunks/a.js'],
    ['Stylesheet', '/_next/static/css/a.css'],
    ['Font', '/_next/static/media/a.woff2'],
    ['Image', '/akros/logo-akros.svg'],
    ['Image', '/obrazky/item-28/asset?velikost=nahled'],
    ['Image', picture('/storefront/footer/phone.png')],
    ['Image', picture('https://www.akros.cz/data/a.jpg')],
    ['Script', '/cdn-cgi/scripts/a/email-decode.min.js'],
  ] as const)
    assert.equal(ask({ type, url: `${SHOP}${path}` }).allow, true, path);
  for (const path of [
    picture('/api/ontos/account'),
    picture('/akros/%2e%2e%2fapi'),
    picture('http://example.com/a.jpg'),
    picture('https://example.com/a.jpg'),
    picture('https://www.akros.cz/api/ontos/account'),
    picture('https://user@www.akros.cz/data/image.jpg'),
    '/_next/image',
    `${picture('/akros/a.png')}&url=%2Fapi%2Fontos%2Faccount`,
    '/cs/kosik',
    '/unknown/a.png',
    '/cdn-cgi/scripts/a.js',
  ])
    assert.deepEqual(
      ask({ type: 'Image', url: `${SHOP}${path}` }),
      { allow: false, reason: 'read not listed', stop: false },
      path,
    );
});

test('the browser itself finds no other host', () => {
  assert.deepEqual(BROWSER_ARGS, [`--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${new URL(SHOP).hostname}`]);
});

test('requests are described without their address', () => {
  const url = `${SHOP}/cs/produkt/secret-slug?variantDetail=item-28&_rsc=abc`;
  assert.deepEqual([kindOf(url, 'GET', 'Fetch', {}), pageOf(url)], ['rsc', 'product']);
  assert.equal(kindOf(url, 'GET', 'Fetch', { 'Next-Router-Prefetch': '1' }), 'rsc-prefetch');
  assert.equal(kindOf(`${SHOP}/cs/kosik`, 'GET', 'Fetch', { RSC: '1' }), 'rsc');
  assert.equal(kindOf(`${SHOP}/api/address-suggestions?q=street`, 'GET', 'Fetch', {}), 'address-suggestions');
  assert.equal(kindOf(`${SHOP}/api/unknown/secret`, 'GET', 'Fetch', {}), 'other-api');
});

test('a live run has to be asked for exactly', () => {
  const good = { layout: 'mobile', paths: 'CBA', region: 'prague-office', target: new URL(SHOP).host };
  assert.deepEqual(optionsOf(good, false), {
    layout: 'mobile',
    passes: 1,
    paths: ['C', 'B', 'A'],
    region: 'prague-office',
  });
  assert.throws(() => optionsOf(good, true), /CI/u);
  for (const change of [
    { target: undefined },
    { target: 'example.com' },
    { layout: undefined },
    { paths: 'AA' },
    { paths: '' },
    { passes: '3' },
    { region: undefined },
    { region: 'my office' },
  ])
    assert.throws(() => optionsOf({ ...good, ...change }, false));
});

interface Continued {
  requestId: string;
  headers?: { name: string; value: string }[];
}

/** The real guard and network log of a tab, on a browser that only takes notes. */
async function openTab() {
  const records: Record<string, unknown>[] = [];
  const calls: { method: string; params: unknown }[] = [];
  let isClosed = false;
  let refuse: (source: object, what: unknown) => void = () => assert.fail('no fence');
  const page = Object.assign(new EventEmitter(), {
    addInitScript: async () => undefined,
    exposeBinding: async (_name: string, call: (source: object, what: unknown) => void) => {
      refuse = call;
    },
    close: async () => {
      isClosed = true;
    },
    setDefaultTimeout: () => undefined,
  });
  const cdp = Object.assign(new EventEmitter(), {
    send: async (method: string, params: unknown) => {
      calls.push({ method, params });
    },
  });
  const context = { newCDPSession: async () => cdp, newPage: async () => page } as unknown as BrowserContext;
  const tab = await Tab.open(context, OWN, false, (record) => records.push(record));
  let pauses = 0;
  let clock = 0;
  const request = (path: string, change: object) => ({
    headers: {},
    method: 'GET',
    url: path.startsWith('https:') ? path : `${SHOP}${path}`,
    ...change,
  });
  return {
    calls,
    records,
    tab,
    isClosed: () => isClosed,
    refuse: (what: unknown) => refuse({}, what),
    /** The guard's answer to one paused request. */
    pause: (networkId: string, path: string, resourceType: string, change: object = {}) => {
      pauses += 1;
      cdp.emit('Fetch.requestPaused', {
        networkId,
        request: request(path, change),
        requestId: `pause-${pauses}`,
        resourceType,
      });
      const last = calls.at(-1);
      return { method: last?.method, params: last?.params as Continued };
    },
    log: (requestId: string, path: string, type: string, change: object = {}, redirectStatus?: number) => {
      clock += 1;
      cdp.emit('Network.requestWillBeSent', {
        request: request(path, change),
        requestId,
        timestamp: clock,
        type,
        wallTime: 1_800_000_000 + clock,
        ...(redirectStatus !== undefined && {
          redirectResponse: { encodedDataLength: 1, status: redirectStatus },
        }),
      });
    },
    finish: (requestId: string) => {
      clock += 1;
      cdp.emit('Network.loadingFinished', { encodedDataLength: 1, requestId, timestamp: clock });
    },
  };
}

const traceOf = ({ headers = [] }: Continued): string => {
  const sent = headers.filter(({ name }) => name.toLowerCase() === 'traceparent');
  assert.equal(sent.length, 1);
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/u.exec(sent[0]?.value ?? '');
  assert.ok(match?.[1] && match[2]);
  assert.ok(!/^0+$/u.test(match[1]) && !/^0+$/u.test(match[2]));
  return match[1];
};

test('a document, an RSC read and an API call each carry a fresh trace, and keep their other headers', async () => {
  const shop = await openTab();
  const kept = { Accept: '*/*', Cookie: 'guest=secret', tracestate: 'a=secret' };
  const headers = { ...kept, TraceParent: 'secret' };
  const asks = [
    ['/cs/produkt/secret', 'Document', { headers }],
    ['/cs/produkt/secret?_rsc=1', 'Fetch', { headers }],
    ['/api/ontos/checkout', 'Fetch', { headers }],
    ['/api/ontos/cart', 'Fetch', { headers, method: 'POST', postData: quote([line()]) }],
  ] as const;
  const traces = asks.map(([path, type, change], index) => {
    const id = `net-${index}`;
    shop.log(id, path, type, change);
    const { method, params } = shop.pause(id, path, type, change);
    assert.equal(method, 'Fetch.continueRequest');
    // Nothing else of the request is replaced.
    assert.deepEqual(Object.keys(params).toSorted(), ['headers', 'requestId']);
    const others = params.headers?.filter(({ name }) => name !== 'traceparent') ?? [];
    assert.deepEqual(Object.fromEntries(others.map(({ name, value }) => [name, value])), kept);
    shop.finish(id);
    return traceOf(params);
  });
  assert.equal(new Set(traces).size, asks.length);
  assert.deepEqual(
    shop.records.map(({ kind, traceId }) => [kind, traceId]),
    ['document', 'rsc', 'checkout-options', 'quote'].map((kind, index) => [kind, traces[index]]),
  );
  assert.doesNotMatch(JSON.stringify(shop.records), /secret|guest|traceparent|headers|https?:/iu);
});

for (const isPauseFirst of [false, true])
  test(`each hop of a redirect has its own trace, ${isPauseFirst ? 'pause' : 'log'} first`, async () => {
    const shop = await openTab();
    // The second hop repeats the address of the first, as a redirect that only sets a cookie does.
    const traces = ['/cs/kosik', '/cs/kosik', '/cs'].map((path, index) => {
      const log = () => shop.log('net', path, 'Document', {}, index === 0 ? undefined : 307);
      if (!isPauseFirst) log();
      const { params } = shop.pause('net', path, 'Document');
      if (isPauseFirst) log();
      return traceOf(params);
    });
    shop.finish('net');
    assert.equal(new Set(traces).size, 3);
    assert.deepEqual(
      shop.records.map(({ outcome, traceId }) => [outcome, traceId]),
      [
        ['redirected', traces[0]],
        ['redirected', traces[1]],
        ['done', traces[2]],
      ],
    );
  });

test('requests under way at once keep their own traces, also when unfinished', async () => {
  const shop = await openTab();
  const path = '/api/ontos/checkout';
  const first = traceOf(shop.pause('one', path, 'Fetch').params);
  const second = traceOf(shop.pause('two', path, 'Fetch').params);
  shop.log('two', path, 'Fetch');
  shop.log('one', path, 'Fetch');
  shop.finish('two');
  shop.tab.settle();
  assert.deepEqual(
    shop.records.map(({ outcome, traceId }) => [outcome, traceId]),
    [
      ['done', second],
      ['unfinished', first],
    ],
  );
});

test('a file is let through untouched and has no trace', async () => {
  const shop = await openTab();
  const { method, params } = shop.pause('net', '/favicon.ico', 'Other');
  assert.deepEqual([method, params], ['Fetch.continueRequest', { requestId: 'pause-1' }]);
});

test('a refused request gets no trace, also as the next hop of a redirect', async () => {
  for (const [path, type, change, isStop] of [
    ['https://example.com/cs', 'Document', {}, true],
    ['https://example.com/x', 'Fetch', {}, false],
    ['/cs/prihlaseni', 'Document', {}, true],
    ['/api/ontos/orders', 'Fetch', { method: 'POST', postData: quote([line()]) }, true],
    ['/api/ontos/cart', 'Fetch', { headers: { 'X-Akros-Customer-Cart': '1' }, method: 'POST' }, true],
  ] as const) {
    const shop = await openTab();
    shop.log('net', '/cs', 'Document');
    const trace = traceOf(shop.pause('net', '/cs', 'Document').params);
    shop.log('net', path, type, change, 307);
    const { method, params } = shop.pause('net', path, type, change);
    assert.deepEqual([method, params], ['Fetch.failRequest', { errorReason: 'BlockedByClient', requestId: 'pause-2' }]);
    assert.equal(shop.isClosed(), isStop, path);
    shop.tab.settle();
    assert.equal(shop.records[0]?.traceId, trace);
    assert.ok(
      shop.records.slice(1).every((record) => record.traceId === undefined),
      path,
    );
  }
});

test('every type of request is paused, and a file to another origin fails without ending the journey', async () => {
  const shop = await openTab();
  assert.deepEqual(shop.calls[0], { method: 'Fetch.enable', params: { patterns: [{ urlPattern: '*' }] } });
  for (const type of ['Image', 'Script', 'Stylesheet', 'Font', 'Media']) {
    assert.equal(shop.pause('net', 'https://example.com/x', type).method, 'Fetch.failRequest', type);
    assert.equal(shop.isClosed(), false, type);
  }
  assert.equal(shop.pause('net', '/api/ontos/checkout', 'Image').method, 'Fetch.failRequest');
  assert.equal(shop.isClosed(), true);
});

test('what the fence refuses ends the journey in a closed word', async () => {
  for (const [what, reason] of [
    ['a worker', 'a worker'],
    ['secret', 'an unknown call'],
  ]) {
    const shop = await openTab();
    shop.refuse(what);
    assert.equal(shop.isClosed(), true);
    assert.equal(shop.tab.failure(new Error('secret')).what, reason);
  }
});

test('a page cannot start a tab, a worker or a socket', () => {
  const told: string[] = [];
  const listeners = new Map<string, (event: object) => void>();
  class FakeElement {
    readonly nodeType = 1;
    readonly target: string | null;
    constructor(target: string | null) {
      this.target = target;
    }
    matches() {
      return true;
    }
    getAttribute() {
      return this.target;
    }
  }
  const window: Record<string, unknown> = {
    addEventListener: (name: string, listener: (event: object) => void) => listeners.set(name, listener),
    akrosRefuse: async (what: string) => {
      told.push(what);
    },
  };
  const names = ['open', 'Worker', 'SharedWorker', 'WebSocket', 'WebTransport', 'RTCPeerConnection'];
  for (const name of names) window[name] = () => assert.fail(name);
  runInNewContext(`(${installFence.toString()})()`, { DOMException, Node: { ELEMENT_NODE: 1 }, window });
  for (const name of names) {
    const Refused = window[name] as new (url: string) => unknown;
    assert.throws(() => new Refused('/x'), { name: 'SecurityError' }, name);
  }
  assert.deepEqual(told, ['another tab', 'a worker', 'a worker', 'a socket', 'a socket', 'a peer connection']);
  assert.equal('WebSocketStream' in window, false);

  for (const [target, isRefused] of [
    ['_blank', true],
    ['other', true],
    ['_self', false],
    [null, false],
  ] as const)
    for (const name of ['click', 'submit']) {
      told.length = 0;
      let isPrevented = false;
      const element = new FakeElement(target);
      listeners.get(name)?.({
        composedPath: () => [element],
        preventDefault: () => {
          isPrevented = true;
        },
        stopImmediatePropagation: () => undefined,
        submitter: null,
        target: element,
      });
      assert.equal(isPrevented, isRefused, `${name} ${target}`);
      assert.deepEqual(told, isRefused ? ['another tab'] : []);
    }
});
