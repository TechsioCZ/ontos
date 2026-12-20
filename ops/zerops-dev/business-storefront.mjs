#!/usr/bin/env node
// Operator only, under the DEV delivery lock and VPN. Never install credentials in the B2C service.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { makeShellIdentityClient } from '../zerops-stable/bootstrap.mjs';
import { loadStableConfig } from '../zerops-stable/config.mjs';
import { runRemote } from '../zerops-stable/gha-bootstrap.mjs';
import { assertProjectServices } from '../zerops-stable/maintenance.mjs';
import { assertDevConfig, devClient, readDevShop } from './lifecycle.mjs';
import { DEMO_TENANT_ID as tenantId, demoTenant, runStorefrontLauncher, shellPost } from './demo-storefront.mjs';
import { bindShopClient } from './reference-client.mjs';

const storefrontAppId = 'ontos-demo-b2b';
const name = `${storefrontAppId}-client`;
const sellingLegalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const marketId = '2e3f187e-edd1-5139-807d-a7ecc48ca3a9';
const uuid = (value) => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
function requireMatch(ok) {
  if (!ok) throw new Error('DEV Demo B2B identity or credential mismatch; refusing adoption or rotation');
}

async function verify(origin, client, request) {
  const response = await request(`${origin}/shell-super-app-api/auth/oauth2/token`, {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(20000),
    body: 'grant_type=client_credentials',
    headers: {
      authorization: `Basic ${Buffer.from(`${client.clientId}:${client.secret}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
  });
  requireMatch(response.status === 200);
  const token = await response.json();
  const parts = token.access_token.split('.');
  requireMatch(parts.length === 3 && token.token_type === 'Bearer');
  // Compare the direct Shell response to the proof consumer's binding; never accept an operator-supplied token.
  const { principal, tokenUse } = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  requireMatch(
    tokenUse === 'storefront_client_access' &&
      principal.tenantId === tenantId &&
      principal.principalId === client.clientId &&
      principal.legalEntityId === sellingLegalEntityId &&
      principal.trustedStorefrontId === storefrontAppId &&
      principal.trustedStorefrontResourceId === client.storefrontApplicationId,
  );
}

export async function setupBusiness({ config, demo, apply, output }, deps = {}) {
  const dev = assertDevConfig(config);
  const { shell: origin, shop } = dev.origins;
  const { owner } = demo;
  requireMatch(
    apply === true &&
      typeof output === 'string' &&
      output.length &&
      demo.tenantId === tenantId &&
      demo.legalEntityId === sellingLegalEntityId &&
      owner.email === 'demo-owner@ontos.web-revolution.cz' &&
      uuid(owner.principalId) &&
      typeof owner.password === 'string' &&
      owner.password.trim(),
  );
  const client =
    deps.client ?? devClient(process.env.ZEROPS_TOKEN, (url, options) => fetch(url, { ...options, redirect: 'error' }));
  const services = await assertProjectServices(dev, { client });
  requireMatch(services.app.status === 'ACTIVE' && (await readDevShop(client)).status === 'ACTIVE');
  const shell = deps.shell ?? makeShellIdentityClient({ origin });
  const post = deps.post ?? shellPost;
  const cookie = await shell.signIn(owner.email, owner.password);
  try {
    const session = await (deps.request ?? fetch)(`${origin}/shell-super-app-api/auth/session`, {
      headers: { cookie, origin },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(20000),
    });
    requireMatch(session.status === 200);
    const { state, identity } = await session.json();
    requireMatch(
      (state === 'tenant_authenticated' ||
        (state === 'authenticated' && identity.legalEntityId === sellingLegalEntityId)) &&
        identity.tenantId === tenantId &&
        identity.principalId === owner.principalId &&
        identity.email === owner.email &&
        identity.impersonating === undefined,
    );
    const managed = await shell.listManaged(cookie);
    const found = managed.filter((row) => row.displayName === name);
    const [existing] = found;
    const dedicated = (id) =>
      uuid(id) && id !== owner.principalId && !managed.some((row) => row !== existing && row.principalId === id);
    requireMatch(
      found.length <= 1 &&
        (!existing ||
          (dedicated(existing.principalId) &&
            existing.kind === 'service' &&
            existing.principalStatus === 'active' &&
            existing.key?.name === storefrontAppId &&
            existing.key.bindingStatus === 'active' &&
            existing.key.enabled === true &&
            !existing.key.cleanupPending)),
    );
    let held;
    if (existing) {
      const file = await open(output, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        requireMatch(
          stat.isFile() &&
            stat.uid === process.getuid() &&
            stat.nlink === 1 &&
            (stat.mode & 0o777) === 0o600 &&
            stat.size < 16384,
        );
        held = JSON.parse(await file.readFile('utf8'));
        requireMatch(
          held.clientId === existing.principalId &&
            held.storefrontAppId === storefrontAppId &&
            held.marketId === marketId &&
            held.sellingLegalEntityId === sellingLegalEntityId &&
            typeof held.secret === 'string' &&
            held.secret.trim(),
        );
      } finally {
        await file.close();
      }
    }
    const view = (deps.launch ?? runStorefrontLauncher)({
      businessSite: true,
      shellUrl: origin,
      tenantId,
      legalEntityId: sellingLegalEntityId,
      ownerPrincipalId: owner.principalId,
      email: owner.email,
      password: owner.password,
      storefrontAppId,
    });
    const { storefrontApplicationId } = view;
    requireMatch(
      view.tenantId === tenantId &&
        view.legalEntityId === sellingLegalEntityId &&
        view.origin === shop &&
        view.channel === 'B2B' &&
        view.storefrontAppId === storefrontAppId &&
        view.marketId === marketId &&
        view.marketCode === 'ONTOS-DEMO-B2B-CZ' &&
        view.locale === 'cs' &&
        uuid(storefrontApplicationId),
    );
    if (held) {
      requireMatch(held.storefrontApplicationId === storefrontApplicationId);
    } else {
      const file = await open(output, 'wx', 0o600);
      try {
        const clientId = await shell.createServicePrincipal(cookie, name, `dev-b2b-shop-${tenantId}`);
        requireMatch(dedicated(clientId));
        await bindShopClient({
          demo,
          cookie,
          principalId: clientId,
          post,
          remote: deps.remote ?? runRemote,
          origin,
          storefrontAppId,
        });
        const secret = await shell.issueManagedKey(cookie, clientId, storefrontAppId);
        requireMatch(typeof secret === 'string' && secret.trim());
        held = { clientId, secret, storefrontAppId, storefrontApplicationId, sellingLegalEntityId, marketId };
        await file.writeFile(JSON.stringify(held));
        await file.sync();
      } finally {
        await file.close();
      }
    }
    await verify(origin, held, deps.request ?? fetch);
  } finally {
    await post(origin, '/sign-out', {}, { cookie });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: { config: { type: 'string' }, apply: { type: 'boolean' }, output: { type: 'string' } },
    });
    await setupBusiness({
      ...values,
      config: await loadStableConfig(values.config),
      demo: demoTenant(process.env.DEV_EXTRA_ACCOUNTS_JSON),
    });
    console.log('DEV Demo B2B client verified');
  } catch {
    console.error('DEV Demo B2B setup failed; details withheld. Expected --config PATH --apply --output PRIVATE_PATH');
    process.exitCode = 1;
  }
}
