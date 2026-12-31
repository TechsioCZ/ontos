#!/usr/bin/env node
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { assertProjectServices, createZeropsClient } from './maintenance.mjs';
import { createSecretStore } from './secret-store.mjs';

const projectId = 't1ljmn3DRDafgi8AuPvhdQ';
const shell = 'https://ontos-stage.web-revolution.cz';
const allStorefronts = [
  ['storefront', 'STOREFRONT', 'https://ontos-stage-akros.web-revolution.cz'],
  ['shop', 'SHOP', 'https://ontos-stage-shop.web-revolution.cz'],
  ['n1', 'N1', 'https://ontos-stage-n1.web-revolution.cz'],
];

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const credential = (entries, key) => {
  const matches = entries.filter((entry) => entry.key === key);
  if (matches.length !== 1 || !nonempty(matches[0].content)) {
    throw new Error('Missing or ambiguous credential');
  }
  return matches[0].content;
};

const market = (item) =>
  nonempty(item?.marketId) &&
  nonempty(item.marketCode) &&
  nonempty(item.sellingLegalEntityId) &&
  nonempty(item.locales?.primary) &&
  Array.isArray(item.locales.supported) &&
  item.locales.supported.every(nonempty) &&
  ['ACTIVE', 'SUSPENDED', 'RETIRED'].includes(item.state) &&
  nonempty(item.validity?.from) &&
  (item.currencyCode === undefined || (typeof item.currencyCode === 'string' && /^[A-Z]{3}$/u.test(item.currencyCode)));

const bounds = (period) => {
  const start = Date.parse(period.startsAt);
  const end = period.endsAt === undefined ? Infinity : Date.parse(period.endsAt);
  if (!nonempty(period.startsAt) || (period.endsAt !== undefined && !nonempty(period.endsAt)) || !(start < end)) {
    throw new Error();
  }
  return { end, start };
};

// Read the same governed directory and effective offers as AKROS, independently of /markets.
/**
 * @param {{currencyCode: string, locales: {primary: string, supported: string[]}, marketCode: string, marketId: string, sellingLegalEntityId: string, validity: {from: string, until?: string}}[]} active
 * @param {ReturnType<typeof ownerRead>} read
 * @param {{appId: string, seller: string}} identity
 */
const verifyAkros = async (active, read, identity) => {
  const now = Date.now();
  const { associations, markets } = await read('catalog-reads/market-catalog', { at: new Date(now).toISOString() });
  if (!Array.isArray(markets) || !Array.isArray(associations)) {
    throw new Error();
  }
  const directory = new Map();
  for (const entry of markets) {
    const id = entry.marketRef.resourceId;
    if (!nonempty(id) || directory.has(id)) {
      throw new Error();
    }
    directory.set(id, entry);
  }
  const expected = new Map();
  const codes = new Set();
  let tenantId;
  for (const association of associations) {
    if (!nonempty(association.storefrontRef.appId) || !['B2C', 'B2B'].includes(association.channel)) {
      throw new Error();
    }
    if (
      association.storefrontRef.appId !== identity.appId ||
      association.channel !== 'B2C' ||
      association.sellingLegalEntityRef.resourceId !== identity.seller
    ) {
      continue;
    }
    const link = bounds(association.effectivePeriod);
    if (now < link.start || now >= link.end) {
      continue;
    }
    // Only the association exposes tenantId; AKROS has no tenant variable in STABLE.
    tenantId ??= association.storefrontRef.tenantId;
    if (!nonempty(tenantId) || association.storefrontRef.tenantId !== tenantId) {
      throw new Error();
    }
    const id = association.marketRef.resourceId;
    const entry = directory.get(id);
    if (
      entry.sellingLegalEntityRef.resourceId !== identity.seller ||
      !['ACTIVE', 'SUSPENDED', 'RETIRED'].includes(entry.lifecycle)
    ) {
      throw new Error();
    }
    const definition = bounds(entry.effectivePeriod);
    const start = Math.max(link.start, definition.start);
    const end = Math.min(link.end, definition.end);
    if (entry.lifecycle !== 'ACTIVE' || now < start || now >= end) {
      continue;
    }
    if (expected.has(id) || !nonempty(entry.marketCode) || codes.has(entry.marketCode)) {
      throw new Error();
    }
    codes.add(entry.marketCode);
    expected.set(id, { end, entry, start });
  }
  if (!expected.size || expected.size !== active.length) {
    throw new Error();
  }
  for (const { currencyCode, locales, marketCode, marketId, sellingLegalEntityId, validity } of active) {
    const { end, entry, start } = expected.get(marketId);
    const supported = entry.supportedLocales;
    if (
      entry.marketCode !== marketCode ||
      sellingLegalEntityId !== identity.seller ||
      !Array.isArray(supported) ||
      locales.primary !== supported[0] ||
      locales.supported[0] !== locales.primary ||
      new Set(supported).size !== supported.length ||
      new Set(locales.supported).size !== supported.length ||
      locales.supported.length !== supported.length ||
      !supported.every((locale) => locales.supported.includes(locale))
    ) {
      throw new Error();
    }
    // Lifecycle and superseding revisions can narrow the visible intersection, never widen it.
    const issued = bounds({ endsAt: validity.until, startsAt: validity.from });
    if (issued.start < start || issued.end > end || issued.start > now || now >= issued.end) {
      throw new Error();
    }
    expected.delete(marketId);
    const { market: offer } = await read('merchandise/records', {
      view: { storefront: true, storefrontCatalog: { includeCategories: false, marketId, mode: 'categories' } },
    });
    if (
      offer.configured !== true ||
      offer.marketId !== marketId ||
      offer.marketCode !== marketCode ||
      offer.currency !== currencyCode
    ) {
      throw new Error();
    }
  }
};

const marketCodes = new Set([
  'AUTHORIZATION_UNAVAILABLE',
  'INTERNAL_ERROR',
  'ORIGIN_NOT_ALLOWED',
  'OWNER_SERVICE_TIMEOUT',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
]);
const oauthCodes = new Set([
  'invalid_client',
  'invalid_request',
  'invalid_scope',
  'unauthorized_client',
  'unsupported_grant_type',
]);

const httpFailure = async (response, oauth = false) => {
  const { status } = response;
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    return 'invalid HTTP status';
  }
  const body = await response.json().catch(() => null);
  const code = oauth ? body?.error : body?.code;
  return (oauth ? oauthCodes : marketCodes).has(code) ? `HTTP ${status} (${code})` : `HTTP ${status}`;
};

class ReadFailure extends Error {}

const timeoutCodes = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

/**
 * @param {string} token
 * @param {{fetchImpl: typeof fetch, remaining: () => number, pause: (ms: number) => Promise<void>, log: (message: string) => void, budget: AbortSignal}} dependencies
 * @returns {(path: string, body?: object) => ReturnType<Response['json']>}
 */
const ownerRead = (token, { fetchImpl, remaining, pause, log, budget }) => async (path, body) => {
  /** @type {RequestInit} */
  const options = {
    body: JSON.stringify(body),
    cache: 'no-store',
    headers: {
      authorization: `Bearer ${token}`,
      'ontos-channel': 'B2C',
      ...(body && { 'content-type': 'application/json' }),
    },
    method: body ? 'POST' : 'GET',
    redirect: 'error',
  };
  let last = 'deadline exceeded';
  while (!budget.aborted && remaining() > 0) {
    const signal = AbortSignal.any([budget, AbortSignal.timeout(20_000)]);
    try {
      const response = await fetchImpl(`${shell}/commerce-storefront-api-api/storefront/v1/${path}`, { ...options, signal });
      if (response.status === 200) return await response.json();
      last = await httpFailure(response);
      if (![502, 503, 504].includes(response.status)) throw new ReadFailure(last);
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code :
        error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (!(error instanceof Error && error.name === 'TimeoutError') && !(typeof code === 'string' && timeoutCodes.has(code))) throw error;
      last = 'network timeout';
    }
    const delay = Math.min(3000, remaining());
    if (delay > 0) await pause(delay);
    if (remaining() > 0) log(`STABLE ${path}: ${last}; retrying`);
  }
  throw new ReadFailure(`deadline exceeded: ${last}`);
};

export const verifyStageMarkets = async ({
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
  pause = /** @type {(ms: number) => Promise<void>} */ (sleep),
  log = console.warn,
} = {}) => {
  const deadline = now() + 180_000;
  const remaining = () => Math.max(0, deadline - now());
  const budget = AbortSignal.timeout(180_000);
  const { STAGE_DELIVERY_SCOPE: scope = 'all' } = env;
  if (scope !== 'all' && scope !== 'app-akros') {
    throw new Error('Invalid STABLE delivery scope');
  }
  const storefronts = scope === 'all' ? allStorefronts : allStorefronts.filter(([name]) => name === 'storefront');
  const services = { storefront: env.ZEROPS_STOREFRONT_SERVICE_ID };
  if (scope === 'all') {
    services.shop = env.ZEROPS_SHOP_STOREFRONT_SERVICE_ID;
    services.n1 = env.ZEROPS_N1_STOREFRONT_SERVICE_ID;
  }
  if (
    env.ZEROPS_PROJECT_ID !== projectId ||
    env.STAGE_SHELL_URL !== shell ||
    !Object.values(services).every(nonempty) ||
    storefronts.some(([, key, origin]) => env[`STAGE_${key}_URL`] !== origin)
  ) {
    throw new Error('Expected the preserved STABLE project, services and origins');
  }
  const provider = {
    /** @type {typeof fetch} */
    fetchImpl: (url, options) =>
      fetchImpl(url, {
        ...options,
        redirect: 'error',
        signal: options?.signal ? AbortSignal.any([budget, options.signal]) : budget,
      }),
    token: env.ZEROPS_TOKEN,
  };
  try {
    await assertProjectServices({ projectId, services }, { client: createZeropsClient(provider) });
  } catch {
    throw new Error('STABLE markets proof failed: service identity');
  }
  const store = createSecretStore(provider);
  const failures = [];
  for (const [name] of storefronts) {
    let phase = `${name} credentials`;
    try {
      const entries = await store.list(services[name]);
      const id = credential(entries, 'ONTOS_STOREFRONT_CLIENT_ID');
      const secret = credential(entries, 'ONTOS_STOREFRONT_CLIENT_SECRET');
      let identity;
      if (name === 'storefront') {
        const appId = credential(entries, 'ONTOS_STOREFRONT_APP_ID');
        const seller = credential(entries, 'ONTOS_STOREFRONT_LEGAL_ENTITY_ID');
        if (appId !== 'akros-storefront' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(seller)) {
          throw new Error();
        }
        identity = { appId, seller };
      }
      phase = `${name} OAuth`;
      const auth = await fetchImpl(`${shell}/shell-super-app-api/auth/oauth2/token`, {
        body: 'grant_type=client_credentials',
        headers: {
          authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([budget, AbortSignal.timeout(20_000)]),
      });
      if (auth.status !== 200) {
        failures.push(`${phase}: ${await httpFailure(auth, true)}`);
        continue;
      }
      phase += ': malformed response';
      const token = (await auth.json()).access_token;
      if (!nonempty(token)) {
        throw new Error();
      }
      phase = `${name} B2C markets`;
      // This is a server-to-server request with a workload token, not a browser registration check.
      const read = ownerRead(token, { fetchImpl, remaining, pause, log, budget });
      const { channel, markets } = await read('markets');
      phase += ': malformed response';
      if (channel !== 'B2C' || !Array.isArray(markets) || !markets.every(market)) {
        throw new Error();
      }
      if (name === 'storefront') {
        const active = markets.filter((item) => item.state === 'ACTIVE');
        phase = `${name} B2C markets: missing active priced market`;
        if (!identity || !active.length || active.some((item) => item.currencyCode === undefined)) {
          throw new Error();
        }
        phase = `${name} B2C markets: active directory or configured offer mismatch`;
        await verifyAkros(active, read, identity);
      }
    } catch (error) {
      // Only local labels may cross the boundary, never provider or parser errors.
      failures.push(error instanceof ReadFailure ? `${phase}: ${error.message}` : phase);
      if (!remaining()) break;
    }
  }
  if (failures.length) {
    throw new Error(`STABLE markets proof failed: ${failures.join('; ')}`);
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyStageMarkets()
    .then(() => {
      process.stdout.write('STABLE selected storefronts: OAuth, B2C markets verified\n');
    })
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
}
