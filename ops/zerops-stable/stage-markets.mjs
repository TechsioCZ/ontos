#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

import { assertProjectServices, createZeropsClient } from './maintenance.mjs';
import { createSecretStore } from './secret-store.mjs';

const projectId = 't1ljmn3DRDafgi8AuPvhdQ';
const shell = 'https://ontos-stage.web-revolution.cz';
const storefronts = [
  ['storefront', 'STOREFRONT', 'https://ontos-stage-akros.web-revolution.cz'],
  ['shop', 'SHOP', 'https://ontos-stage-shop.web-revolution.cz'],
  ['n1', 'N1', 'https://ontos-stage-n1.web-revolution.cz'],
];

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const credential = (entries, key) => {
  const matches = entries.filter((entry) => entry.key === key);
  if (matches.length !== 1 || !nonempty(matches[0].content)) throw new Error('Missing or ambiguous credential');
  return matches[0].content;
};

const market = (item) =>
  nonempty(item?.marketId) && nonempty(item.marketCode) && nonempty(item.sellingLegalEntityId) &&
  nonempty(item.locales?.primary) && Array.isArray(item.locales.supported) && item.locales.supported.every(nonempty) &&
  ['ACTIVE', 'SUSPENDED', 'RETIRED'].includes(item.state) && nonempty(item.validity?.from) &&
  (item.currencyCode === undefined || (typeof item.currencyCode === 'string' && /^[A-Z]{3}$/u.test(item.currencyCode)));

const marketCodes = new Set([
  'AUTHORIZATION_UNAVAILABLE', 'INTERNAL_ERROR', 'ORIGIN_NOT_ALLOWED', 'OWNER_SERVICE_TIMEOUT',
  'REQUEST_INVALID', 'REQUEST_LIMIT_EXCEEDED', 'REQUEST_TOO_LARGE', 'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN', 'STOREFRONT_CONFIGURATION_UNAVAILABLE', 'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
]);
const oauthCodes = new Set(['invalid_client', 'invalid_request', 'invalid_scope', 'unauthorized_client', 'unsupported_grant_type']);

const httpFailure = async (response, oauth = false) => {
  const { status } = response;
  if (!Number.isInteger(status) || status < 100 || status > 599) return 'invalid HTTP status';
  const body = await response.json().catch(() => null);
  const code = oauth ? body?.error : body?.code;
  return (oauth ? oauthCodes : marketCodes).has(code) ? `HTTP ${status} (${code})` : `HTTP ${status}`;
};

export const verifyStageMarkets = async ({ env = process.env, fetchImpl = fetch } = {}) => {
  const services = {
    storefront: env.ZEROPS_STOREFRONT_SERVICE_ID,
    shop: env.ZEROPS_SHOP_STOREFRONT_SERVICE_ID,
    n1: env.ZEROPS_N1_STOREFRONT_SERVICE_ID,
  };
  if (env.ZEROPS_PROJECT_ID !== projectId || env.STAGE_SHELL_URL !== shell || !Object.values(services).every(nonempty) ||
      storefronts.some(([, key, origin]) => env[`STAGE_${key}_URL`] !== origin)) {
    throw new Error('Expected the preserved STABLE project, services and origins');
  }
  const provider = {
    token: env.ZEROPS_TOKEN,
    fetchImpl: (url, options) => fetchImpl(url, { ...options, redirect: 'error' }),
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
      phase = `${name} OAuth`;
      const auth = await fetchImpl(`${shell}/shell-super-app-api/auth/oauth2/token`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: {
          authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      });
      if (auth.status !== 200) {
        failures.push(`${phase}: ${await httpFailure(auth, true)}`);
        continue;
      }
      phase += ': malformed response';
      const token = (await auth.json()).access_token;
      if (!nonempty(token)) throw new Error();
      phase = `${name} B2C markets`;
      // This is a server-to-server request with a workload token, not a browser registration check.
      const response = await fetchImpl(`${shell}/commerce-storefront-api-api/storefront/v1/markets`, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { authorization: `Bearer ${token}`, 'ontos-channel': 'B2C' },
      });
      if (response.status !== 200) {
        failures.push(`${phase}: ${await httpFailure(response)}`);
        continue;
      }
      phase += ': malformed response';
      const { channel, markets } = await response.json();
      if (channel !== 'B2C' || !Array.isArray(markets) || !markets.every(market)) throw new Error();
      // Empty catalogs and unpriced markets are valid, but AKROS must demonstrate a priced market.
      if (name === 'storefront' && !markets.some((item) => item.state === 'ACTIVE' && item.currencyCode !== undefined)) {
        failures.push(`${name} B2C markets: missing active priced market`);
      }
    } catch {
      // Only local labels may cross the boundary, never provider or parser errors.
      failures.push(phase);
    }
  }
  if (failures.length) throw new Error(`STABLE markets proof failed: ${failures.join('; ')}`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyStageMarkets().then(() => {
    process.stdout.write('STABLE AKROS, shop and n1: OAuth, B2C markets verified\n');
  }).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
