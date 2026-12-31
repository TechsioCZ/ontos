import { operationalError } from '../rejection-test-helper.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { preservePortalSettings, PORTAL_SETTINGS, STABLE_PORTAL_TARGET, stageCommercePortal } from './stage-commerce-portal.mjs';
import { syncStageOwnerSecrets } from './stage-owner-secrets.mjs';
import { verifyStageOwners } from './stage-storefront-keys.mjs';

const OWNER_SECRETS = 'ONTOS_OWNER_SECRETS_JSON';
const app = STABLE_PORTAL_TARGET.services.app;

const tokenOnly = JSON.stringify({ tenant: { coreIdentityApiKey: 'token-only-key', gatewayApiKey: 'token-only-key' } });
const migrated = JSON.stringify({ tenant: { coreIdentityApiKey: 'identity-provider-key', gatewayApiKey: 'identity-provider-key' } });

/** The GitHub owner map of the release: the portal still holds the token-only key. */
const githubMap = (extra = {}) => ({
  'commerce-customer-context': { COMMERCE_TENANT_CREDENTIALS: tokenOnly, ONTOS_PURCHASING_CONTEXT_KEY: Buffer.alloc(32, 1).toString('base64'), ...extra },
  'commerce-storefront-api': { ONTOS_STOREFRONT_CURSOR_KEY: Buffer.alloc(32, 2).toString('base64') },
  'shell-super-app': { BETTER_AUTH_SECRET: 'auth', ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT: '{"old":true}' },
});

/** The app's secret store as Zerops serves it: one variable per key. */
const fakeStore = (initial) => {
  const entries = new Map(Object.entries(initial).map(([key, content], index) => [key, { content, id: `entry-${index}` }]));
  let next = entries.size;
  return {
    entries,
    list: async (serviceId) => {
      assert.equal(serviceId, app, 'only the STABLE app is read');
      return [...entries].map(([key, { content, id }]) => ({ content, id, key }));
    },
    create: async (serviceId, key, content) => {
      assert.equal(serviceId, app, 'only the STABLE app is written');
      entries.set(key, { content, id: `entry-${next++}` });
    },
    remove: async (id) => {
      for (const [key, entry] of entries) if (entry.id === id) entries.delete(key);
    },
  };
};

const sync = (desired, store) => syncStageOwnerSecrets({ assertServices: async () => ({}), desired: JSON.stringify(desired), store });
const live = (store) => JSON.parse(store.entries.get(OWNER_SECRETS).content);

test('the next release accepts portal-owned grants absent from GitHub without letting the sync rotate or omit other settings', async () => {
  const desired = githubMap();
  const held = githubMap({
    COMMERCE_TENANT_CREDENTIALS: migrated,
    COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS: '{"managed":true}',
  });
  held['shell-super-app'].ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT = '{"new":true}';
  const store = fakeStore({ [OWNER_SECRETS]: JSON.stringify(held) });
  verifyStageOwners(await store.list(app), JSON.stringify(desired));
  const result = await sync(desired, store);
  assert.equal(result.changes.length, 1);
  assert.ok(result.changes[0]);
  assert.notEqual(result.changes[0].action, 'unchanged');
  const tax = live(store).tax;
  assert.ok(tax.ONTOS_TAX_BUYER_VAT_STATUS_SOURCES);
  assert.equal((await sync(desired, store)).changes[0]?.action, 'unchanged');
  assert.deepEqual(live(store), { ...held, tax });

  const extra = githubMap({ OTHER: 'not owned by the portal' });
  const unexpected = fakeStore({ [OWNER_SECRETS]: JSON.stringify(extra) });
  assert.throws(() => verifyStageOwners([{ key: OWNER_SECRETS, content: JSON.stringify(extra) }], JSON.stringify(desired)), operationalError);
  await assert.rejects(sync(desired, unexpected), operationalError);
  assert.deepEqual(live(unexpected), extra);
  await assert.rejects(sync(githubMap({ ONTOS_PURCHASING_CONTEXT_KEY: Buffer.alloc(32, 3).toString('base64') }), store), operationalError);
  assert.deepEqual(live(store), { ...held, tax });
});

test('a release keeps the portal settings the app already holds and takes every other setting from the GitHub map', () => {
  assert.ok(PORTAL_SETTINGS.some(([owner, setting]) => owner === 'commerce-customer-context' && setting === 'COMMERCE_TENANT_CREDENTIALS'));
  const desired = githubMap({ ONTOS_PURCHASING_CONTEXT_KEY: 'rotated' });
  const held = { 'commerce-customer-context': { COMMERCE_TENANT_CREDENTIALS: migrated }, 'shell-super-app': { ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT: '{"new":true}' } };
  const owners = preservePortalSettings(desired, held);
  assert.equal(owners['commerce-customer-context'].COMMERCE_TENANT_CREDENTIALS, undefined);
  assert.equal(owners['shell-super-app'].ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT, undefined);
  assert.equal(owners['commerce-customer-context'].ONTOS_PURCHASING_CONTEXT_KEY, 'rotated');
  assert.equal(owners['shell-super-app'].BETTER_AUTH_SECRET, 'auth');
  assert.equal(desired['commerce-customer-context'].COMMERCE_TENANT_CREDENTIALS, tokenOnly, 'the GitHub map is not edited');
});

test('a portal setting the app does not hold yet comes from the GitHub map', () => {
  const owners = preservePortalSettings(githubMap(), { 'shell-super-app': { BETTER_AUTH_SECRET: 'auth' } });
  assert.equal(owners['commerce-customer-context'].COMMERCE_TENANT_CREDENTIALS, tokenOnly);
  assert.equal(owners['shell-super-app'].ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT, '{"old":true}');
});

test('the release sync leaves the migrated portal key in place, release after release, and still delivers the rest', async () => {
  const store = fakeStore({ [OWNER_SECRETS]: JSON.stringify(githubMap()) });
  // The first release: the app holds what the GitHub map holds, so nothing of the portal changes.
  await sync(githubMap(), store);
  assert.equal(live(store)['commerce-customer-context'].COMMERCE_TENANT_CREDENTIALS, tokenOnly);
  // The reconcile migrates the credential in the app only.
  const afterReconcile = live(store);
  afterReconcile['commerce-customer-context'].COMMERCE_TENANT_CREDENTIALS = migrated;
  store.entries.set(OWNER_SECRETS, { content: JSON.stringify(afterReconcile), id: 'migrated' });
  // The next release still carries the token-only key and a new setting.
  const result = await sync(githubMap({ ONTOS_NEW_SETTING: 'new' }), store);
  assert.equal(live(store)['commerce-customer-context'].COMMERCE_TENANT_CREDENTIALS, migrated);
  assert.equal(live(store)['commerce-customer-context'].ONTOS_NEW_SETTING, 'new');
  assert.deepEqual(result.changes, [{ action: 'replace', key: OWNER_SECRETS, service: 'app' }]);
  // A release with nothing new writes nothing.
  const again = await sync(githubMap({ ONTOS_NEW_SETTING: 'new' }), store);
  assert.deepEqual(again.changes, [{ action: 'unchanged', key: OWNER_SECRETS, service: 'app' }]);
});

test('the release sync refuses an app without exactly one owner map', async () => {
  await assert.rejects(sync(githubMap(), fakeStore({})), operationalError);
});

test('the portal reconcile refuses every project and service but the preserved STABLE app, before reading anything', async () => {
  const log = () => {};
  const stable = { STAGE_DELIVERY_SCOPE: 'all', ZEROPS_STOREFRONT_SERVICE_ID: 'storefront', ZEROPS_APP_SERVICE_ID: app, ZEROPS_PROJECT_ID: STABLE_PORTAL_TARGET.projectId, ZEROPS_TOKEN: 'token' };
  await assert.rejects(stageCommercePortal({ env: { ...stable, ZEROPS_PROJECT_ID: STABLE_PORTAL_TARGET.demoProjectId }, log }), operationalError);
  await assert.rejects(stageCommercePortal({ env: { ...stable, ZEROPS_APP_SERVICE_ID: 'other' }, log }), operationalError);
  await assert.rejects(stageCommercePortal({ env: { ...stable, STABLE_BOOTSTRAP_JSON: '' }, log }), operationalError);
});

test('stage portal refuses absent or unknown delivery scope before reading the bootstrap bundle', async () => {
  for (const scope of [undefined, '', 'other']) {
    await assert.rejects(stageCommercePortal({ env: { STAGE_DELIVERY_SCOPE: scope } }), /Expected STAGE_DELIVERY_SCOPE/u);
  }
  await assert.rejects(stageCommercePortal({ env: { STAGE_DELIVERY_SCOPE: 'app-akros' } }), /AKROS storefront service/u);
});

const vatKey = 'ONTOS_TAX_BUYER_VAT_STATUS_SOURCES';
const akros = 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';
const earlier = [
  { source: 'ERP_VIA_SYMMY', since: '2025-01-01T00:00:00Z' },
  { source: 'ONTOS_MANUAL', since: '2025-02-01T00:00:00Z' },
];
/** @param {readonly unknown[]} rows */
const withVat = rows => ({ ...githubMap(), tax: { [vatKey]: JSON.stringify(rows) } });

test('STABLE appends one AKROS handover at sync, retaining installed history across stale GitHub releases', async () => {
  const other = { tenantId: '0b0c3a3e-8a4f-4d1c-9d5e-2f6a7b8c9d01', handovers: earlier };
  const old = { tenantId: akros, handovers: earlier };
  const store = fakeStore({ [OWNER_SECRETS]: JSON.stringify(withVat([other, old])) });
  const before = Date.now();
  await sync(withVat([old]), store);
  const rows = JSON.parse(live(store).tax[vatKey]);
  const since = rows[1].handovers.at(-1).since;
  assert.ok(Date.parse(since) >= before && Date.parse(since) <= Date.now());
  assert.deepEqual(rows, [other, { tenantId: akros, handovers: [...earlier, {
    since, source: 'ERP_VIA_SYMMY', issuerId: 'symmy-akros', sourceNamespace: 'akros-erp',
    routeId: '5158ef08-7315-57e1-a9ed-b0fef8cd9ac1',
  }] }]);
  assert.equal((await sync(withVat([old]), store)).changes[0]?.action, 'unchanged');
});

test('STABLE refuses malformed, conflicting or future authority before writing, without showing values', async () => {
  for (const text of ['private-invalid', ...[
    [earlier[1]], [{ ...earlier[0], issuerId: "another" }], [...earlier, { ...earlier[0], since: '2999-01-01T00:00:00Z' }],
    [{ ...earlier[0], routeId: 'different' }, earlier[1]],
  ].map(handovers => JSON.stringify([{ tenantId: akros, handovers }]))]) {
    const initial = { ...githubMap(), tax: { [vatKey]: text } };
    const store = fakeStore({ [OWNER_SECRETS]: JSON.stringify(initial) });
    await assert.rejects(sync(withVat([{ tenantId: akros, handovers: earlier }]), store),
      { message: `Invalid or conflicting STABLE handovers for ${vatKey}` });
    assert.deepEqual(live(store), initial);
  }
});

test('direct service history reaches TAX; conflicting bindings cannot replace it', async () => {
  const direct = JSON.stringify([{ tenantId: akros, handovers: earlier }]);
  const store = fakeStore({ [OWNER_SECRETS]: JSON.stringify(githubMap()), [vatKey]: direct });
  await sync(githubMap(), store);
  const installed = live(store);
  const rows = JSON.parse(installed.tax[vatKey]);
  assert.deepEqual(rows[0].handovers.slice(0, 2), earlier);
  rows[0].handovers.at(-1).routeId = 'wrong-route';
  await assert.rejects(sync(withVat(rows), store), /conflicting STABLE handovers/);
  assert.deepEqual(live(store), installed);
});

test('a concurrent owner edit between preflight and sync stops the write', async () => {
  const store = fakeStore({ [OWNER_SECRETS]: JSON.stringify(githubMap()) });
  const edited = withVat([{ tenantId: akros, handovers: earlier }]);
  await assert.rejects(syncStageOwnerSecrets({
    desired: JSON.stringify(githubMap()), store,
    assertServices: async () => store.entries.set(OWNER_SECRETS, { id: 'changed', content: JSON.stringify(edited) }),
  }), /Owner map changed after verification/);
  assert.deepEqual(live(store), edited);
});
