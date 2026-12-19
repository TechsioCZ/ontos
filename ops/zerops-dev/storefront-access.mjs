#!/usr/bin/env node
// DEV-only: puts every DEV storefront (storefront = AKROS, shop = ŠroubShop, n1 = N1) on registered access (ADR-0039),
// run by zerops-dev.yml (mode storefront-access) over the project VPN. For each storefront of STABLE_BOOTSTRAP_JSON its
// tenant's owner, through the governed paths:
//   1. activates commerce.storefront-registry and commerce.storefront-api for the tenant;
//   2. registers its Storefront Registry application, or revises it, so that it admits exactly its own public origin;
//   3. creates its Storefront Client service Principal `<app id>-client`, registers the client binding
//      (scripts/storefront-client.mts on the app container) and its workload for the selling company, issues the
//      client's managed key and stores ONTOS_STOREFRONT_CLIENT_ID / ONTOS_STOREFRONT_CLIENT_SECRET in the storefront
//      service's Zerops secrets (a rerun whose stored secret still proves client_credentials changes nothing);
//   4. proves it: client_credentials 200, the edge relay from the registered origin 200 with its CORS answer, and the
//      same request from an unregistered origin 403 ORIGIN_NOT_ALLOWED.
//
//   node ops/zerops-dev/storefront-access.mjs --config DEV.json
//
// Workflow logs are public: no password, key or secret is printed; secrets go only to Zerops.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { loadCatalog, makeShellIdentityClient, parseBootstrapSpec } from '../zerops-stable/bootstrap.mjs';
import { loadStableConfig } from '../zerops-stable/config.mjs';
import {
  REMOTE_PREAMBLE,
  modulesScript,
  parseBundleAccounts,
  runRemote,
  workloadsScript,
} from '../zerops-stable/gha-bootstrap.mjs';
import { demoId, runStorefrontLauncher } from './demo-storefront.mjs';
import { createSecretStore } from '../zerops-stable/secret-store.mjs';

const APP_ROOT = fileURLToPath(new URL('../../app/', import.meta.url));
const SHELL_AUTH = '/shell-super-app-api/auth';
const EDGE = '/commerce-storefront-api-api';
const RELAY = `${EDGE}/storefront-demo/v1/owner-requests`;
const REASON = 'DEV storefront on registered access (ADR-0039)';
export const ACCESS_MODULES = ['commerce.storefront-registry', 'commerce.storefront-api'];
export const CLIENT_ID = 'ONTOS_STOREFRONT_CLIENT_ID';
export const CLIENT_SECRET = 'ONTOS_STOREFRONT_CLIENT_SECRET';
/** An origin no Storefront registration lists. */
export const UNREGISTERED_ORIGIN = 'https://unregistered.invalid';

const fail = (message) => {
  throw new Error(message);
};
const quoted = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
const base64 = (text) => Buffer.from(text, 'utf8').toString('base64');

/**
 * The bundle as a rerun reads it: its envelope and accounts file checked as the accounts phase checks them, and its
 * storefront spec. The rest of the bundle is first-install input and is not held against today's topology.
 */
export const readBundle = (text, config) => ({
  accounts: parseBundleAccounts(text, { config }),
  spec: parseBootstrapSpec(JSON.parse(text).spec, loadCatalog()),
});

/**
 * Every storefront of the bundle with a DEV origin, with its tenant, seller, owner and public origin. `serviceId` is
 * absent for a storefront DEV keeps registered but runs no runtime of (ŠroubShop and N1 since the single-storefront
 * consolidation): it is registered and proven, and its credentials are stored nowhere.
 */
export const storefrontsOf = (bundle, config) =>
  bundle.spec.tenants.flatMap((tenant) => {
    const written = bundle.accounts.tenants.find(({ slug }) => slug === tenant.slug);
    const owner = written.accounts.find(({ grants }) => grants?.owner === true) ?? fail(`${tenant.slug} has no owner`);
    return tenant.storefronts.filter(({ service }) => Object.hasOwn(config.origins, service)).map(({ service, storefrontAppId }) => ({
      legalEntityId: written.legalEntity.legalEntityId,
      origin: config.origins[service] ?? fail(`no origin for ${service}`),
      owner: {
        email: owner.email,
        password: typeof owner.password === 'string' ? owner.password : fail(`${owner.email} has no password`),
        principalId: owner.principalId,
      },
      service,
      serviceId: config.services[service],
      storefrontAppId,
      tenantId: written.tenantId,
    }));
  });

/**
 * Runs in the app workspace over the public Shell, as the owner: the storefront's ACTIVE B2C application with exactly
 * its own origin. stdin: the input with the password; stdout: one JSON line.
 */
const REGISTRY_LAUNCHER = `
import { Cause, DateTime, Effect, Exit, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { connectSeedClient, DemoSeedError } from './scripts/demo/seed-client.mts';
import { RegisterStorefrontApplicationPayloadSchema, RegisterStorefrontApplicationResultSchema } from './verticals/storefront-registry/shared/actions/register-storefront-application.ts';
import { ReviseStorefrontApplicationPayloadSchema, ReviseStorefrontApplicationResultSchema } from './verticals/storefront-registry/shared/actions/revise-storefront-application.ts';
import { StorefrontApplicationsRequestSchema, StorefrontApplicationsResponseSchema } from './verticals/storefront-registry/shared/apis/storefront-applications.ts';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const enc = Schema.toEncoded;
const program = Effect.gen(function* () {
  const client = yield* Effect.acquireRelease(
    connectSeedClient({ legalEntityId: input.legalEntityId, shellUrl: input.shellUrl, tenantId: input.tenantId }, input.email, Redacted.make(input.password)),
    (session) => session.signOut.pipe(Effect.ignore),
  );
  const find = () => DateTime.now.pipe(
    Effect.map(DateTime.formatIso),
    Effect.flatMap((at) => client.call('storefront-registry', '/reads/storefront-applications', enc(StorefrontApplicationsRequestSchema), { at }, enc(StorefrontApplicationsResponseSchema))),
    Effect.map(({ applications }) => applications.find(({ storefrontAppId }) => storefrontAppId === input.storefrontAppId)),
  );
  let application = yield* find();
  let outcome = 'unchanged';
  if (application === undefined) {
    outcome = 'registered';
    yield* client.call('storefront-registry', '/storefront-registry/actions/register-storefront-application', enc(RegisterStorefrontApplicationPayloadSchema), {
      allowedChannels: ['B2C'], allowedOrigins: [input.origin], effectiveInterval: { effectiveFrom: '2026-01-01T00:00:00.000Z' }, lifecycle: 'ACTIVE', reason: input.reason, storefrontAppId: input.storefrontAppId,
    }, enc(RegisterStorefrontApplicationResultSchema), true);
    application = yield* find();
  } else if (application.allowedOrigins.length !== 1 || application.allowedOrigins[0] !== input.origin || application.lifecycle !== 'ACTIVE' || !application.allowedChannels.includes('B2C')) {
    outcome = 'revised';
    yield* client.call('storefront-registry', '/storefront-registry/actions/revise-storefront-application', enc(ReviseStorefrontApplicationPayloadSchema), {
      allowedChannels: application.allowedChannels.includes('B2C') ? application.allowedChannels : [...application.allowedChannels, 'B2C'],
      allowedOrigins: [input.origin],
      effectiveInterval: application.effectiveInterval,
      expectedRevision: application.revision,
      lifecycle: 'ACTIVE',
      reason: input.reason,
      storefrontApplicationRef: application.storefrontApplicationRef,
    }, enc(ReviseStorefrontApplicationResultSchema), true);
    application = yield* find();
  }
  if (application === undefined || application.lifecycle !== 'ACTIVE' || application.allowedOrigins.join() !== input.origin) {
    return yield* new DemoSeedError({ reason: input.storefrontAppId + ' does not admit exactly its origin' });
  }
  return { allowedOrigins: application.allowedOrigins, outcome, revision: application.revision };
});
const exit = await Effect.runPromiseExit(program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)));
if (Exit.isSuccess(exit)) {
  process.stdout.write(JSON.stringify(exit.value) + '\\n');
} else {
  const failure = Cause.squash(exit.cause);
  process.stderr.write((Schema.is(DemoSeedError)(failure) ? failure.reason : 'the registry step failed (' + (failure?._tag ?? 'unknown') + ')') + '\\n');
  process.exitCode = 1;
}
`;

const runRegistry = (input) => {
  const result = spawnSync(process.execPath, ['--input-type=module', '--no-warnings', '-e', REGISTRY_LAUNCHER], {
    cwd: APP_ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    input: JSON.stringify(input),
    stdio: ['pipe', 'pipe', 2],
  });
  if (result.error || result.status !== 0) fail(`the application ${input.storefrontAppId} could not be registered`);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
};

/** The client's Registry binding and Core workloads, as the owner with a short-lived key of its own. */
const registerClientScript = ({ legalEntityId, operatorKey, principalId, storefrontAppId, tenantId }) =>
  [
    ...REMOTE_PREAMBLE,
    `ONTOS_OPERATOR_API_KEY="$(printf %s ${quoted(base64(operatorKey))} | base64 -d)"`,
    'export ONTOS_OPERATOR_API_KEY',
    'export ONTOS_DATABASE_POOL_SHARED=false',
    `node scripts/storefront-client.mts register --shell-origin http://127.0.0.1:3000 --tenant-id ${tenantId} ` +
      `--principal-id ${principalId} --storefront-app-id ${quoted(storefrontAppId)} --legal-entity-id ${legalEntityId} ` +
      `--reason ${quoted(REASON)}`,
  ].join('\n');

const shellPost = async (origin, route, body, headers) => {
  const response = await fetch(`${origin}${SHELL_AUTH}${route}`, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin, 'x-correlation-id': randomUUID(), ...headers },
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status !== 200) {
    const problem = await response.json().catch(() => ({}));
    const tag = typeof problem?._tag === 'string' && /^[A-Za-z]{1,80}$/u.test(problem._tag) ? problem._tag : 'unknown';
    fail(`POST ${SHELL_AUTH}${route} answered HTTP ${response.status} (${tag})`);
  }
  return response.json();
};

const secretOf = (issued, what) =>
  typeof issued.secret === 'string' && issued.secret.length > 0 ? issued.secret : fail(`no secret was issued for ${what}`);

/** client_credentials at the Shell's token endpoint: the status and, on success, the token (never printed). */
export const requestToken = async (origin, clientId, secret) => {
  const response = await fetch(`${origin}${SHELL_AUTH}/oauth2/token`, {
    body: 'grant_type=client_credentials',
    headers: {
      authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, token: typeof body.access_token === 'string' ? body.access_token : undefined };
};

/** One relayed read of the storefront's Market catalog from `origin`: the status, code and CORS answer. */
export const relayFrom = async (shell, token, origin) => {
  const response = await fetch(`${shell}${RELAY}`, {
    body: JSON.stringify({ body: { at: new Date().toISOString() }, method: 'POST', owner: 'commerce-market-catalog', path: '/reads/current-market-catalog' }),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'ontos-channel': 'B2C', origin },
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json().catch(() => ({}));
  return {
    allowOrigin: response.headers.get('access-control-allow-origin'),
    code: body.code,
    // The edge states the owner's own status ahead of the owner's body; an edge refusal has none.
    ownerStatus: response.headers.get('ontos-owner-status'),
    status: response.status,
  };
};

const single = (entries, key, service) => {
  const found = entries.filter((entry) => entry.key === key);
  if (found.length > 1) fail(`${service} holds ${key} twice; resolve it explicitly`);
  return found[0];
};

/** Writes one sensitive service variable, replacing a different stored value; never prints it. */
const storeSecret = async (store, serviceId, held, key, value) => {
  if (held?.content === value) return 'unchanged';
  if (held !== undefined) await store.remove(held.id);
  await store.create(serviceId, key, value);
  return 'written';
};

/** The second app has its own origin and workload, but never a second service or seller. */
export const akrosB2b = (storefront, origin) => {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || origin === storefront.origin || !storefront.serviceId) fail('Expected a separate HTTPS B2B origin and an existing AKROS service');
  return { ...storefront, channel: 'B2B', origin, service: 'akros-b2b', storefrontAppId: 'akros-b2b' };
};

const proveB2b = async (shell, token, origin) => {
  const response = await fetch(`${shell}${EDGE}/storefront/v1/markets`, {
    headers: { authorization: `Bearer ${token}`, 'ontos-channel': 'B2B', origin },
    signal: AbortSignal.timeout(30_000), redirect: 'error',
  });
  const body = await response.json();
  return { status: response.status, code: body.code, active: body.channel === 'B2B' && body.markets?.some((market) => market.marketCode === 'AKROS-B2B-CZ' && market.state === 'ACTIVE') };
};

export const ensureStorefrontAccess = async ({ config, log, remote = runRemote, storefront, store }) => {
  const origin = config.origins.shell;
  const { owner } = storefront;
  const b2b = storefront.channel === 'B2B';
  const idKey = b2b ? 'AKROS_B2B_CLIENT_ID' : CLIENT_ID;
  const secretKey = b2b ? 'AKROS_B2B_CLIENT_SECRET' : CLIENT_SECRET;
  const step = { origin: storefront.origin, service: storefront.service, storefrontAppId: storefront.storefrontAppId };
  // B2B catalog imports enqueue discovery notices even before a projection is built. Without an active
  // search consumer those deliveries cannot be claimed and block the next composition publication.
  const moduleKeys = b2b ? [...ACCESS_MODULES, 'commerce.search'] : ACCESS_MODULES;
  remote(modulesScript({ email: owner.email, moduleKeys, password: owner.password, tenantId: storefront.tenantId }, true));
  log(`${storefront.service}: ${moduleKeys.join(', ')} active`);
  const input = {
    email: owner.email,
    legalEntityId: storefront.legalEntityId,
    origin: storefront.origin,
    password: owner.password,
    reason: REASON,
    shellUrl: origin,
    storefrontAppId: storefront.storefrontAppId,
    tenantId: storefront.tenantId,
  };
  if (b2b) {
    step.application = runStorefrontLauncher({
      ...input, channel: 'B2B', marketCode: 'AKROS-B2B-CZ', purpose: 'Firemní prodej AKROS v Česku',
      marketId: demoId(input.tenantId, 'market:AKROS-B2B-CZ'),
      associationId: demoId(input.tenantId, 'association:AKROS-B2B-CZ:akros-b2b'),
    });
    log(`AKROS-B2B-CZ: ${step.application.report.join('; ') || 'unchanged'}`);
  } else {
    step.application = runRegistry(input);
    log(`${storefront.service}: application ${storefront.storefrontAppId} ${step.application.outcome}, origins ${step.application.allowedOrigins.join(', ')}`);
  }
  const clientName = `${storefront.storefrontAppId}-client`;
  const shell = makeShellIdentityClient({ origin });
  const cookie = await shell.signIn(owner.email, owner.password);
  try {
    const found = (await shell.listManaged(cookie)).filter(({ displayName }) => displayName === clientName);
    if (found.length > 1) fail(`${storefront.service} has ${found.length} principals named ${clientName}`);
    if (found[0] !== undefined && (found[0].kind !== 'service' || found[0].principalStatus !== 'active')) {
      fail(`${clientName} is not an active service principal`);
    }
    const entries = storefront.serviceId === undefined ? [] : await store.list(storefront.serviceId);
    const heldId = single(entries, idKey, storefront.service);
    const heldSecret = single(entries, secretKey, storefront.service);
    const principalId =
      found[0]?.principalId ?? (await shell.createServicePrincipal(cookie, clientName, `dev-storefront-client-${storefront.storefrontAppId}`));
    let secret;
    if (found[0]?.key && heldId?.content === principalId && heldSecret !== undefined) {
      const proof = await requestToken(origin, principalId, heldSecret.content);
      if (proof.status === 200) secret = heldSecret.content;
    }
    if (secret === undefined) {
      if (found[0]?.key === null || found[0]?.key === undefined) {
        // Registered before any key exists: a key issued first would make the Principal unfit to become a client.
        const operator = await shellPost(origin, '/identity/api-keys/self', { name: 'storefront-client-op' }, {
          cookie,
          'idempotency-key': `dev-storefront-client-operator-${randomUUID()}`,
        });
        try {
          remote(
            registerClientScript({
              legalEntityId: storefront.legalEntityId,
              operatorKey: secretOf(operator, 'the operator'),
              principalId,
              storefrontAppId: storefront.storefrontAppId,
              tenantId: storefront.tenantId,
            }),
          );
        } finally {
          await shellPost(
            origin,
            '/identity/api-keys/self/status',
            { authBindingId: operator.authBindingId, expectedStatus: 'active', newStatus: 'revoked', reason: 'Storefront client registered' },
            { cookie, 'idempotency-key': `dev-storefront-client-operator-revoke-${operator.authBindingId}` },
          );
        }
        // Demo's gateway lets a workload subject act only for a company its binding registers.
        remote(
          workloadsScript(
            {
              schemaVersion: 1,
              tenants: [
                {
                  ownerPrincipalId: owner.principalId,
                  tenantId: storefront.tenantId,
                  workloads: [{ legalEntityId: storefront.legalEntityId, principalId, workloadKey: 'commerce.storefront-client' }],
                },
              ],
            },
            true,
          ),
        );
      }
      const existing = found[0]?.key;
      const issued =
        existing === null || existing === undefined
          ? await shellPost(origin, '/identity/api-keys/managed', { name: clientName, principalId, scope: 'tenant-managed' }, {
              cookie,
              'idempotency-key': `dev-storefront-client-key-${randomUUID()}`,
            })
          : await shellPost(
              origin,
              '/identity/api-keys/managed/rotate',
              { name: clientName, oldAuthBindingId: existing.authBindingId, principalId, reason: 'DEV storefront client credentials reissued', scope: 'tenant-managed' },
              { cookie, 'idempotency-key': `dev-storefront-client-rotate-${randomUUID()}` },
            );
      secret = secretOf(issued, clientName);
      log(`${storefront.service}: client key ${existing ? 'rotated' : 'issued'} (value withheld)`);
    }
    step.clientId = principalId;
    step.secrets =
      storefront.serviceId === undefined
        ? 'no DEV runtime: not stored'
        : {
            [idKey]: await storeSecret(store, storefront.serviceId, heldId, idKey, principalId),
            [secretKey]: await storeSecret(store, storefront.serviceId, heldSecret, secretKey, secret),
          };
    const token = await requestToken(origin, principalId, secret);
    step.token = token.status;
    if (token.status !== 200 || token.token === undefined) fail(`${clientName} client_credentials answered HTTP ${token.status}`);
    if (b2b) {
      // Inventory only: a human operator owns the proof key, relay bindings and sending policy.
      const appEntries = await store.list(config.services.app);
      const owners = single(appEntries, 'ONTOS_OWNER_SECRETS_JSON', 'app');
      let settings;
      try {
        settings = owners === undefined ? {} : JSON.parse(owners.content)['commerce-customer-context'] ?? {};
      } catch {
        fail('Invalid Commerce owner configuration');
      }
      for (const name of ['COMMERCE_INVITATION_PROOF_SEAL_KEY', 'ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS',
        'ONTOS_COMMERCE_INVITATION_COMPANY_NAMES', 'ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES']) {
        const value = settings[name] ?? single(appEntries, name, 'app')?.content;
        log(`${storefront.service}: ${name} ${typeof value === 'string' && value.trim() ? 'present (not verified)' : 'absent'}`);
      }
    }
    const prove = b2b ? proveB2b : relayFrom;
    step.registeredOrigin = await prove(origin, token.token, storefront.origin);
    step.unregisteredOrigin = await prove(origin, token.token, UNREGISTERED_ORIGIN);
    log(`${storefront.service}: token 200; ${storefront.origin} -> ${step.registeredOrigin.status}; ${UNREGISTERED_ORIGIN} -> ${step.unregisteredOrigin.status} ${step.unregisteredOrigin.code ?? ''}`);
  } finally {
    await fetch(`${origin}${SHELL_AUTH}/sign-out`, { body: '{}', headers: { 'content-type': 'application/json', cookie, origin }, method: 'POST' }).catch(() => undefined);
  }
  return step;
};

const main = async () => {
  const { values } = parseArgs({ options: { config: { type: 'string' }, only: { type: 'string' }, 'b2b-origin': { type: 'string' } } });
  if (values.config === undefined) fail('Usage: storefront-access.mjs --config DEV.json [--only storefront,shop,n1 | --only akros-b2b --b2b-origin https://host]');
  const config = await loadStableConfig(values.config);
  const bundle = readBundle(process.env.STABLE_BOOTSTRAP_JSON, config);
  const declared = bundle.spec.tenants.flatMap(({ storefronts }) => storefronts.map(({ service }) => service));
  for (const service of declared.filter((name) => !Object.hasOwn(config.services, name))) {
    process.stderr.write(`${service}: no DEV runtime; registered and proven, credentials not stored\n`);
  }
  const store = createSecretStore({ token: process.env.ZEROPS_TOKEN });
  const only = values.only === undefined || values.only === '' ? undefined : values.only.split(',');
  const log = (line) => process.stderr.write(`${line}\n`);
  const results = [];
  const storefronts = storefrontsOf(bundle, config);
  const selected = only?.length === 1 && only[0] === 'akros-b2b'
    ? [akrosB2b(storefronts.find(({ service }) => service === 'storefront') ?? fail('Missing AKROS storefront'), values['b2b-origin'])]
    : storefronts.filter(({ service }) => only === undefined || only.includes(service));
  if (selected.length === 0) fail('No storefront selected');
  for (const storefront of selected) {
    try {
      results.push(await ensureStorefrontAccess({ config, log, storefront, store }));
    } catch (error) {
      // The step summary is not available through the Actions logs API. Only publish known, value-free diagnostics.
      if (/^POST \/shell-super-app-api\/auth\/identity\/[a-z/-]+ answered HTTP \d{3} \([A-Za-z]+\)$/u.test(error.message)) {
        log(`${storefront.service}: ${error.message}`);
      }
      results.push({ error: error.message, service: storefront.service, storefrontAppId: storefront.storefrontAppId });
    }
  }
  process.stdout.write(`${JSON.stringify({ results }, null, 2)}\n`);
  const proven = (result) =>
    result.token === 200 &&
    result.registeredOrigin?.status === 200 &&
    result.unregisteredOrigin?.status === 403 &&
    (result.service === 'akros-b2b' ? result.registeredOrigin.active && result.unregisteredOrigin.code === 'ORIGIN_NOT_ALLOWED' :
      result.registeredOrigin.ownerStatus === '200' && result.registeredOrigin.allowOrigin === result.origin && result.unregisteredOrigin.allowOrigin === null);
  if (!results.every(proven)) process.exitCode = 1;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
