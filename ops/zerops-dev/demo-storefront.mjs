#!/usr/bin/env node
// DEV-only setup of the OntOS Demo tenant (ontos-demo) for the Commerce search proof, run by zerops-dev.yml over the
// project VPN. Its owner (demo-owner, from DEV_EXTRA_ACCOUNTS_JSON) does everything through the governed paths:
//
//   node ops/zerops-dev/demo-storefront.mjs modules --config DEV.json --modules key,key,… [--recipient-file PUBLIC.pem --output FILE]
//     activates the modules tenant-wide (activate-tenant-modules.mts on the app container: plan, then apply). With
//     commerce.search it issues or rotates the Search projection integration key; with --recipient-file it writes that
//     key to FILE encrypted to the recipient's RSA public key ({apiKey}: the DEV proof's --projection-key once
//     unsealed), else the key never leaves the run.
//   node ops/zerops-dev/demo-storefront.mjs storefront-client --config DEV.json --recipient-file PUBLIC.pem --output FILE
//     registers the ACTIVE B2C Storefront application and its Czech market, creates the Storefront Client service
//     Principal, registers it (pnpm storefront:client register on the app container: Registry Action as demo-owner, Core
//     workload bindings over the administrative database identity), issues or rotates its managed key, proves
//     client_credentials, and writes the client credentials to FILE encrypted to the recipient's RSA public key.
//   node ops/zerops-dev/demo-storefront.mjs open-sealed --key PRIVATE.pem --input SEALED.json --output FILE
//     on the operator's machine: it writes the unsealed client file once, mode 0600, and never overwrites one.
//   node ops/zerops-dev/demo-storefront.mjs address-reader --config DEV.json [--apply]
//     only while the app's owner secrets lack Commerce Search's ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS (#2244):
//     the address reader service Principal, its commerce.storefront-registry.address-reader workload for the selling
//     company (register-stage-workloads.mts), the Registry SEARCH reader grant on the Demo storefront
//     (manage-storefront-reader), its managed key, and the key merged into the app's owner secrets. Once the key is
//     stored the app is restarted and the run waits until the Shell answers again. A stored value is never replaced;
//     without --apply it only reads.
//
// Workflow logs are public: no password, key or secret is printed, and the credentials leave the runner only sealed.
import { constants, createCipheriv, createDecipheriv, createHash, privateDecrypt, publicEncrypt, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { makeShellIdentityClient } from '../zerops-stable/bootstrap.mjs';
import { loadStableConfig } from '../zerops-stable/config.mjs';
import {
  EXTRA_ACCOUNTS_KIND,
  REMOTE_PREAMBLE,
  modulesScript,
  readOwnerSecrets,
  runRemote,
  waitForShell,
  workloadsScript,
} from '../zerops-stable/gha-bootstrap.mjs';
import { assertProjectServices, createZeropsClient } from '../zerops-stable/maintenance.mjs';
import { createSecretStore } from '../zerops-stable/secret-store.mjs';
import { applySecrets } from '../zerops-stable/secrets.mjs';

const APP_ROOT = fileURLToPath(new URL('../../app/', import.meta.url));
export const DEMO_TENANT_ID = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
export const DEMO_TENANT_SLUG = 'ontos-demo';
/** The storefront the search proof publishes on and searches through. */
export const DEMO_STOREFRONT_APP_ID = 'ontos-demo-search';
export const REFERENCE_STOREFRONT_APP_ID = 'ontos-demo-reference';
export const DEMO_MARKET_CODE = 'ONTOSDEMO-CZ';
/** The Storefront Client service Principal, found again by this display name. */
export const DEMO_CLIENT_NAME = 'ontos-demo-search-client';
/** The service Principal Commerce Search reads the Demo storefront's addresses with, found again by this display name. */
export const DEMO_ADDRESS_READER_NAME = 'ontos-demo-search-address-reader';
export const ADDRESS_READER_WORKLOAD = 'commerce.storefront-registry.address-reader';
/** Commerce Search's address reader keys, one per Tenant (commerce-search storefront-addresses/consumer-configuration.ts). */
export const ADDRESS_CONSUMER_CREDENTIALS = 'ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS';
const SEARCH_OWNER = 'commerce-search';
/** The integration Principal that requests Commerce Search's projection work, found again by this display name. */
export const DEMO_PROJECTION_NAME = 'ontos-demo-search-projection';
export const DISCOVERY_PROJECTION_WORKLOAD = 'commerce.search.discovery-projection';
const DISCOVERY_PROJECTION_WORKER = 'commerce.search.run-search-projection-work';
const DISCOVERY_BUILD_WORKLOADS = [
  DISCOVERY_PROJECTION_WORKLOAD,
  'commerce.assortment.discovery-build-facts',
  'commerce.customer-context.discovery-build-facts',
];

// Redrive only the two search workers used by the Demo proof, after verifying the discovery authority.
const redriveSearchScript = (tenantId) => [
  ...REMOTE_PREAMBLE,
  'export ONTOS_DATABASE_POOL_SHARED=false',
  `node scripts/outbox-dead-delivery.mts list --tenant-id ${quoted(tenantId)} > "$private/dead.txt" || { echo 'Could not list dead Demo Outbox deliveries' >&2; exit 1; }`,
  `awk -v projection=${quoted(DISCOVERY_PROJECTION_WORKER)} '$1 == "--tenant-id" && $3 == "--message-id" && $5 == "--worker-key" && ($6 == projection || $6 == "projects.core.refresh-search") { print $4, $6 }' "$private/dead.txt" > "$private/search.txt"`,
  'while read -r message worker; do',
  `  node scripts/outbox-dead-delivery.mts redrive --tenant-id ${quoted(tenantId)} --message-id "$message" --worker-key "$worker" --operator 'DEV Commerce Search setup' --reason 'Reprocess search work from the OntOS Demo proof after scope and workload reconciliation'`,
  'done < "$private/search.txt"',
].join('\n');
const releaseProjectRefreshScript = (tenantId, messageIds) => [
  ...REMOTE_PREAMBLE,
  'export ONTOS_DATABASE_POOL_SHARED=false',
  ...messageIds.map((id) =>
    `node scripts/outbox-dead-delivery.mts release --tenant-id ${quoted(tenantId)} --message-id ${quoted(id)} --worker-key projects.core.refresh-search --operator 'DEV Commerce Search setup (operator-approved)' --reason 'Release obsolete proof refresh after repeated dead deliveries; verify a fresh refresh with the corrected worker'`,
  ),
].join('\n');

/**
 * Releases one dead Product title projection rebuild: a rebuild that died on a delegation refusal of the running release
 * blocks every later release at the app host's dead-Outbox gate, while the release that corrects the refusal can
 * rebuild the derived projection again. Only that worker's delivery is released, through the audited CLI.
 */
const TITLE_REBUILD_WORKER = 'commerce.search.rebuild-product-title-projection-worker';
const releaseTitleRebuildScript = (tenantId, messageId) => [
  ...REMOTE_PREAMBLE,
  'export ONTOS_DATABASE_POOL_SHARED=false',
  `node scripts/outbox-dead-delivery.mts release --tenant-id ${quoted(tenantId)} --message-id ${quoted(messageId)} --worker-key ${TITLE_REBUILD_WORKER} --operator 'DEV storefront cutover (dead-Outbox gate)' --reason 'Release a title projection rebuild that died on a delegation refusal; the corrected release rebuilds the derived projection'`,
].join('\n');

/** The storefront language the projection is built for and searched in. */
export const DEMO_SEARCH_LANGUAGE = 'cs';
const SHELL_AUTH = '/shell-super-app-api/auth';
const REASON = 'DEV search proof storefront (ontos-demo)';

const fail = (message) => {
  throw new Error(message);
};
const quoted = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
const base64 = (text) => Buffer.from(text, 'utf8').toString('base64');

/** The Demo tenant and its owner from DEV_EXTRA_ACCOUNTS_JSON. Errors name fields, never values. */
export const demoTenant = (text) => {
  let extra;
  try {
    extra = JSON.parse(text ?? '');
  } catch {
    return fail('DEV_EXTRA_ACCOUNTS_JSON is not JSON');
  }
  if (extra?.kind !== EXTRA_ACCOUNTS_KIND) fail(`DEV_EXTRA_ACCOUNTS_JSON must be of kind ${EXTRA_ACCOUNTS_KIND}`);
  const tenant = (extra.tenants ?? []).find(({ slug }) => slug === DEMO_TENANT_SLUG);
  if (tenant === undefined) fail(`DEV_EXTRA_ACCOUNTS_JSON has no tenant ${DEMO_TENANT_SLUG}`);
  const owner = tenant.accounts?.find(({ grants }) => grants?.owner === true);
  if (owner === undefined) fail(`${DEMO_TENANT_SLUG} has no owner account`);
  return {
    legalEntityId: tenant.legalEntity.legalEntityId,
    owner: { email: owner.email, password: owner.password, principalId: owner.principalId },
    tenantId: tenant.tenantId,
  };
};

/** A name-derived UUID (v8 layout), so a rerun names the same market and association. */
export const demoId = (tenantId, key) => {
  const hex = createHash('sha256').update(`ontos.dev.demo-storefront:${tenantId}:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/**
 * Runs in the app workspace over the public Shell, as the owner, with governed reads and Actions only: the ACTIVE
 * Storefront application, its Czech market and their association. Each step reads first and writes only what is
 * missing. stdin: the input with the password; stdout: one JSON line with the application and market ids.
 */
export const STOREFRONT_LAUNCHER = `
import { Cause, DateTime, Duration, Effect, Exit, Redacted, Schedule, Schema } from 'effect';
import { Cookies, FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { connectSeedClient, DemoSeedError } from './scripts/demo/seed-client.mts';
import { AssociateStorefrontPayloadSchema, CreateMarketPayloadSchema, CreateMarketResultSchema, StorefrontAssociationResultSchema } from './verticals/commerce-market-catalog/shared/action-contracts.ts';
import { CurrentMarketCatalogRequestSchema, CurrentMarketCatalogResponseSchema } from './verticals/commerce-market-catalog/shared/apis/current-market-catalog.ts';
import { RegisterStorefrontApplicationPayloadSchema, RegisterStorefrontApplicationResultSchema } from './verticals/storefront-registry/shared/actions/register-storefront-application.ts';
import { StorefrontApplicationsRequestSchema, StorefrontApplicationsResponseSchema } from './verticals/storefront-registry/shared/apis/storefront-applications.ts';
import { randomUUID } from 'node:crypto';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const enc = Schema.toEncoded;
const effectiveFrom = '2026-01-01T00:00:00.000Z';
const channel = input.channel;
const provenance = { kind: 'CONFIGURATION_ACTION', reference: input.storefrontAppId + ':v1' };
const sellerRef = { moduleId: 'core.identity', resourceId: input.legalEntityId, resourceType: 'core.identity.legal-entity', tenantId: input.tenantId };
const marketRef = { moduleId: 'commerce.market-catalog', resourceId: input.marketId, resourceType: 'commerce.market-catalog.market', tenantId: input.tenantId };
const demoId = ${demoId};
import { createHash } from 'node:crypto';
const openReferenceTenant = (checkpoint) => Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const origin = input.shellUrl;
  let cookies = Cookies.empty;
  const send = (request) => Effect.gen(function* () {
    const response = yield* http.execute(request.pipe(HttpClientRequest.setHeaders({
      origin, cookie: Cookies.toCookieHeader(cookies), 'x-correlation-id': randomUUID(),
    }))).pipe(Effect.timeout('30 seconds'), Effect.flatMap(HttpClientResponse.filterStatusOk));
    cookies = Cookies.merge(cookies, response.cookies);
    return response;
  });
  const shell = (route, body) => {
    const url = origin + '/shell-super-app-api' + route;
    return body === undefined ? send(HttpClientRequest.get(url)) :
      HttpClientRequest.bodyJson(HttpClientRequest.post(url), body).pipe(Effect.flatMap(send));
  };
  yield* shell('/auth/sign-in', { email: input.email, password: input.password });
  yield* Effect.addFinalizer(() => shell('/auth/sign-out', {}).pipe(Effect.ignore));
  yield* shell('/auth/tenant/switch', { tenantId: input.tenantId });
  yield* shell('/auth/legal-entity/switch', { legalEntityId: input.legalEntityId });
  const { compositionRevision } = yield* shell('/shell/composition').pipe(Effect.flatMap(
    HttpClientResponse.schemaBodyJson(Schema.Struct({ compositionRevision: Schema.String, state: Schema.Literal('available') }))));
  yield* shell('/auth/context/tenant', {});
  yield* shell('/auth/session').pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({
    state: Schema.Literal('tenant_authenticated'), identity: Schema.Struct({ tenantId: Schema.Literal(input.tenantId),
      principalId: Schema.Literal(input.ownerPrincipalId), email: Schema.Literal(input.email), impersonating: Schema.optionalKey(Schema.Never) }),
  }))));
  const call = (audience, route, schema, payload, output, write) => Effect.gen(function* () {
    const assertion = yield* shell('/auth/gateway-context', { audience, compositionRevision }).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({
        apiBaseUrl: Schema.String, token: Schema.Redacted(Schema.String), compositionRevision: Schema.String,
      }))));
    const url = new URL(assertion.apiBaseUrl, origin);
    if (!assertion.apiBaseUrl.startsWith('/') || url.origin !== origin || url.search || url.hash) {
      return yield* new DemoSeedError({ reason: 'Unexpected tenant owner API origin' });
    }
    const key = write ? yield* checkpoint(audience, route, yield* Schema.encodeEffect(Schema.fromJsonString(schema))(payload)) : undefined;
    const request = yield* HttpClientRequest.schemaBodyJson(schema)(HttpClientRequest.post(origin + assertion.apiBaseUrl + route, {
      headers: { origin, 'x-correlation-id': randomUUID(), authorization: 'Bearer ' + Redacted.value(assertion.token), 'idempotency-key': key,
        'x-ontos-composition-revision': assertion.compositionRevision },
    }), payload);
    return yield* http.execute(request).pipe(Effect.timeout('30 seconds'), Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(output)));
  });
  const explain = (question) => shell('/shell/access/explain', question).pipe(
    Effect.flatMap(response => response.status === 200 ? response.json : Effect.fail(new DemoSeedError({ reason: 'Unexpected Explain response' }))));
  return { call, explain };
});
const program = Effect.gen(function* () {
  const publication = input.referenceSite ? yield* Effect.promise(() => import('./scripts/demo/reference-publication.mts')) : undefined;
  const checkpoint = input.businessSite
    ? (audience, route, payload) => Effect.succeed(demoId(input.tenantId, JSON.stringify([input.storefrontAppId, input.legalEntityId, audience, route, payload])))
    : publication?.referenceCheckpoint(input, demoId);
  const company = yield* Effect.acquireRelease(
    connectSeedClient({ legalEntityId: input.legalEntityId, shellUrl: input.shellUrl, tenantId: input.tenantId }, input.email, Redacted.make(input.password),
      checkpoint),
    (session) => session.signOut.pipe(Effect.ignore),
  );
  const tenant = checkpoint && (yield* openReferenceTenant(checkpoint));
  if (input.businessSite) {
    const { provisionBusinessStorefront } = yield* Effect.promise(() => import('./scripts/demo/business-storefront.mts'));
    return yield* provisionBusinessStorefront(company, tenant);
  }
  const client = tenant ? { ...company, call: publication.referenceCall(company.call, tenant.call) } : company;
  const now = () => DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const applications = () => now().pipe(Effect.flatMap((at) => client.call('storefront-registry', '/reads/storefront-applications', enc(StorefrontApplicationsRequestSchema), { at }, enc(StorefrontApplicationsResponseSchema))));
  const catalog = () => now().pipe(Effect.flatMap((at) => client.call('commerce-market-catalog', '/reads/current-market-catalog', enc(CurrentMarketCatalogRequestSchema), { at }, enc(CurrentMarketCatalogResponseSchema))));
  const report = [];
  if (publication) return yield* publication.publishReference({ ...input, password: Redacted.make(input.password) }, client, applications, catalog, tenant.explain);
  if (input.inspectOnly) return { registry: yield* applications(), catalog: yield* catalog() };
  if (!(yield* applications()).applications.some(({ storefrontAppId }) => storefrontAppId === input.storefrontAppId)) {
    report.push('registered ' + input.storefrontAppId);
    yield* client.call('storefront-registry', '/storefront-registry/actions/register-storefront-application', enc(RegisterStorefrontApplicationPayloadSchema), {
      allowedChannels: [channel], allowedOrigins: input.origin ? [input.origin] : [], effectiveInterval: { effectiveFrom }, lifecycle: 'ACTIVE', reason: input.reason, storefrontAppId: input.storefrontAppId,
    }, enc(RegisterStorefrontApplicationResultSchema), true);
  }
  const application = (yield* applications()).applications.find(({ storefrontAppId }) => storefrontAppId === input.storefrontAppId);
  if (application === undefined || application.lifecycle !== 'ACTIVE' || !application.allowedChannels.includes(channel) || (input.origin && (application.allowedOrigins.join() !== input.origin || application.allowedChannels.length !== 1))) {
    return yield* new DemoSeedError({ reason: input.storefrontAppId + ' is not an ACTIVE ' + channel + ' application with its own origin' });
  }
  let markets = yield* catalog();
  if (!markets.markets.some(({ marketRef: ref }) => ref.resourceId === input.marketId)) {
    report.push('created market ' + input.marketCode);
    yield* client.call('commerce-market-catalog', '/commerce-market-catalog/actions/create-market', enc(CreateMarketPayloadSchema), {
      channels: [channel], effectivePeriod: { startsAt: effectiveFrom }, jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }], lifecycle: 'ACTIVE',
      marketCode: input.marketCode, marketId: input.marketId, purpose: input.purpose ?? 'Vyhledávání v e-shopu OntOS Demo', reason: input.reason,
      sellingLegalEntityRef: sellerRef, supportedLocales: ['cs'],
    }, enc(CreateMarketResultSchema), true);
    markets = yield* catalog();
  }
  const definition = markets.markets.find(({ marketRef: ref }) => ref.resourceId === input.marketId);
  if (definition === undefined || definition.marketCode !== input.marketCode || definition.lifecycle !== 'ACTIVE' || definition.sellingLegalEntityRef.resourceId !== input.legalEntityId || !definition.channels.includes(channel) || definition.supportedLocales[0] !== 'cs') return yield* new DemoSeedError({ reason: 'market ' + input.marketCode + ' is not current' });
  const associated = (view) => view.associations.some((entry) => entry.marketRef.resourceId === input.marketId && entry.storefrontRef.appId === input.storefrontAppId && entry.channel === channel && entry.sellingLegalEntityRef.resourceId === input.legalEntityId);
  if (!associated(markets)) {
    report.push('associated ' + input.marketCode + ' with ' + input.storefrontAppId);
    // A new Market joins its company scope through the containment worker; the association waits for it.
    yield* client.call('commerce-market-catalog', '/commerce-market-catalog/actions/associate-storefront', enc(AssociateStorefrontPayloadSchema), {
      associationId: input.associationId, channel, effectivePeriod: { startsAt: effectiveFrom },
      expectedMarketDefinitionRevisionRef: definition.definitionRevisionRef, marketRef, provenance,
      reason: input.reason, sellingLegalEntityRef: sellerRef,
      storefrontRef: { appId: input.storefrontAppId, tenantId: input.tenantId },
    }, enc(StorefrontAssociationResultSchema), true).pipe(
      Effect.retry({ schedule: Schedule.spaced(Duration.seconds(3)), times: 40, while: (failure) => Schema.is(DemoSeedError)(failure) && / HTTP 403 /u.test(failure.reason) }),
    );
  }
  if (!associated(yield* catalog())) return yield* new DemoSeedError({ reason: 'No active ' + channel + ' association for ' + input.marketCode });
  if (channel === 'B2B') {
    const { RecordsRequestSchema, RecordsResponseSchema } = yield* Effect.promise(() => import('./verticals/merchandise/shared/apis/records.ts'));
    const { ManageMarketsPayloadSchema, ManageMarketsResultSchema } = yield* Effect.promise(() => import('./verticals/merchandise/shared/actions/manage-markets.ts'));
    const records = () => client.call('merchandise', '/reads/records', enc(RecordsRequestSchema), { view: { limit: 0, markets: true, summary: true } }, enc(RecordsResponseSchema));
    const offer = (view) => view.markets?.find((item) => item.marketId === input.marketId);
    const before = yield* records();
    if (!offer(before)) {
      const command = {
        _tag: 'ConfigureMarket', currency: 'CZK', exchangeRate: '1', expectedRevision: 0,
        marketCode: input.marketCode, marketId: input.marketId, offerMode: 'WHOLE_CATALOGUE', roundingMinor: 1,
      };
      yield* client.call('merchandise', '/merchandise/actions/manage-markets', enc(ManageMarketsPayloadSchema), { command, expectedRevision: before.revision }, enc(ManageMarketsResultSchema), true);
      report.push('configured CZK offer');
    }
    const current = offer(yield* records());
    if (current?.currency !== 'CZK' || current.marketCode !== input.marketCode) return yield* new DemoSeedError({ reason: 'Expected a CZK offer for ' + input.marketCode });
  }
  return { marketId: input.marketId, report, storefrontApplicationId: application.storefrontApplicationRef.resourceId };
});
let scoped = Effect.scoped(program);
if (input.referenceSite) {
  const { RecorderLive } = await import('./scripts/search-local/recorder.mts');
  const { NodeCrypto } = await import('@effect/platform-node');
  scoped = scoped.pipe(Effect.provide(RecorderLive), Effect.provide(NodeCrypto.layer));
}
const exit = await Effect.runPromiseExit(scoped.pipe(Effect.provide(FetchHttpClient.layer)));
if (Exit.isSuccess(exit)) {
  process.stdout.write(JSON.stringify(exit.value) + '\\n');
} else {
  const failure = Cause.squash(exit.cause);
  process.stderr.write((Schema.is(DemoSeedError)(failure) ? failure.reason : 'the storefront step failed (' + (failure?._tag ?? 'unknown') + ')') + '\\n');
  process.exitCode = 1;
}
`;

export const runStorefrontLauncher = (input) => {
  const result = spawnSync(process.execPath, ['--input-type=module', '--no-warnings', '-e', STOREFRONT_LAUNCHER], {
    cwd: APP_ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    input: JSON.stringify(input),
    stdio: ['pipe', 'pipe', input.inspectOnly || input.referenceSite || input.businessSite ? 'pipe' : 2],
  });
  if (result.error || result.status !== 0) fail(`the storefront ${input.storefrontAppId} could not be registered`);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
};

/** Called only after the reference client has verified DEV, --apply and the shop service. */
export const setupReferenceSite = ({ demo, shell, shop, readerPrincipalId }, launch = runStorefrontLauncher) => {
  const { tenantId, legalEntityId, owner } = demo;
  if (shell !== 'https://ontos.web-revolution.cz' || shop !== 'https://ontos-shop.web-revolution.cz' ||
      tenantId !== DEMO_TENANT_ID || owner.email !== 'demo-owner@ontos.web-revolution.cz') {
    fail('Expected the DEV Demo reference shop and owner');
  }
  const principal = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
  if (legalEntityId !== '6c182746-49ca-4074-93f5-3bdfa4d6139b' || !principal.test(owner.principalId) ||
      !principal.test(readerPrincipalId) || owner.principalId.toLowerCase() === readerPrincipalId.toLowerCase()) {
    fail('Expected the Demo selling company and approved address reader');
  }
  const mapping = JSON.parse(readFileSync(new URL('./demo-availability.json', import.meta.url), 'utf8'));
  if (mapping.tenantId !== DEMO_TENANT_ID || typeof mapping.customerConfigurationId !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(mapping.customerConfigurationId)) {
    fail('Expected the Demo tenant availability configuration');
  }
  return launch({
    referenceSite: true, ownerPrincipalId: owner.principalId, customerConfigurationId: mapping.customerConfigurationId, readerPrincipalId, shellUrl: shell, tenantId, legalEntityId, email: owner.email, password: owner.password,
    storefrontAppId: REFERENCE_STOREFRONT_APP_ID, marketCode: DEMO_MARKET_CODE,
    marketId: demoId(tenantId, `market:${DEMO_MARKET_CODE}`),
    associationId: demoId(tenantId, `association:${DEMO_MARKET_CODE}:${REFERENCE_STOREFRONT_APP_ID}`),
    productKey: demoId(tenantId, `product:${REFERENCE_STOREFRONT_APP_ID}:/cs/cs-product/reference`),
    homepageKey: demoId(tenantId, `homepage:${REFERENCE_STOREFRONT_APP_ID}:/cs`),
  });
};

/** The client's Registry binding and Core workloads, as demo-owner with a short-lived key of its own. */
export const registerClientScript = ({ legalEntityId, operatorKey, principalId, storefrontAppId, tenantId }) =>
  [
    ...REMOTE_PREAMBLE,
    `ONTOS_OPERATOR_API_KEY="$(base64 -d <<'OPERATOR_KEY'
${base64(operatorKey)}
OPERATOR_KEY
)"`,
    'export ONTOS_OPERATOR_API_KEY',
    // A finite command owns its pools, as the app host runs its one-shot children (finiteProcessEnvironment); the
    // container's shared-pool setting needs a registry only the long-running hosts install.
    'export ONTOS_DATABASE_POOL_SHARED=false',
    // The app host's public port on loopback: the Shell, without a round trip through the balancer.
    `node scripts/storefront-client.mts register --shell-origin http://127.0.0.1:3000 --tenant-id ${tenantId} ` +
      `--principal-id ${principalId} --storefront-app-id ${quoted(storefrontAppId)} --legal-entity-id ${legalEntityId} ` +
      `--reason ${quoted(REASON)}`,
  ].join('\n');

/** The Shell's identity routes the bootstrap client does not cover; secrets never reach an error. */
export const shellPost = async (origin, route, body, headers) => {
  const response = await fetch(`${origin}${SHELL_AUTH}${route}`, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin, 'x-correlation-id': randomUUID(), ...headers },
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status !== 200) fail(`POST ${SHELL_AUTH}${route} answered HTTP ${response.status}`);
  return response.json();
};

const secretOf = (issued, what) =>
  typeof issued.secret === 'string' && issued.secret.length > 0 ? issued.secret : fail(`no secret was issued for ${what}`);

/** client_credentials at the Shell's token endpoint; answers the status and, on success, the token lifetime only. */
export const proveClientCredentials = async (origin, clientId, secret) => {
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
  return { expiresIn: body.expires_in, status: response.status, tokenType: body.token_type };
};

/** AES-256-GCM over the document, its key wrapped with RSA-OAEP (SHA-256) for the recipient. Only ciphertext leaves. */
export const sealFor = (publicKeyPem, document) => {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(document), 'utf8'), cipher.final()]);
  const wrapped = publicEncrypt({ key: publicKeyPem, oaepHash: 'sha256', padding: constants.RSA_PKCS1_OAEP_PADDING }, key);
  return {
    alg: 'RSA-OAEP-256+A256GCM',
    data: data.toString('base64'),
    iv: iv.toString('base64'),
    key: wrapped.toString('base64'),
    kind: 'ontos.dev.sealed',
    tag: cipher.getAuthTag().toString('base64'),
  };
};

/** The inverse of sealFor with the recipient's private key: the sealed document, or a refusal for anything else. */
export const openSealed = (privateKeyPem, sealed) => {
  if (sealed?.kind !== 'ontos.dev.sealed' || sealed.alg !== 'RSA-OAEP-256+A256GCM') fail('the input is not a sealed DEV document');
  const key = privateDecrypt({ key: privateKeyPem, oaepHash: 'sha256', padding: constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(sealed.key, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8'));
};

/**
 * The Search projection integration key, sealed to the operator who asked for it (the DEV proof's --projection-key
 * once unsealed). Written as soon as the key is issued, so a later failed step still delivers the rotated key.
 */
export const writeSealedProjectionKey = ({ output, recipient }, apiKey) =>
  writeFileSync(output, `${JSON.stringify(sealFor(recipient, { apiKey }))}\n`, { mode: 0o600 });

export const storefrontClient = async ({ config, demo, log, output, recipient, remote = runRemote }) => {
  const origin = config.origins.shell;
  const marketId = demoId(demo.tenantId, `market:${DEMO_MARKET_CODE}`);
  const storefront = runStorefrontLauncher({
    channel: 'B2C',
    associationId: demoId(demo.tenantId, `association:${DEMO_MARKET_CODE}:${DEMO_STOREFRONT_APP_ID}`),
    email: demo.owner.email,
    legalEntityId: demo.legalEntityId,
    marketCode: DEMO_MARKET_CODE,
    marketId,
    password: demo.owner.password,
    reason: REASON,
    shellUrl: origin,
    storefrontAppId: DEMO_STOREFRONT_APP_ID,
    tenantId: demo.tenantId,
  });
  log(`storefront ${DEMO_STOREFRONT_APP_ID} ${storefront.storefrontApplicationId}, market ${marketId}: ${storefront.report.join('; ') || 'unchanged'}`);
  const shell = makeShellIdentityClient({ origin });
  const cookie = await shell.signIn(demo.owner.email, demo.owner.password);
  const found = (await shell.listManaged(cookie)).filter(({ displayName }) => displayName === DEMO_CLIENT_NAME);
  if (found.length > 1) fail(`${DEMO_TENANT_SLUG} has ${found.length} principals named ${DEMO_CLIENT_NAME}`);
  if (found[0] !== undefined && (found[0].kind !== 'service' || found[0].principalStatus !== 'active')) {
    fail(`${DEMO_CLIENT_NAME} is not an active service principal`);
  }
  const principalId =
    found[0]?.principalId ??
    (await shell.createServicePrincipal(cookie, DEMO_CLIENT_NAME, `dev-demo-storefront-client-${demo.tenantId}`));
  log(`client principal ${principalId}${found[0] === undefined ? ' (created)' : ''}`);
  // Registered before any key exists (a key issued first would make the Principal unfit to become a client).
  const operator = await shellPost(origin, '/identity/api-keys/self', { name: 'storefront-client-op' }, {
    cookie,
    'idempotency-key': `dev-storefront-client-operator-${randomUUID()}`,
  });
  try {
    remote(
      registerClientScript({
        legalEntityId: demo.legalEntityId,
        operatorKey: secretOf(operator, 'the operator'),
        principalId,
        storefrontAppId: DEMO_STOREFRONT_APP_ID,
        tenantId: demo.tenantId,
      }),
    );
  } finally {
    await shellPost(
      origin,
      '/identity/api-keys/self/status',
      { authBindingId: operator.authBindingId, expectedStatus: 'active', newStatus: 'revoked', reason: 'Storefront client registered' },
      { cookie, 'idempotency-key': `dev-storefront-client-operator-revoke-${operator.authBindingId}` },
    );
    log('operator key revoked');
  }
  // Demo's gateway lets a workload subject act only for a company its binding registers (register-stage-workloads.mts),
  // which the command above does not write: the storefront workload is registered for the selling company here.
  remote(
    workloadsScript(
      {
        schemaVersion: 1,
        tenants: [
          {
            ownerPrincipalId: demo.owner.principalId,
            tenantId: demo.tenantId,
            workloads: [{ legalEntityId: demo.legalEntityId, principalId, workloadKey: 'commerce.storefront-client' }],
          },
        ],
      },
      true,
    ),
  );
  log('storefront workload registered for the selling company');
  // The secret cannot be read back, so a rerun rotates: the earlier secret is refused from this moment.
  const existing = found[0]?.key;
  const issued =
    existing === null || existing === undefined
      ? await shellPost(origin, '/identity/api-keys/managed', { name: DEMO_CLIENT_NAME, principalId, scope: 'tenant-managed' }, {
          cookie,
          'idempotency-key': `dev-storefront-client-key-${randomUUID()}`,
        })
      : await shellPost(
          origin,
          '/identity/api-keys/managed/rotate',
          { name: DEMO_CLIENT_NAME, oldAuthBindingId: existing.authBindingId, principalId, reason: 'DEV search proof credentials reissued', scope: 'tenant-managed' },
          { cookie, 'idempotency-key': `dev-storefront-client-rotate-${randomUUID()}` },
        );
  const secret = secretOf(issued, DEMO_CLIENT_NAME);
  log(`client key ${existing ? 'rotated' : 'issued'} (value withheld; cleanupPending ${String(issued.cleanupPending)})`);
  await fetch(`${origin}${SHELL_AUTH}/sign-out`, { body: '{}', headers: { 'content-type': 'application/json', cookie, origin }, method: 'POST' }).catch(() => undefined);
  const proof = await proveClientCredentials(origin, principalId, secret);
  log(`client_credentials: HTTP ${proof.status} ${proof.tokenType ?? ''} expires_in ${proof.expiresIn ?? '-'}`);
  writeFileSync(
    output,
    `${JSON.stringify(
      sealFor(recipient, {
        clientId: principalId,
        marketId,
        secret,
        sellingLegalEntityId: demo.legalEntityId,
        storefrontAppId: DEMO_STOREFRONT_APP_ID,
        storefrontApplicationId: storefront.storefrontApplicationId,
      }),
    )}\n`,
    { mode: 0o600 },
  );
  if (proof.status !== 200) fail(`the client's client_credentials request answered HTTP ${proof.status}`);
  return { clientId: principalId, marketId, storefrontAppId: DEMO_STOREFRONT_APP_ID, storefrontApplicationId: storefront.storefrontApplicationId, token: proof };
};

/**
 * Runs in the app workspace over the public Shell, as the owner: Commerce Search on the Demo storefront (the Tenant's
 * projection workload, the projection enrollment the integration Principal requests with its key, the activated
 * storefront configuration). stdin: the input with the password and the key; stdout: the step outcomes, then one JSON
 * line with the failed steps.
 */
export const SEARCH_LAUNCHER = `
import { Cause, Effect, Exit, Option, Redacted } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { NodeCrypto } from '@effect/platform-node';
import { RecorderLive, allOutcomes } from './scripts/search-local/recorder.mts';
import { signIn } from './scripts/search-local/session.mts';
import { enableStorefrontSearch } from './scripts/search-local/storefront-setup.mts';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const program = Effect.gen(function* () {
  const session = yield* signIn('storefront', input.shellUrl, { email: input.email, legalEntityId: input.legalEntityId, password: Redacted.make(input.password) });
  yield* enableStorefrontSearch(
    {
      clientPrincipalId: Option.none(), configurationAttempts: 30, languageTag: input.languageTag, legalEntityId: input.legalEntityId,
      market: Option.none(), products: [], projectionApiKey: Option.some(Redacted.make(input.apiKey)), runId: input.runId, session, worstCase: Option.none(),
    },
    { languageTag: input.languageTag, marketId: input.marketId, storefrontAppId: input.storefrontAppId },
  );
  return (yield* allOutcomes).filter(({ _tag }) => _tag !== 'Passed').map(({ _tag, step }) => _tag + ': ' + step);
});
const exit = await Effect.runPromiseExit(program.pipe(Effect.provide(RecorderLive), Effect.provide(FetchHttpClient.layer), Effect.provide(NodeCrypto.layer)));
if (Exit.isSuccess(exit)) {
  process.stdout.write(JSON.stringify({ failed: exit.value }) + '\\n');
  process.exitCode = exit.value.length === 0 ? 0 : 1;
} else {
  const failure = Cause.squash(exit.cause);
  process.stderr.write('the search step failed: ' + JSON.stringify(failure?.outcome ?? { _tag: failure?._tag ?? 'unknown' }) + '\\n');
  process.exitCode = 1;
}
`;

const runSearchLauncher = (input) => {
  const result = spawnSync(process.execPath, ['--input-type=module', '--no-warnings', '-e', SEARCH_LAUNCHER], {
    cwd: APP_ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    input: JSON.stringify(input),
    stdio: ['pipe', 'pipe', 2],
  });
  process.stderr.write(result.stdout ?? '');
  if (result.error || result.status !== 0) fail(`Commerce Search could not be enabled on ${input.storefrontAppId}`);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
};

/**
 * Commerce Search on the Demo storefront: the integration Principal bound to the discovery projection workload for the
 * selling company, its managed key (a rerun rotates it; it leaves this process only sealed to the `handoff`
 * recipient, when one is given), then the search steps.
 */
export const enableDemoSearch = async ({ config, demo, handoff, log, redrive = false, remote = runRemote, search = runSearchLauncher }) => {
  const origin = config.origins.shell;
  const shell = makeShellIdentityClient({ origin });
  const cookie = await shell.signIn(demo.owner.email, demo.owner.password);
  const found = (await shell.listManaged(cookie)).filter(({ displayName }) => displayName === DEMO_PROJECTION_NAME);
  if (found.length > 1) fail(`${DEMO_TENANT_SLUG} has ${found.length} principals named ${DEMO_PROJECTION_NAME}`);
  if (found[0] !== undefined && (found[0].kind !== 'integration' || found[0].principalStatus !== 'active')) {
    fail(`${DEMO_PROJECTION_NAME} is not an active integration principal`);
  }
  const principalId =
    found[0]?.principalId ??
    (
      await shellPost(origin, '/identity/principals', { displayName: DEMO_PROJECTION_NAME, kind: 'integration' }, {
        cookie,
        'idempotency-key': `dev-demo-search-projection-${demo.tenantId}`,
      })
    ).principalId;
  if (typeof principalId !== 'string') fail(`no principal was created for ${DEMO_PROJECTION_NAME}`);
  log(`projection principal ${principalId}${found[0] === undefined ? ' (created)' : ''}`);
  const system = await shellPost(
    origin,
    '/identity/system-workload-enrollments',
    { _tag: 'ENROLL', moduleKey: 'commerce.search', reason: REASON, workloadKey: DISCOVERY_PROJECTION_WORKER },
    { cookie, 'idempotency-key': `dev-demo-search-worker-${randomUUID()}` },
  );
  if (!['ENROLLED', 'ALREADY_ENROLLED'].includes(system._tag) || typeof system.principalId !== 'string') {
    fail('The Commerce Search system workload has no active principal');
  }

  remote(
    workloadsScript(
      {
        schemaVersion: 1,
        tenants: [
          {
            ownerPrincipalId: demo.owner.principalId,
            tenantId: demo.tenantId,
            workloads: [principalId, system.principalId].flatMap((holder) =>
              DISCOVERY_BUILD_WORKLOADS.map((workloadKey) => ({
                legalEntityId: demo.legalEntityId,
                principalId: holder,
                workloadKey,
              })),
            ),
          },
        ],
      },
      true,
    ),
  );
  log(`Discovery build workloads verified for the integration and system principals`);
  if (redrive) remote(redriveSearchScript(demo.tenantId));
  const existing = found[0]?.key;
  const issued =
    existing === null || existing === undefined
      ? await shellPost(origin, '/identity/api-keys/managed', { name: DEMO_PROJECTION_NAME, principalId, scope: 'tenant-managed' }, {
          cookie,
          'idempotency-key': `dev-demo-search-projection-key-${randomUUID()}`,
        })
      : await shellPost(
          origin,
          '/identity/api-keys/managed/rotate',
          { name: DEMO_PROJECTION_NAME, oldAuthBindingId: existing.authBindingId, principalId, reason: 'DEV search projection key reissued', scope: 'tenant-managed' },
          { cookie, 'idempotency-key': `dev-demo-search-projection-rotate-${randomUUID()}` },
        );
  const apiKey = secretOf(issued, DEMO_PROJECTION_NAME);
  log(`projection key ${existing ? 'rotated' : 'issued'} (value withheld)`);
  if (handoff !== undefined) {
    writeSealedProjectionKey(handoff, apiKey);
    log('projection key sealed for the recipient');
  }
  await fetch(`${origin}${SHELL_AUTH}/sign-out`, { body: '{}', headers: { 'content-type': 'application/json', cookie, origin }, method: 'POST' }).catch(() => undefined);
  const marketId = demoId(demo.tenantId, `market:${DEMO_MARKET_CODE}`);
  const answer = search({
    apiKey,
    email: demo.owner.email,
    languageTag: DEMO_SEARCH_LANGUAGE,
    legalEntityId: demo.legalEntityId,
    marketId,
    password: demo.owner.password,
    runId: `dev-demo-${randomUUID()}`,
    shellUrl: origin,
    storefrontAppId: DEMO_STOREFRONT_APP_ID,
  });
  return { failed: answer.failed, marketId, principalId, storefrontAppId: DEMO_STOREFRONT_APP_ID };
};

/**
 * Runs in the app workspace over the public Shell, as the owner: the Registry SEARCH reader grant of the Demo storefront
 * for the reader Principal (manage-storefront-reader, first revision). The idempotency key is derived from the reader,
 * so a rerun replays the recorded grant instead of a second one. stdin: the input with the password; stdout: one JSON
 * line with the grant's revision.
 */
export const ADDRESS_READER_LAUNCHER = `
import { Cause, DateTime, Effect, Exit, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { connectSeedClient, DemoSeedError } from './scripts/demo/seed-client.mts';
import { ManageStorefrontReaderPayloadSchema, ManageStorefrontReaderResultSchema } from './verticals/storefront-registry/shared/actions/manage-storefront-reader.ts';
import { StorefrontApplicationsRequestSchema, StorefrontApplicationsResponseSchema } from './verticals/storefront-registry/shared/apis/storefront-applications.ts';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const enc = Schema.toEncoded;
const program = Effect.gen(function* () {
  const client = yield* Effect.acquireRelease(
    connectSeedClient({ legalEntityId: input.legalEntityId, shellUrl: input.shellUrl, tenantId: input.tenantId }, input.email, Redacted.make(input.password), () => Effect.succeed(input.idempotencyKey)),
    (session) => session.signOut.pipe(Effect.ignore),
  );
  const at = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const { applications } = yield* client.call('storefront-registry', '/reads/storefront-applications', enc(StorefrontApplicationsRequestSchema), { at }, enc(StorefrontApplicationsResponseSchema));
  const application = applications.find(({ storefrontAppId }) => storefrontAppId === input.storefrontAppId);
  if (application === undefined) return yield* new DemoSeedError({ reason: input.storefrontAppId + ' is not registered' });
  const identity = { storefrontAppId: input.storefrontAppId, storefrontApplicationId: application.storefrontApplicationRef.resourceId, tenantId: input.tenantId };
  const granted = yield* client.call('storefront-registry', '/storefront-registry/actions/manage-storefront-reader', enc(ManageStorefrontReaderPayloadSchema), {
    application: identity, expectedRevision: 0, operation: 'GRANT', purpose: 'SEARCH', readerPrincipalId: input.readerPrincipalId, reason: input.reason,
  }, enc(ManageStorefrontReaderResultSchema), true);
  return { changed: granted.changed, revision: granted.revision, storefrontApplicationId: identity.storefrontApplicationId };
});
const exit = await Effect.runPromiseExit(program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)));
if (Exit.isSuccess(exit)) {
  process.stdout.write(JSON.stringify(exit.value) + '\\n');
} else {
  const failure = Cause.squash(exit.cause);
  process.stderr.write((Schema.is(DemoSeedError)(failure) ? failure.reason : 'the reader grant failed (' + (failure?._tag ?? 'unknown') + ')') + '\\n');
  process.exitCode = 1;
}
`;

const runAddressReaderLauncher = (input) => {
  const result = spawnSync(process.execPath, ['--input-type=module', '--no-warnings', '-e', ADDRESS_READER_LAUNCHER], {
    cwd: APP_ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    input: JSON.stringify(input),
    stdio: ['pipe', 'pipe', 2],
  });
  if (result.error || result.status !== 0) fail(`the address reader could not be granted on ${input.storefrontAppId}`);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
};

/**
 * Commerce Search's storefront address reader for the Demo tenant, only while the app's owner secrets lack
 * ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS: the service Principal, its address reader workload for the selling company,
 * the SEARCH reader grant on the Demo storefront and its managed key (a key left by an unfinished run is rotated, its
 * value was never stored). The key goes straight into the owner secrets; no value is printed. Once the key is stored the
 * app is restarted and the run waits until the Shell answers again, so the app serves with the new key.
 */
export const addressReader = async ({ resume = false, apply, demo, deps, log }) => {
  const stored = (await deps.readOwnerSecrets())[SEARCH_OWNER]?.[ADDRESS_CONSUMER_CREDENTIALS];
  if (stored !== undefined) {
    log(`${SEARCH_OWNER}.${ADDRESS_CONSUMER_CREDENTIALS}: stored`);
    return { added: false, applied: false };
  }
  log(`${SEARCH_OWNER}.${ADDRESS_CONSUMER_CREDENTIALS}: ${apply ? 'create' : 'missing, would create'} (value withheld)`);
  if (!apply && !resume) return { added: false, applied: false };
  const cookie = await deps.shell.signIn(demo.owner.email, demo.owner.password);
  const found = (await deps.shell.listManaged(cookie)).filter(({ displayName }) => displayName === DEMO_ADDRESS_READER_NAME);
  if (found.length > 1) fail(`${DEMO_TENANT_SLUG} has ${found.length} principals named ${DEMO_ADDRESS_READER_NAME}`);
  if (found[0] !== undefined && (found[0].kind !== 'service' || found[0].principalStatus !== 'active')) {
    fail(`${DEMO_ADDRESS_READER_NAME} is not an active service principal`);
  }
  if (resume && found[0]?.key != null) fail('resume cannot rotate an unstored address reader key; repair or rotate it separately');
  if (!apply) return { added: false, applied: false };
  const principalId =
    found[0]?.principalId ??
    (await deps.shell.createServicePrincipal(cookie, DEMO_ADDRESS_READER_NAME, `dev-demo-address-reader-${demo.tenantId}`));
  log(`address reader principal ${principalId}${found[0] === undefined ? ' (created)' : ''}`);
  deps.remote(
    workloadsScript(
      {
        schemaVersion: 1,
        tenants: [
          {
            ownerPrincipalId: demo.owner.principalId,
            tenantId: demo.tenantId,
            workloads: [{ legalEntityId: demo.legalEntityId, principalId, workloadKey: ADDRESS_READER_WORKLOAD }],
          },
        ],
      },
      true,
    ),
  );
  log(`${ADDRESS_READER_WORKLOAD} registered for the selling company`);
  const grant = deps.grant({
    email: demo.owner.email,
    idempotencyKey: demoId(demo.tenantId, `address-reader-grant:SEARCH:${principalId}`),
    legalEntityId: demo.legalEntityId,
    password: demo.owner.password,
    readerPrincipalId: principalId,
    reason: REASON,
    storefrontAppId: DEMO_STOREFRONT_APP_ID,
    tenantId: demo.tenantId,
  });
  log(`SEARCH reader of ${DEMO_STOREFRONT_APP_ID}: revision ${grant.revision}${grant.changed ? '' : ' (already granted)'}`);
  const existing = found[0]?.key;
  const issued =
    existing === null || existing === undefined
      ? await deps.post('/identity/api-keys/managed', { name: DEMO_ADDRESS_READER_NAME, principalId, scope: 'tenant-managed' }, {
          cookie,
          'idempotency-key': `dev-demo-address-reader-key-${randomUUID()}`,
        })
      : await deps.post(
          '/identity/api-keys/managed/rotate',
          { name: DEMO_ADDRESS_READER_NAME, oldAuthBindingId: existing.authBindingId, principalId, reason: 'DEV address reader key was never stored', scope: 'tenant-managed' },
          { cookie, 'idempotency-key': `dev-demo-address-reader-rotate-${randomUUID()}` },
        );
  const apiKey = secretOf(issued, DEMO_ADDRESS_READER_NAME);
  await deps.signOut(cookie);
  await deps.storeOwnerSecrets({
    [SEARCH_OWNER]: { [ADDRESS_CONSUMER_CREDENTIALS]: JSON.stringify([{ apiKey, principalId, tenantId: demo.tenantId }]) },
  });
  await deps.restartApp();
  await deps.waitForShell();
  log(`${SEARCH_OWNER}.${ADDRESS_CONSUMER_CREDENTIALS}: stored (value withheld); the app restarted and serves with it`);
  return { added: true, applied: true, principalId };
};

export const activateModules = async ({ config, demo, handoff, log, moduleKeys, redrive = false, remote = runRemote }) => {
  const input = { email: demo.owner.email, moduleKeys, password: demo.owner.password, tenantId: demo.tenantId };
  log(`modules ${DEMO_TENANT_SLUG}: plan ${moduleKeys.join(', ')}`);
  remote(modulesScript(input, false));
  log(`modules ${DEMO_TENANT_SLUG}: apply`);
  remote(modulesScript(input, true));
  // Commerce Search serves the Demo storefront once it is active there.
  const search = moduleKeys.includes('commerce.search') ? await enableDemoSearch({ config, demo, handoff, log, redrive, remote }) : undefined;
  return { moduleKeys, search, tenantId: demo.tenantId };
};

const USAGE =
  'Usage: demo-storefront.mjs modules --config DEV.json --modules key,… [--recipient-file PEM --output FILE] | storefront-client --config DEV.json --recipient-file PEM --output FILE | open-sealed --key PRIVATE.pem --input SEALED.json --output FILE | address-reader --config DEV.json [--apply]';

export const main = async (argv, { env = process.env, log = (line) => process.stderr.write(`${line}\n`) } = {}) => {
  const [phase, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      apply: { type: 'boolean', default: false },
      config: { type: 'string' },
      input: { type: 'string' },
      key: { type: 'string' },
      modules: { type: 'string' },
      output: { type: 'string' },
      'recipient-file': { type: 'string' },
      'redrive-search': { type: 'boolean', default: false },
      'release-project-refresh': { type: 'string' },
      'release-title-rebuild': { type: 'string' },
    },
    strict: true,
  });
  if (phase === 'open-sealed') {
    if (!values.key || !values.input || !values.output) fail(USAGE);
    const document = openSealed(readFileSync(values.key, 'utf8'), JSON.parse(readFileSync(values.input, 'utf8')));
    const output = path.resolve(values.output);
    writeFileSync(output, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return { output };
  }
  if (!values.config) fail(USAGE);
  const config = await loadStableConfig(values.config);
  const demo = demoTenant(env.DEV_EXTRA_ACCOUNTS_JSON);
  if (phase === 'modules') {
    const moduleKeys = (values.modules ?? '').split(',').map((key) => key.trim()).filter((key) => key.length > 0);
    if (moduleKeys.length === 0) fail(USAGE);
    if (values['redrive-search'] && !moduleKeys.includes('commerce.search')) fail('--redrive-search requires commerce.search');
    const sealing = values['recipient-file'] !== undefined || values.output !== undefined;
    if (
      sealing &&
      (!values['recipient-file'] || !values.output || !moduleKeys.includes('commerce.search') ||
        values['release-title-rebuild'] || values['release-project-refresh'])
    ) {
      fail('--recipient-file and --output seal the Search projection key: both, with commerce.search activation only');
    }
    if (values['release-title-rebuild']) {
      const messageId = values['release-title-rebuild'];
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(messageId) || values['redrive-search'] || values['release-project-refresh']) {
        fail('--release-title-rebuild needs one lowercase Outbox message UUID and stands alone');
      }
      runRemote(releaseTitleRebuildScript(demo.tenantId, messageId));
      return { released: [messageId], tenantId: demo.tenantId, workerKey: TITLE_REBUILD_WORKER };
    }
    if (values['release-project-refresh']) {
      if (!moduleKeys.includes('commerce.search') || values['redrive-search']) {
        fail('--release-project-refresh requires commerce.search and cannot be combined with redrive');
      }
      const messageIds = values['release-project-refresh'].split(',');
      if (messageIds.length !== 2 || new Set(messageIds).size !== 2 ||
          messageIds.some((id) => !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(id))) {
        fail('--release-project-refresh needs two distinct lowercase Outbox message UUIDs');
      }
      runRemote(releaseProjectRefreshScript(demo.tenantId, messageIds));
      return { released: messageIds, tenantId: demo.tenantId };
    }
    const handoff = sealing
      ? { output: path.resolve(values.output), recipient: readFileSync(values['recipient-file'], 'utf8') }
      : undefined;
    return activateModules({ config, demo, handoff, log, moduleKeys, redrive: values['redrive-search'] });
  }
  if (phase === 'storefront-client') {
    if (!values['recipient-file'] || !values.output) fail(USAGE);
    const recipient = readFileSync(values['recipient-file'], 'utf8');
    return storefrontClient({ config, demo, log, output: path.resolve(values.output), recipient });
  }
  if (phase === 'address-reader') {
    if (!env.ZEROPS_TOKEN) fail('ZEROPS_TOKEN is required');
    const client = createZeropsClient({ token: env.ZEROPS_TOKEN });
    const assertServices = (stable) => assertProjectServices(stable, { client });
    const store = createSecretStore({ token: env.ZEROPS_TOKEN });
    const origin = config.origins.shell;
    return addressReader({
      resume: Boolean(env.DEV_RESUME),
      apply: values.apply,
      demo,
      deps: {
        grant: (input) => runAddressReaderLauncher({ ...input, shellUrl: origin }),
        post: (route, body, headers) => shellPost(origin, route, body, headers),
        readOwnerSecrets: async () => {
          await assertServices(config);
          return readOwnerSecrets(store, config);
        },
        remote: (script) => runRemote(script),
        restartApp: async () => {
          await client.stopService(config.services.app);
          await client.startService(config.services.app);
        },
        shell: makeShellIdentityClient({ origin }),
        signOut: (cookie) =>
          fetch(`${origin}${SHELL_AUTH}/sign-out`, { body: '{}', headers: { 'content-type': 'application/json', cookie, origin }, method: 'POST' }).catch(() => undefined),
        // Merged per owner (secrets.mjs mergeOwnerSecrets): only a key no owner stored is added, so nothing rotates.
        storeOwnerSecrets: (additions) =>
          applySecrets({
            apply: true,
            assertServices,
            bundle: { projectId: config.projectId, schemaVersion: 1, services: { app: { ONTOS_OWNER_SECRETS_JSON: JSON.stringify(additions) } } },
            config,
            confirmRotation: true,
            addOnly: Boolean(env.DEV_RESUME),
            store,
          }),
        waitForShell: () => waitForShell(origin),
      },
      log,
    });
  }
  return fail(USAGE);
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
