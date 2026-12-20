#!/usr/bin/env node
// Run only under zerops-dev-delivery with the DEV VPN. Never start, replace or rotate a runtime here.
import { randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { makeShellIdentityClient } from '../zerops-stable/bootstrap.mjs';
import { loadStableConfig } from '../zerops-stable/config.mjs';
import { runRemote, workloadsScript } from '../zerops-stable/gha-bootstrap.mjs';
import { assertProjectServices } from '../zerops-stable/maintenance.mjs';
import { createSecretStore } from '../zerops-stable/secret-store.mjs';
import { assertDevConfig, DEV_SHOP_ID as SHOP, devClient, installedVersion, readDevShop } from './lifecycle.mjs';
import {
  DEMO_ADDRESS_READER_NAME, DEMO_MARKET_CODE, DEMO_TENANT_ID as TENANT, REFERENCE_STOREFRONT_APP_ID, demoId, demoTenant, registerClientScript,
  setupReferenceSite, shellPost,
} from './demo-storefront.mjs';

const NAME = 'ontos-demo-reference-shop-client';
const ID = 'ONTOS_STOREFRONT_CLIENT_ID';
const SECRET = 'ONTOS_STOREFRONT_CLIENT_SECRET';
const PROFILE = 'ONTOS_STOREFRONT_DEPLOYMENT_PROFILE';
const uuid = (value) => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
class Refusal extends Error {}
const check = (ok, reason) => { if (!ok) throw new Refusal(reason); };
const only = (rows, reason) => { check(rows.length === 1, reason); return rows[0]; };
const current = ({ startsAt, endsAt }, at) => Date.parse(startsAt) <= at && (endsAt === undefined || at < Date.parse(endsAt));

function deployment({ registry, catalog }, demo, { shell, shop }) {
  const at = Date.now();
  const storefrontAppId = REFERENCE_STOREFRONT_APP_ID;
  const app = only(registry.applications.filter((row) => row.storefrontAppId === storefrontAppId), 'Missing or ambiguous Demo Registry application');
  const { effectiveFrom, effectiveTo } = app.effectiveInterval;
  const { resourceId: storefrontApplicationId, tenantId } = app.storefrontApplicationRef;
  check(uuid(storefrontApplicationId) && tenantId === TENANT && app.lifecycle === 'ACTIVE' &&
    current({ startsAt: effectiveFrom, endsAt: effectiveTo }, at) && isDeepStrictEqual(app.allowedChannels, ['B2C']) &&
    isDeepStrictEqual(app.allowedOrigins, [shop]), 'Registry must authorize the exact shop origin on the active Demo B2C application');
  const marketId = demoId(TENANT, `market:${DEMO_MARKET_CODE}`);
  const sellingLegalEntityId = demo.legalEntityId;
  const market = only(catalog.markets.filter((row) => row.marketRef.resourceId === marketId), 'Missing or ambiguous Demo market');
  const matches = (row) => row.marketRef.tenantId === TENANT && row.sellingLegalEntityRef.tenantId === TENANT &&
    row.sellingLegalEntityRef.resourceId === sellingLegalEntityId && current(row.effectivePeriod, at);
  check(matches(market) && market.lifecycle === 'ACTIVE' && market.marketCode === DEMO_MARKET_CODE &&
    market.channels.includes('B2C') && market.supportedLocales[0] === 'cs', 'Demo B2C market is not current');
  const association = only(catalog.associations.filter((row) => row.storefrontRef.appId === storefrontAppId &&
    row.channel === 'B2C'), 'Missing or ambiguous Demo market association');
  check(association.marketRef.resourceId === marketId && matches(association) && association.storefrontRef.tenantId === TENANT &&
    isDeepStrictEqual(association.marketDefinitionRevisionRef, market.definitionRevisionRef), 'Wrong Demo market association');
  const host = new URL(shop).hostname;
  // The checked-in runtime decodes the full v1 profile (including language namespaces), not just connection fields.
  return {
    application: { storefrontAppId, storefrontApplicationId, tenantId },
    approvedHosts: [{ host, origin: shop }], contentUses: { homepage: [], product: [] },
    d24: { apiBaseUrl: `${shell}/commerce-storefront-api-api`, channel: 'B2C', marketId, sellingLegalEntityId,
      tokenUrl: `${shell}/shell-super-app-api/auth/oauth2/token` },
    ingress: { hostSource: 'HOST' },
    languages: [{ catalogLocale: 'cs', language: 'cs', preferredHost: host, urlSegment: 'cs',
      namespaces: { content: 'cs-content', product: 'cs-product', productCategory: 'cs-category' } }],
    profileVersion: 1, queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter: 'variant' },
    reservedPaths: ['/health'],
  };
}

async function verify(profile, id, secret, request) {
  const { tokenUrl, apiBaseUrl, marketId, sellingLegalEntityId } = profile.d24;
  const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(20_000), cache: 'no-store' });
  const auth = await request(tokenUrl, { ...options(), method: 'POST', body: 'grant_type=client_credentials', headers: {
    authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded',
  } });
  const token = auth.status === 200 && (await auth.json()).access_token;
  check(typeof token === 'string' && token.length, 'Shop OAuth refused; no rotation attempted');
  const [{ host }] = profile.approvedHosts;
  const query = new URLSearchParams({ host, path: '/cs', marketId, sellingLegalEntityId });
  const response = await request(`${apiBaseUrl}/storefront/v1/contents?${query}`, { ...options(), headers: {
    authorization: `Bearer ${token}`, 'ontos-channel': 'B2C',
  } });
  const page = response.status === 200 && await response.json();
  check(page._tag === 'FOUND' && page.host === host && page.path === '/cs' && page.disposition === 'CANONICAL' && page.language === profile.languages[0].language &&
    page.catalogLocale === profile.languages[0].catalogLocale && page.hostRevision > 0 &&
    (page.variantParameter === undefined || page.variantParameter === profile.queryClasses.variantParameter) &&
    page.context?.channel === 'B2C' && page.context.status === 'RESOLVED' && page.context.market?.marketId === marketId &&
    page.context.market.sellingLegalEntityId === sellingLegalEntityId, 'Registry host, Czech homepage routing or D24 market is not ready');
}

export async function bindShopClient({ demo, cookie, principalId, post, remote, origin, storefrontAppId }) {
  const purpose = storefrontAppId === REFERENCE_STOREFRONT_APP_ID ? 'reference' : 'b2b';
  check(purpose === 'reference' || storefrontAppId === 'ontos-demo-b2b', 'Unexpected shop application');
  const operator = await post(origin, '/identity/api-keys/self', { name: `${purpose}-shop-op` }, {
    cookie, 'idempotency-key': `dev-${purpose}-op-${randomUUID()}`,
  });
  const execute = (script) => check(remote(`set -eu\ntest "$ONTOS_PUBLIC_ORIGIN" = '${origin}'\n${script}`, { withhold: true }).status === 0,
    'Governed client registration failed');
  try {
    check(typeof operator.secret === 'string' && operator.secret.length && uuid(operator.authBindingId), 'Invalid operator issuance');
    execute(registerClientScript({ legalEntityId: demo.legalEntityId, operatorKey: operator.secret, principalId,
      storefrontAppId, tenantId: TENANT }));
  } finally {
    await post(origin, '/identity/api-keys/self/status', { authBindingId: operator.authBindingId, expectedStatus: 'active',
      newStatus: 'revoked', reason: `DEV ${purpose} registration finished` }, { cookie, 'idempotency-key': `dev-${purpose}-revoke-${operator.authBindingId}` });
  }
  execute(workloadsScript({ schemaVersion: 1, tenants: [{ ownerPrincipalId: demo.owner.principalId, tenantId: TENANT,
    workloads: [{ legalEntityId: demo.legalEntityId, principalId, workloadKey: 'commerce.storefront-client' }] }] }, true));
}

export async function provision({ config, demo, apply, expectation }, deps = {}) {
  check(apply === true && expectation, 'Expected --apply and --expectation PATH');
  const file = await open(expectation, 'wx', 0o600);
  try {
    try {
      const receipt = await provisionClient(config, demo, deps);
      await file.writeFile(JSON.stringify(receipt));
    } finally {
      await file.close();
    }
  } catch (error) {
    await unlink(expectation);
    throw error;
  }
}

async function provisionClient(config, demo, deps) {
  const dev = assertDevConfig(config);
  const { shell: origin, shop } = dev.origins;
  check(!Object.values(dev.services).includes(SHOP) && demo.tenantId === TENANT &&
    demo.owner.email === 'demo-owner@ontos.web-revolution.cz' && uuid(demo.owner.principalId) && uuid(demo.legalEntityId) &&
    typeof demo.owner.password === 'string' && demo.owner.password.length, 'Expected authorized Demo owner and --apply');
  const { token = process.env.ZEROPS_TOKEN, fetchImpl = fetch } = deps;
  const client = deps.client ?? devClient(token, (url, options) => fetchImpl(url, { ...options, redirect: 'error' }));
  const store = deps.store ?? createSecretStore({ token, fetchImpl });
  const services = await assertProjectServices(dev, { client });
  const target = await readDevShop(client);
  const empty = target.activeAppVersion == null && !target.userData?.some(({ key }) => key === 'appVersionName');
  check(services.app.status === 'ACTIVE' && (
    (['STOPPED', 'READY_TO_DEPLOY'].includes(target.status) && empty) ||
    (['STOPPED', 'ACTIVE'].includes(target.status) && installedVersion(target))), 'Wrong DEV shop or app state');
  const settings = { ONTOS_STOREFRONT_PORTAL_AUTH_URL: `${origin}/commerce-customer-context-api/api/portal-auth`,
    ONTOS_STOREFRONT_PORTAL_ORIGIN: shop };
  const entries = await store.list(SHOP);
  const held = new Map();
  for (const { key, content } of entries) {
    if (['PORT', 'STOREFRONT_PORT'].includes(key)) check(content === '3070', 'Unexpected port override');
    if (![ID, SECRET, PROFILE, ...Object.keys(settings)].includes(key)) continue;
    check(!held.has(key) && content.trim() && !content.startsWith('build-canary-') && (!Object.hasOwn(settings, key) || content === settings[key]), 'Conflicting shop settings');
    held.set(key, content);
  }
  if (held.has(PROFILE)) {
    const application = JSON.parse(held.get(PROFILE)).application;
    check(application?.storefrontAppId === REFERENCE_STOREFRONT_APP_ID && application.tenantId === TENANT &&
      uuid(application.storefrontApplicationId), 'Conflicting shop application');
  }
  check(!held.has(SECRET) || held.has(ID), 'Orphaned shop credential');
  check(target.status !== 'ACTIVE' || held.size === Object.keys(settings).length + 3, 'Never mutate an active shop');
  const shell = deps.shell ?? makeShellIdentityClient({ origin });
  const post = deps.post ?? shellPost;
  const cookie = await shell.signIn(demo.owner.email, demo.owner.password);
  try {
    const managed = await shell.listManaged(cookie);
    const readers = managed.filter(row => row.displayName === DEMO_ADDRESS_READER_NAME);
    const [reader] = readers;
    check(readers.length === 1 && reader.kind === 'service' && reader.principalStatus === 'active' && uuid(reader.principalId) &&
      reader.key?.bindingStatus === 'active' && reader.key.enabled === true && !reader.key.cleanupPending &&
      reader.key.name === DEMO_ADDRESS_READER_NAME, 'Expected one active Demo Search address reader');
    const found = managed.filter((row) => row.displayName === NAME);
    check(found.length <= 1, 'Ambiguous shop principal');
    const [existing] = found;
    check(existing === undefined ? !held.has(ID) : existing.kind === 'service' && existing.principalStatus === 'active' &&
      existing.principalId === held.get(ID) && (held.has(SECRET)
        ? existing.key?.bindingStatus === 'active' && existing.key.enabled === true && existing.key.name === REFERENCE_STOREFRONT_APP_ID && !existing.key.cleanupPending
        : existing.key === null), 'Shop principal or key ownership mismatch; refusing adoption or rotation');
    const view = await (deps.setupReferenceSite ?? setupReferenceSite)({ demo, shell: origin, shop, readerPrincipalId: reader.principalId });
    const { productId, query } = view.expectation ?? {};
    check(uuid(productId) && /[1-8]/u.test(productId[14]) && /[89ab]/u.test(productId[19]) && typeof query === 'string' && query.trim() &&
      query.length <= 200 && query.isWellFormed() && !/[\x00-\x1f]/u.test(query), 'Invalid reference product expectation');
    const profile = deployment(view, demo, dev.origins);
    settings[PROFILE] = JSON.stringify(profile);
    check(!held.has(PROFILE) || held.get(PROFILE) === settings[PROFILE], 'Conflicting shop settings');
    const id = existing?.principalId ?? await shell.createServicePrincipal(cookie, NAME, `dev-reference-shop-${TENANT}`);
    check(uuid(id), 'Invalid shop principal');
    if (!held.has(ID)) await store.create(SHOP, ID, id);
    let secret = held.get(SECRET);
    if (!secret) {
      await bindShopClient({ storefrontAppId: REFERENCE_STOREFRONT_APP_ID, demo, cookie, principalId: id, post, remote: deps.remote ?? runRemote, origin });
      secret = await shell.issueManagedKey(cookie, id, REFERENCE_STOREFRONT_APP_ID);
      check(typeof secret === 'string' && secret.trim(), 'Missing managed key');
      // Persist immediately. A later Registry refusal is retryable without another issuance.
      await store.create(SHOP, SECRET, secret);
    }
    await verify(profile, id, secret, deps.request ?? fetch);
    for (const [key, value] of Object.entries(settings)) if (!held.has(key)) await store.create(SHOP, key, value);
    return { productId, query };
  } finally {
    await post(origin, '/sign-out', {}, { cookie });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { config: { type: 'string' }, expectation: { type: 'string' }, apply: { type: 'boolean' } } });
    check(values.config && values.apply && values.expectation, 'Usage: reference-client.mjs --config PATH --apply --expectation PATH');
    await provision({ config: await loadStableConfig(values.config), demo: demoTenant(process.env.DEV_EXTRA_ACCOUNTS_JSON), apply: values.apply, expectation: values.expectation });
    console.log('DEV reference shop client verified');
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : 'DEV reference provisioning failed; provider details withheld');
    process.exitCode = 1;
  }
}
