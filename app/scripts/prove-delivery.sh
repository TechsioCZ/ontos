#!/usr/bin/env bash
# Run from app with mise exec -- bash scripts/prove-delivery.sh. Requires Docker and Playwright Chromium.
# All writes are to disposable loopback services. The synthetic adapter observations are TEST data.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
export APP_ENV_PATH=/dev/null
unset ULTRAMODERN_SOURCE_REVISION
mkdir -p node_modules/.cache
logs=$(mktemp -d node_modules/.cache/delivery-proof.XXXXXXXX)
export TMPDIR="$PWD/$logs/tmp"
mkdir "$TMPDIR"
echo "Local Shell, PostgreSQL, SpiceDB, Chromium. Revision $(git rev-parse HEAD), tracked changes $(git diff HEAD --name-only |wc -l)"
echo "Fixtures: #2007 guest, retail and business purchases, TEST service and price evidence. No live carrier, TAX, Promotion, payment or order."
servers=()
containers=()
cleanup() {
  rm -f "$logs/key.json"
  for pid in "${servers[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  for id in "${containers[@]}"; do docker rm -f "$id" >/dev/null 2>&1 || true; done
}
trap cleanup EXIT
echo "Local proof logs in $logs"
for port in 3020 4101 4115 4125 6041; do
  if (echo >/dev/tcp/localhost/"$port") 2>/dev/null; then echo "Port $port already occupied" >&2; exit 1; fi
done
wait_http() {
  for _ in {1..120}; do
    if curl --silent --fail --max-time 3 "$1" -o /dev/null; then return; fi
    sleep 1
  done
  echo "Timed out waiting for $1. See $logs." >&2
  exit 1
}
start() {
  local name=$1
  shift
  setsid "$@" >"$logs/$name.log" 2>&1 &
  servers+=("$!")
}
pnpm spicedb:tls:local >"$logs/tls.log" 2>&1
db=$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=local_e30 -v "$PWD/scripts/postgres/docker-init-runtime-role.sh:/docker-entrypoint-initdb.d/010-ontos-runtime-role.sh:ro" postgres:18.6-alpine)
containers+=("$db")
access=$(docker run --rm -d -p 127.0.0.1::50051 -p 127.0.0.1::8443 -v "$PWD/.spicedb-tls:/tls:ro" -v "$PWD/packages/core-runtime/spicedb/bootstrap.yaml:/bootstrap/bootstrap.yaml:ro" -e SPICEDB_GRPC_PRESHARED_KEY=local_e30 authzed/spicedb@sha256:a170d372c9f6b921bb6849064df6ca3566dd5b174882c1a2c4300c2ae1d60efd serve --datastore-engine=memory --datastore-bootstrap-files=/bootstrap/bootstrap.yaml --http-enabled=true --grpc-tls-cert-path=/tls/cert.pem --grpc-tls-key-path=/tls/key.pem --http-tls-cert-path=/tls/cert.pem --http-tls-key-path=/tls/key.pem)
containers+=("$access")
for _ in {1..90}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
port=$(docker port "$db" 5432/tcp | cut -d: -f2)
export APP_ENV_PATH=/dev/null DATABASE_ADMIN_URL=postgres://postgres:local_e30@127.0.0.1:$port/postgres DATABASE_URL=postgres://ontos_runtime:ontos_runtime@127.0.0.1:$port/postgres
export SPICEDB_PRESHARED_KEY=local_e30 SPICEDB_ENDPOINT=$(docker port "$access" 50051/tcp) SPICEDB_CA_CERT="$(cat .spicedb-tls/cert.pem)" BETTER_AUTH_URL=http://localhost:3020 BETTER_AUTH_SECRET=local-test-delivery-e30-local-owner-123456789
export ONTOS_GATEWAY_ISSUER=http://localhost:3020 ONTOS_SHELL_GATEWAY_BASE_URL=http://localhost:3020/shell-super-app-api ONTOS_GATEWAY_MODULE_BINDINGS='[]' ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL=http://127.0.0.1:6041/active
eval "$(node --input-type=module <<'JS'
import { Effect } from 'effect';
import { localDatabaseIdentityValues, localStorefrontValues } from './scripts/local-environment-values.mts';
for (const [k, v] of Object.entries({
  ...(await Effect.runPromise(localDatabaseIdentityValues(['DATABASE_URL=' + process.env.DATABASE_URL]))),
  ...localStorefrontValues([]),
}))
  console.log('export ' + k + "='" + v + "'");
JS
)"
eval "$(node --input-type=module <<'JS'
import { generateKeyPairSync } from 'node:crypto';
const pair = generateKeyPairSync('ed25519');
const key = (k) => ({ ...k.export({ format: 'jwk' }), kid: 'local-delivery', use: 'sig', alg: 'EdDSA' });
console.log("export ONTOS_GATEWAY_PRIVATE_JWK='" + JSON.stringify(key(pair.privateKey)) + "'");
console.log("export ONTOS_GATEWAY_PUBLIC_JWKS='" + JSON.stringify({ keys: [key(pair.publicKey)] }) + "'");
JS
)"
export SPICEDB_ENDPOINT=localhost:${SPICEDB_ENDPOINT##*:}
pnpm db:migrate >"$logs/migrate.log" 2>&1
pnpm --filter @app/delivery db:verify >"$logs/schema.log" 2>&1
pnpm --filter @app/delivery test:integration >"$logs/rls.log" 2>&1
echo "PASS fresh migrations and Delivery database policies"
node --input-type=module >"$logs/init.log" 2>&1 <<'JS'
import { Effect, Layer } from 'effect';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { initializeLocalDevelopment } from './scripts/initialize-local-development.mts';
console.log(
  await Effect.runPromise(
    initializeLocalDevelopment(Effect.succeed(process.env), [
      {
        name: 'Delivery tariffs',
        legalEntityId: '71000000-0000-4000-8000-000000000010',
        capabilities: [
          'commerce.delivery.delivery-configuration.read',
          'commerce.delivery.method.configure',
          'commerce.delivery.tariffs.view',
        ],
      },
      {
        name: 'Delivery health',
        legalEntityId: '71000000-0000-4000-8000-000000000011',
        capabilities: ['commerce.delivery.delivery-health.read', 'commerce.delivery.diagnostics.view'],
      },
    ]).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom))),
  ),
);
JS
start cart pnpm --filter @app/commerce-cart dev
start context pnpm dev:commerce-customer-context
start shell pnpm dev:shell
shell_pid=$!
wait_http http://localhost:3020/en
wait_http http://localhost:4101/.well-known/ontos-module-manifest.json
wait_http http://localhost:4115/.well-known/ontos-module-manifest.json
start bootstrap node scripts/search-local/composition.mts --owners commerce-cart,commerce-customer-context --port 6041
bootstrap_pid=$!
wait_http http://127.0.0.1:6041/active
# Provision Delivery as a managed module through Shell, then pin its credential to this exact composition.
node --input-type=module - "$logs/key.json" <<'JS'
import { Effect, Layer } from 'effect';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { FetchHttpClient } from 'effect/http';
import { issueModuleCredentials } from './scripts/search-local/module-credentials.mts';
import { parseLocalDevelopmentConfiguration } from './scripts/initialize-local-development.mts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from './scripts/application-composition-authority-publication.mts';
await Effect.runPromise(
  issueModuleCredentials(['delivery'], process.argv[2], parseLocalDevelopmentConfiguration(process.env)).pipe(
    Effect.provide(
      Layer.mergeAll(
        ApplicationCompositionAuthorityAdminDatabaseLive,
        FetchHttpClient.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);
JS
# Observe Delivery only after starting its credentialed process. Restarting it changes its browser manifest.
kill -TERM -- "-$bootstrap_pid"
wait "$bootstrap_pid" || true
key=$(node -p "require('./$logs/key.json').modules[0].secret")
ONTOS_GATEWAY_MODULE_API_KEY="$key" start delivery pnpm dev:delivery
unset key
wait_http http://localhost:4125/mf-manifest.json
start composition node scripts/search-local/composition.mts --owners delivery,commerce-cart,commerce-customer-context --port 6041
wait_http http://127.0.0.1:6041/active
bindings=$(node scripts/search-local/module-credentials.mts bindings --in "$logs/key.json")
rm "$logs/key.json"
kill -TERM -- "-$shell_pid"
wait "$shell_pid" || true
ONTOS_GATEWAY_MODULE_BINDINGS="$bindings" start shell pnpm dev:shell
wait_http http://localhost:3020/en
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { executeCartDeliveryBasisWithAuthorization as cartBasis } from './packages/commerce-cart-contracts/src/api/cart-delivery-basis-client.ts';
import { executePurchasingContextResolutionWithAuthorization as resolveContext } from './packages/commerce-customer-context-contracts/src/api/purchasing-context-resolution-client.ts';
import { executeDeliveryCheckoutWithAuthorization as checkout } from './verticals/delivery/src/api/delivery-checkout-client.ts';
import { Effect, Redacted } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { executeDeliveryHealthWithAuthorization as health } from './verticals/delivery/src/api/delivery-health-client.ts';
import { signIn, ownerCallContext } from './scripts/search-local/session.mts';
import { executeDeliveryConfigurationWithAuthorization as read } from './verticals/delivery/src/api/delivery-configuration-client.ts';
import { home } from './verticals/delivery/tests/support/checkout.ts';
import { executeConfigureMethodWithAuthorization as method } from './verticals/delivery/src/api/configure-method-action-client.ts';
import { executeConfigureProviderWithAuthorization as provider } from './verticals/delivery/src/api/configure-provider-action-client.ts';
const legalEntityId = '71000000-0000-4000-8000-000000000010';
await Effect.runPromise(
  Effect.gen(function* () {
    const session = yield* signIn('seed', 'http://localhost:3020', {
      email: 'demo@test.com',
      password: Redacted.make('password1234'),
      legalEntityId,
    });

    const c = home();
    const sc = { tenantId: session.tenantId, legalEntityId, marketId: '74000000-0000-4000-8000-000000000010' };
    const end = Date.now() + 86400000;
    const m = c.methods[0],
      r = c.providers[0];
    Object.assign(m.method, { validUntil: end });
    Object.assign(m.method.geography, { validUntil: end });
    Object.assign(m.method.scopes[0], sc);
    m.method.scopes.push({ ...m.method.scopes[0], channel: 'B2B' });
    Object.assign(m.tariffs[0], sc, { validUntil: end, validFrom: Date.now() - 60000 });
    Object.assign(r.route, sc, { accountRef: 'test-account', validUntil: end });
    for (const [op, configuration] of [
      [method, m],
      [provider, r],
    ]) {
      const { baseUrl, compositionRevision, credential } = yield* ownerCallContext(
        session,
        'seed',
        'config',
        'delivery',
        legalEntityId,
      );
      assert.deepEqual(
        yield* op(
          { configuration, expectedRevision: 0, legalEntityId },
          Redacted.value(credential),
          crypto.randomUUID(),
          { baseUrl, compositionRevision, idempotencyKey: crypto.randomUUID() },
        ),
        { revision: 1 },
      );
    }
    const { baseUrl, compositionRevision, credential } = yield* ownerCallContext(
      session,
      'seed',
      'config',
      'delivery',
      legalEntityId,
    );
    assert.equal(
      (yield* read({}, Redacted.value(credential), crypto.randomUUID(), { baseUrl, compositionRevision })).methods[0]
        .revision,
      1,
    );
    for (const tariff of [false, true]) {
      const entity = tariff ? legalEntityId : '71000000-0000-4000-8000-000000000011';
      const limited = yield* signIn('seed', 'http://localhost:3020', {
        email: 'nolist@test.com',
        password: Redacted.make('password1234'),
        legalEntityId: entity,
      });
      const target = yield* ownerCallContext(limited, 'seed', 'limited', 'delivery', entity);
      const opts = { baseUrl: target.baseUrl, compositionRevision: target.compositionRevision };
      const token = Redacted.value(target.credential);
      if (tariff) {
        const view = yield* read({}, token, crypto.randomUUID(), opts);
        assert.equal(view.canConfigureMethod, true);
      } else {
        assert.deepEqual((yield* health({}, token, crypto.randomUUID(), opts)).alerts, []);
      }
      for (const [op, config] of tariff
        ? [[provider, r]]
        : [
            [provider, r],
            [method, m],
          ]) {
        const attempt = yield* ownerCallContext(limited, 'seed', 'denied', 'delivery', entity);
        const refusal = yield* Effect.flip(
          op(
            {
              configuration: JSON.parse(
                JSON.stringify({ ...config, revision: tariff ? 2 : 1 }).replaceAll(legalEntityId, entity),
              ),
              expectedRevision: tariff ? 1 : 0,
              legalEntityId: entity,
            },
            Redacted.value(attempt.credential),
            crypto.randomUUID(),
            { ...opts, idempotencyKey: crypto.randomUUID() },
          ),
        );
        assert.equal(refusal.status, 403, JSON.stringify(refusal));
      }
      console.log(
        tariff
          ? 'PASS tariff role allowed by Core, provider write HTTP 403'
          : 'PASS diagnostics role read allowed, both writes HTTP 403',
      );
    }
    const check = yield* ownerCallContext(session, 'seed', 'unchanged', 'delivery', legalEntityId);
    const after = yield* read({}, Redacted.value(check.credential), crypto.randomUUID(), {
      baseUrl,
      compositionRevision,
    });
    assert.deepEqual([after.methods[0].revision, after.providers[0].revision], [1, 1]);
    const ctx = yield* ownerCallContext(session, 'seed', 'checkout', 'delivery', legalEntityId);
    const response = yield* checkout(
      { _tag: 'DISCOVER', cartRef: 'opaque', cartRevision: '1', purchaseRef: 'purchase', contextRef: 'unissued' },
      Redacted.value(ctx.credential),
      crypto.randomUUID(),
      { baseUrl: ctx.baseUrl, compositionRevision: ctx.compositionRevision },
    );
    assert.deepEqual(response, { _tag: 'BLOCKED', reason: 'STALE' });
    console.log(
      'PASS governed method and route revision 1. Delivery → Customer Context unissued reference DISCOVER',
      response,
    );
    const customer = yield* ownerCallContext(session, 'seed', 'context', 'commerce-customer-context', legalEntityId);
    const resolved = yield* resolveContext(
      { contextRef: 'unissued' },
      Redacted.value(customer.credential),
      crypto.randomUUID(),
      { baseUrl: customer.baseUrl, compositionRevision },
    );
    assert.equal(resolved.outcome, 'PURCHASE_CONTEXT_NOT_CURRENT');
    const cart = yield* ownerCallContext(session, 'seed', 'cart', 'commerce-cart', legalEntityId);
    const denied = yield* Effect.flip(
      cartBasis(
        {
          purpose: 'DELIVERY_OFFER',
          source: {
            resourceRef: {
              moduleId: 'commerce.cart',
              resourceType: 'commerce.cart.cart',
              tenantId: session.tenantId,
              resourceId: crypto.randomUUID(),
            },
            revision: 1,
            revisionId: crypto.randomUUID(),
          },
        },
        Redacted.value(cart.credential),
        crypto.randomUUID(),
        { baseUrl: cart.baseUrl, compositionRevision },
      ),
    );
    assert.equal(denied.status, 403);
    console.log('PASS Customer Context refused unissued context, direct Cart basis access denied HTTP 403');
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
JS
grep -Fq '/auth/delegated/gateway-context' "$logs/shell.log"
test "$(grep -Fc '/reads/purchasing-context-resolution' "$logs/context.log")" -eq 2
echo 'PASS delegated gateway exchange and two Customer Context HTTP reads (Delivery and direct control)'
# Use the actual Shell session and remote. Keep a second editor open on the same revision.
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(new URL('./apps/shell-super-app/package.json', import.meta.url))('@playwright/test');
const browser = await chromium.launch();
const origin = 'http://localhost:3020';
const entity = '71000000-0000-4000-8000-000000000010';
const login = async (email, legalEntityId = entity) => {
  const page = await (await browser.newContext()).newPage();
  for (const [path, data] of [
    ['sign-in', { email, password: 'password1234' }],
    ['legal-entity/switch', { legalEntityId }],
  ]) {
    const response = await page.request.post(origin + '/shell-super-app-api/auth/' + path, {
      headers: { origin },
      data,
    });
    assert.equal(response.status(), 200, path);
  }
  return page;
};
const tariffs = async (page) => {
  await page.goto(origin + '/en');
  await page.getByText('Delivery tariffs', { exact: true }).first().click();
  await page.locator('#tariffs-heading').waitFor();
};
// The response is the actual post-Action configuration loaded by the UI. Only the two purchase inputs
// are fixtures. This exercises the shipping calculation, including the B2C negative control.
const checkPrices = async (response, revision, expectedB2B) => {
  const { priceCharge } = await import('./verticals/delivery/src/domain/charge.ts');
  const {
    methods: [saved],
  } = await (await response).json();
  assert.equal(saved.revision, revision);
  for (const [channel, amount] of [
    ['B2C', 9900],
    ['B2B', expectedB2B],
  ]) {
    const { tenantId, legalEntityId, marketId, methodRef, country, validUntil } = saved.tariffs[0];
    const purchase = {
      tenantId,
      legalEntityId,
      marketId,
      channel,
      cartRevision: '1',
      purchaseRef: 'fixture',
      ...(channel === 'B2B' ? { counterpartyId: 'buyer' } : {}),
    };
    const evidence = { purchase, sourceRef: 'fixture', revision: '1', validUntil };
    const result = priceCharge({
      b2bVerified: true,
      country,
      methodRef,
      now: Date.now(),
      offerRef: 'offer',
      ownerRevision: '1',
      purchase,
      validUntil,
      occurrences: [{ occurrenceId: 'line', quantity: '1', requestedQuantity: '1', unitRef: 'pc' }],
      goods: {
        ...evidence,
        displayBasis: 'GROSS',
        sellerVatPayer: true,
        ...(channel === 'B2B' ? { buyerVatPayer: false } : {}),
      },
      service: { ...evidence, country, methodRef, kind: 'FIXED', status: 'SUPPORTED' },
      tariffs: saved.tariffs,
    });
    assert.equal(result.amountMinor, amount, JSON.stringify(result));
    assert.equal(result.displayMinor, amount);
  }
  console.log('PASS saved tariff revision', revision, 'fixture B2C 9900, B2B', expectedB2B);
};
const refreshedConfig = (page) =>
  page.waitForResponse((r) => r.status() === 200 && r.url().endsWith('/reads/delivery-configuration'));
const save = async (page, amount, expected) => {
  await page.locator('input[name=amount]').fill(amount);
  const response = page.waitForResponse((r) => r.url().includes('/actions/configure-method'));
  await page.getByRole('button', { name: 'Save B2B price' }).click();
  assert.equal((await response).status(), expected);
};
try {
  const page = await login('nolist@test.com');
  const stale = await page.context().newPage();
  for (const editor of [page, stale]) {
    await tariffs(editor);
    await editor.getByText(/Common price.*99.00/).waitFor();
    await editor.getByText(/Method revision 1/).waitFor();
  }
  const added = refreshedConfig(page);
  await save(page, '59.90', 200);
  await checkPrices(added, 2, 5990);
  await page.getByText(/B2B price.*59.90/).waitFor();
  await save(stale, '47.00', 409);
  await stale.getByText(/revision changed/i).waitFor();
  console.log('PASS B2B 59.90, stale 47.00 refused HTTP 409');
  await page.reload();
  await page.getByText(/B2B price.*59.90/).waitFor();
  const removed = refreshedConfig(page);
  await page.getByRole('button', { name: 'End B2B price' }).click();
  await checkPrices(removed, 3, 9900);
  await page.getByText(/Method revision 3/).waitFor();
  await page.getByText(/Common price.*99.00/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'End B2B price' }).count(), 0);
  const restricted = await login('nolist@test.com', entity.slice(0, -1) + '1');
  await restricted.goto(origin + '/en/delivery/tariffs');
  await restricted.getByText('You do not have permission to open this module.').waitFor();
  console.log('PASS diagnostics-only role denied tariff page');
  const other = await login('demo@test.com', entity.slice(0, -1) + '1');
  await tariffs(other);
  await other.getByText('No fixed tariffs for B2B markets.').waitFor();
  console.log('PASS revision 3 restores common 99.00, second entity has no tariffs');
} finally {
  await browser.close();
}
JS
audit=$(docker exec "$db" psql -U postgres -Atc "select revision,previous,changes,actor is not null from delivery.configuration_audit where target='home' order by revision")
echo "$audit"
test "$(echo "$audit" | wc -l)" -eq 3
grep -Fqx '2|1|{TARIFFS,B2B_CHANGED}|t' <<<"$audit"
grep -Fqx '3|2|{TARIFFS,B2B_REMOVED}|t' <<<"$audit"
# Simulate only the carrier response, through the real scoped adapter store. No live carrier is contacted.
for status in OUTAGE SUPPORTED; do
node --input-type=module - "$status" <<'JS'
import assert from 'node:assert/strict';
import { Effect, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { deliveryConfigurationForTransaction } from './verticals/delivery/src/persistence/configuration.ts';
import { Schema } from 'effect';
import { checkoutCalls } from './verticals/delivery/src/api/delivery-checkout.read.ts';
import { checkoutFacts } from './verticals/delivery/src/api/checkout-owners.ts';
import { CheckoutRequestSchema } from './verticals/delivery/shared/domain/checkout.ts';
// #2007 contract fixture. Decode both directions at every simulated owner boundary.
const ownerFixture = (scope, now, validUntil) => {
  const { tenantId, legalEntityId } = scope;
  const id = () => crypto.randomUUID();
  const cartRef = id(),
    cartRevisionId = id(),
    selectionId = id();
  const contextRef = 'context',
    purchaseRef = 'purchase',
    marketId = '74000000-0000-4000-8000-000000000010',
    storefrontId = 'shop',
    channelId = 'B2C';
  const at = new Date(now).toISOString(),
    until = new Date(validUntil).toISOString();
  const guestSessionRef = 'session',
    guestEvidenceRef = 'guest';
  const subject = { kind: 'GUEST', guestSessionRef, guestEvidenceRef };
  const authority = {
    guestSessionAuthorityRef: guestSessionRef,
    guestEvidenceAuthorityRef: guestEvidenceRef,
    subject,
    kind: 'GUEST',
    subjectAuthorityRevisionRef: '1',
  };
  const core = { tenantId, marketId, channelId };
  const context = {
    outcome: 'PURCHASE_CONTEXT_VERIFIED',
    request: {
      tenantId,
      actor: { kind: 'GUEST' },
      subject,
      operationTime: at,
      purchasingContext: { marketId, channelId, contextRef, contextRevision: '1', sellingLegalEntityId: legalEntityId },
    },
    evidence: {
      ownerRef: contextRef,
      ownerRevisionRef: '1',
      verificationRef: 'verify',
      subjectAuthority: authority,
      verifiedScope: { ...core, legalEntityId },
      currentness: { validFrom: at, observedAt: at, evaluatedAt: at, validTo: until },
    },
  };
  const ref = (type) => ({
    tenantId,
    moduleId: 'commerce.catalog',
    resourceType: 'commerce.catalog.' + type,
    resourceId: id(),
  });
  const unitRef = ref('product-unit'),
    productRef = ref('product'),
    variantRef = ref('variant');
  const proof = { sourceRef: 'proof', revision: '1', validUntil };
  const quantity = { unit: unitRef.resourceId, value: '1' };
  const sourceRevisions = [{ source: 'cart', revision: '1' }];
  const purchase = {
    ...proof,
    contextRef,
    contextRevision: '1',
    guestSessionRef,
    purchaseRef,
    marketId,
    storefrontId,
    sourceRevisions,
    goods: { ...proof, currency: 'CZK', displayBasis: 'GROSS', sellerVatPayer: true },
    quantities: [
      { ...proof, selectionId, selectionRef: 'stock', resulting: quantity, pricing: quantity, availability: quantity },
    ],
  };
  const cart = {
    purpose: 'DELIVERY_OFFER',
    source: {
      resourceRef: { moduleId: 'commerce.cart', resourceType: 'commerce.cart.cart', resourceId: cartRef, tenantId },
      revision: 1,
      revisionId: cartRevisionId,
    },
    legalEntityId,
    verification: 'VERIFIED',
    purchase,
    occurrences: [
      {
        originRevisionId: cartRevisionId,
        selectionId,
        selection: { productRef, variantRef },
        quantity: { amount: '1', unitRef },
      },
    ],
  };
  const postalAddress = { addressLine1: 'Test 1', city: 'Praha', postalCode: '11000', countryCode: 'CZ' };
  const choiceEvidenceRef = 'one-time';
  const decision = (owner) => ({ owner, decisionRef: owner, revision: '1', decidedAt: at, validUntil: until });
  const bundle = {
    subject,
    acceptedHandoff: 'ORDER_ACCEPTANCE_DELIVERY_DESTINATION_V1',
    sourceRevisions,
    purchasingContext: {
      ...core,
      cartId: cartRef,
      storefrontId,
      decidedAt: at,
      proposalRevision: 1,
      actor: subject,
      sellingLegalEntityRef: {
        tenantId,
        moduleId: 'core.identity',
        resourceType: 'core.identity.legal-entity',
        resourceId: legalEntityId,
      },
    },
    proposal: {
      proposalRevision: 1,
      productQuantities: [{ productRef, configurationRevision: '1', quantity: '1', unitOfMeasure: quantity.unit }],
    },
    destination: { kind: 'POSTAL', postalAddress, source: { kind: 'ONE_TIME', choiceEvidenceRef } },
    deliveryEvidence: decision('DELIVERY_AVAILABILITY'),
    fulfillmentEvidence: decision('FULFILLMENT'),
  };
  const destination = {
    resolution: { kind: 'DELIVERY_DESTINATION_RESOLVED', source: 'EXPLICIT', decisionBundle: bundle },
  };
  const request = Schema.decodeUnknownSync(CheckoutRequestSchema)({
    _tag: 'DISCOVER',
    cartRef,
    cartRevisionId,
    cartRevision: '1',
    purchaseRef,
    contextRef,
    destinationChoice: { choiceEvidenceRef, postalAddress },
  });
  const checkout = (input = request) =>
    checkoutFacts(input, {
      scope: { ...scope, trustedStorefrontId: storefrontId },
      call: (name, payload) => {
        const { operation } = checkoutCalls[name];
        Schema.decodeUnknownSync(operation.request)(payload);
        return Effect.succeed({
          _tag: 'Ok',
          value: Schema.decodeUnknownSync(operation.response)({ cart, context, destination }[name]),
        });
      },
    });
  return { cart, bundle, request, checkout, context };
};

const proveProfiles = Effect.fn('Delivery.proveProfiles')(function* proveProfiles(scope, now, validUntil) {
  const { tenantId } = scope;
  for (const kind of ['RETAIL', 'COUNTERPARTY']) {
    const company = kind === 'COUNTERPARTY';
    const channelId = company ? 'B2B' : 'B2C';
    const principalId = crypto.randomUUID();
    const profileId = crypto.randomUUID();
    const counterpartyId = crypto.randomUUID();
    const { cart, bundle, request, checkout, context } = ownerFixture({ ...scope, principalId }, now, validUntil);
    const profileRef = {
      tenantId,
      resourceId: profileId,
      moduleId: 'commerce.customer-context',
      resourceType: company
        ? 'commerce.customer-context.counterparty-purchasing-profile'
        : 'commerce.customer-context.retail-customer-profile',
    };
    const authorizationSubject = company
      ? {
          kind,
          counterpartyRef: {
            tenantId,
            resourceId: counterpartyId,
            moduleId: 'party.registry',
            resourceType: 'party.registry.counterparty',
          },
        }
      : { kind };
    const subject = { kind: 'PROFILE', authorizationSubject, profileRef };
    context.request.subject = subject;
    context.request.actor = { kind: 'AUTHENTICATED_CUSTOMER', principalId };
    context.request.purchasingContext.channelId = channelId;
    context.evidence.verifiedScope.channelId = channelId;
    context.evidence.subjectAuthority = {
      kind: 'PROFILE',
      actorPrincipalId: principalId,
      subject,
      subjectAuthorityRef: profileId,
      subjectAuthorityRevisionRef: '1',
      partyAuthorityRef: company ? counterpartyId : crypto.randomUUID(),
      partyAuthorityRevisionRef: '1',
    };
    bundle.subject = { kind: 'PROFILE', profile: { ...authorizationSubject, profileRef } };
    bundle.purchasingContext.actor = { kind: 'PRINCIPAL', principalId };
    bundle.purchasingContext.channelId = channelId;
    delete cart.purchase.guestSessionRef;
    cart.purchase.principal = { principalId, profileId, ...(company ? { counterpartyId } : {}) };
    if (company) Object.assign(cart.purchase.goods, { buyerVatPayer: true, displayBasis: 'NET' });
    const facts = yield* checkout();
    assert.deepEqual(facts.purchase.actor, {
      kind: 'PRINCIPAL',
      principalId,
      subjectId: company ? counterpartyId : profileId,
    });
    assert.equal(facts.purchase.channel, channelId);
    assert.equal(facts.goods.displayBasis, company ? 'NET' : 'GROSS');
    const address = {
      tenantId,
      moduleId: 'commerce.customer-context',
      resourceId: crypto.randomUUID(),
      resourceType: 'commerce.customer-context.saved-address',
    };
    const saved = { ...request, destinationChoice: { kind: 'SAVED_ADDRESS', savedAddressRef: address } };
    const originalSource = bundle.destination.source;
    bundle.destination.source = {
      kind: 'SAVED_ADDRESS',
      originKind: 'COMMERCE_ONLY',
      savedAddressRef: address,
      savedAddressRevision: 1,
    };
    assert.equal((yield* checkout(saved)).destination.kind, 'HOME');
    bundle.destination.source.savedAddressRef = { ...address, resourceId: crypto.randomUUID() };
    assert.equal((yield* Effect.flip(checkout(saved))).reason, 'UNVERIFIABLE');
    bundle.destination.source = originalSource;
    const candidateRef = crypto.randomUUID();
    const candidateHash = 'a'.repeat(64);
    cart.candidate = {
      candidateHash,
      candidateRef: {
        tenantId,
        resourceId: candidateRef,
        moduleId: 'commerce.cart',
        resourceType: 'commerce.cart.final-cart-candidate',
      },
    };
    const final = { ...request, candidateRef, candidateHash };
    assert.equal((yield* checkout(final)).purchase.finalCandidate.candidateRef, candidateRef);
    for (const [target, key] of [
      [context.evidence.subjectAuthority, 'actorPrincipalId'],
      [cart.purchase.principal, 'profileId'],
      [bundle.purchasingContext.actor, 'principalId'],
      [context.request.actor, 'principalId'],
      ...(company
        ? [
            [cart.purchase.principal, 'counterpartyId'],
            [context.evidence.subjectAuthority, 'partyAuthorityRef'],
          ]
        : []),
    ]) {
      const original = target[key];
      target[key] = crypto.randomUUID();
      assert.equal((yield* Effect.flip(checkout(final))).reason, 'MISMATCH');
      target[key] = original;
    }
    console.log(
      'PASS #2007 simulated',
      kind,
      channelId,
      facts.goods.displayBasis,
      'final candidate and identity mismatch controls',
    );
  }
});

import { checkoutDelivery } from './verticals/delivery/src/domain/checkout.ts';
import { offerIdentity } from './verticals/delivery/src/domain/revision.ts';
import { evaluateOffer } from './verticals/delivery/src/domain/offer.ts';
import { ownerEvidence } from './verticals/delivery/src/api/owner-evidence.ts';
import { deliveryServices } from './verticals/delivery/src/api/delivery-services.ts';
const scope = {
  tenantId: '70000000-0000-4000-8000-000000000010',
  legalEntityId: '71000000-0000-4000-8000-000000000010',
};
import { home } from './verticals/delivery/tests/support/checkout.ts';
const proveHomeBinding = Effect.fn('Delivery.proveHomeBinding')(function* proveHomeBinding(scope, now, validUntil) {
  const { cart, bundle, checkout, request } = ownerFixture(scope, now, validUntil);
  const { selection } = cart.occurrences[0];
  const { productRef, variantRef } = selection;
  const definition = { ...productRef, resourceType: 'commerce.catalog.configuration-definition', resourceId: crypto.randomUUID() };
  selection.configuration = {
    productRef, variantRef,
    definition: { resourceRef: definition, revision: 1 },
    choices: [{ choiceKey: 'width', value: '40' }],
  };
  const method = { tenantId: scope.tenantId, moduleId: 'commerce.delivery', resourceType: 'commerce.delivery.delivery-method', resourceId: 'home' };
  bundle.proposal.deliveryMethodRef = method;
  bundle.proposal.carrierRef = { ...method, resourceType: 'commerce.delivery.carrier', resourceId: 'PPL' };
  const config = home();
  const [{ method: service, tariffs }] = config.methods;
  const { marketId, storefrontId } = cart.purchase;
  Object.assign(service, { validUntil });
  Object.assign(service.geography, { validUntil });
  Object.assign(service.scopes[0], scope, { marketId, storefrontId });
  Object.assign(tariffs[0], scope, { marketId, validUntil });
  Object.assign(config.providers[0].route, service.scopes[0], { validUntil });
  const sources = {
    checkout,
    service: ({ purchase, route, targetRef }) => Effect.succeed({
      route, targetRef, collectionTermsRef: 'prepaid',
      service: {
        purchase: { ...scope, marketId, channel: 'B2C', cartRevision: purchase.cartRevision, purchaseRef: purchase.purchaseRef },
        methodRef: 'home', country: 'CZ', kind: 'FIXED', status: 'SUPPORTED', revision: '1', sourceRef: 'fixture', validUntil,
      },
    }),
  };
  const run = (input) => checkoutDelivery({ ...scope, trustedStorefrontId: storefrontId }, input, config, sources, now);
  const discovery = yield* run(request);
  assert.equal(discovery.offers?.length, 1, JSON.stringify(discovery));
  const verify = { ...request, _tag: 'VERIFY_PRICE', selection: discovery.offers[0] };
  assert.equal((yield* run(verify))._tag, 'PRICE_VERIFIED');
  for (const [object, key, change, reason] of [
    [selection.configuration.choices[0], 'value', '60', 'MISMATCH'],
    [selection.configuration.definition, 'revision', 2, 'MISMATCH'],
    [method, 'resourceId', 'other', 'RESTRICTED'],
    [method, 'moduleId', 'other', 'MISMATCH'],
    [bundle.proposal.carrierRef, 'resourceId', 'DPD', 'RESTRICTED'],
    [bundle.proposal.carrierRef, 'moduleId', 'other', 'MISMATCH'],
    [bundle.proposal.carrierRef, 'resourceType', 'commerce.delivery.delivery-method', 'MISMATCH'],
  ]) {
    const original = object[key];
    object[key] = change;
    assert.equal((yield* run(verify)).reason, reason);
    object[key] = original;
  }
  bundle.destination.postalAddress = { ...bundle.destination.postalAddress, addressLine1: 'Test 2' };
  const destinationChoice = { ...request.destinationChoice, postalAddress: bundle.destination.postalAddress };
  assert.equal((yield* run({ ...verify, destinationChoice })).reason, 'MISMATCH');
  console.log('PASS #1938 #1941–1943 #1989 HOME configuration value, definition, method, qualified carrier and same-ZIP move');
});
const proveLocations = Effect.fn('Delivery.proveLocations')(function* proveLocations(scope, now, validUntil) {
  for (const kind of ['PICKUP', 'MERCHANT']) {
    const local = kind === 'MERCHANT';
    const { checkout, request, bundle, cart } = ownerFixture(scope, now, validUntil);
    const { tenantId, legalEntityId } = scope;
    const { marketId, storefrontId } = cart.purchase;
    const location = crypto.randomUUID();
    const pickupDestinationRef = {
      tenantId,
      moduleId: 'fulfillment',
      resourceType: 'fulfillment.pickup-destination',
      resourceId: location,
    };
    const postalAddress = bundle.destination.postalAddress;
    const snapshot = {
      pickupDestinationRef,
      postalAddress,
      displayName: 'Praha',
      ownerRevision: '1',
      safeProviderCorrelation: 'opaque',
      validFrom: new Date(now).toISOString(),
      validUntil: new Date(validUntil).toISOString(),
    };
    bundle.destination = { kind: 'PICKUP', pickup: snapshot };
    const methodRef = local ? 'store' : 'locker';
    bundle.proposal.deliveryMethodRef = {
      tenantId,
      moduleId: 'commerce.delivery',
      resourceType: 'commerce.delivery.delivery-method',
      resourceId: methodRef,
    };
    cart.purchase.merchandiseProofId = 'goods';
    cart.occurrences[0].quantity.amount = '0.5';
    cart.purchase.quantities[0].resulting.value = '0.5';
    bundle.proposal.productQuantities[0].quantity = '0.5';
    const physical = { state: 'CURRENT', sourceRef: 'verified-source', revision: '1', validUntil };
    cart.purchase.quantities[0].weight = {
      ...physical,
      amount: { unit: 'kg', value: '2' },
      meaning: 'TRANSPORT',
      perUnit: cart.purchase.quantities[0].resulting.unit,
      selectionRef: 'stock',
    };
    cart.purchase.shipment = {
      ...physical,
      cartRef: request.cartRef,
      cartRevision: request.cartRevision,
      contextRef: request.contextRef,
      purchaseRef: request.purchaseRef,
      meaning: 'PACKED_SHIPMENT',
      dimensions: { height: '10', width: '20', length: '30', unit: 'cm' },
    };
    const input = Schema.decodeUnknownSync(CheckoutRequestSchema)({
      ...request,
      destinationChoice: { kind, pickupDestinationRef },
    });
    const facts = yield* checkout(input);
    assert.equal(facts.destination.kind, kind);
    assert.equal(facts.purchase.occurrences[0].resulting.value, '0.5');
    const wrong = {
      ...input,
      destinationChoice: { kind, pickupDestinationRef: { ...pickupDestinationRef, resourceId: crypto.randomUUID() } },
    };
    assert.equal((yield* Effect.flip(checkout(wrong))).reason, 'MISMATCH');
    const wrongOwner = {
      ...input,
      destinationChoice: { kind, pickupDestinationRef: { ...pickupDestinationRef, moduleId: 'other' } },
    };
    assert.equal((yield* Effect.flip(checkout(wrongOwner))).reason, 'MISMATCH');
    bundle.proposal.deliveryMethodRef.moduleId = 'other';
    assert.equal((yield* Effect.flip(checkout(input))).reason, 'MISMATCH');
    bundle.proposal.deliveryMethodRef.moduleId = 'commerce.delivery';
    snapshot.validUntil = new Date(now - 1).toISOString();
    assert.equal((yield* Effect.flip(checkout(input))).reason, 'STALE');
    snapshot.validUntil = new Date(validUntil).toISOString();
    const config = home(9900, methodRef);
    const [{ method, tariffs }] = config.methods;
    Object.assign(method, {
      kind,
      validUntil,
      maxPackedDimensions: { height: '10', width: '20', length: '30', unit: 'cm' },
    });
    assert.equal(facts.purchase.occurrences[0].weight.amount.value, '2');
    Object.assign(method.geography, { validUntil });
    Object.assign(method.scopes[0], { tenantId, legalEntityId, marketId, storefrontId });
    Object.assign(tariffs[0], { tenantId, legalEntityId, marketId, validUntil });
    let pointStatus = 'OPEN';
    const sources = {
      ...ownerEvidence({}),
      checkout,
      promotion: (_, price) =>
        Effect.succeed({
          delivery: price.selectedOffer,
          merchandiseProofId: 'goods',
          outcome: 'PROVEN_NONE',
          proofId: 'none',
          stage: 'SHIPPING',
          validUntil,
        }),
    };
    if (local) {
      delete method.providerRef;
      method.locationRef = location;
      method.geography.authority = 'AUTHORIZED_CONFIGURATION';
      method.geography.carrierProvidesRules = false;
      config.providers = [];
    } else {
      const [{ route }] = config.providers;
      Object.assign(route, { ...method.scopes[0], kind, validUntil });
      config.providers.push({ revision: 1, route: { ...route, family: 'DIRECTORY', routeRef: 'directory' } });
      sources.service = ({ route, targetRef }) =>
        Effect.succeed({
          route,
          targetRef,
          collectionTermsRef: 'prepaid',
          service: {
            purchase: facts.goods.purchase,
            methodRef,
            country: 'CZ',
            kind: 'FIXED',
            status: 'SUPPORTED',
            revision: '1',
            sourceRef: 'fixture',
            validUntil,
          },
        });
      sources.pickup = ({ purchase, route: r }, price) => {
        const { accountRef, environment, serviceRef, sourceRef: sourceSystem, country } = r;
        const binding = {
          ...method.scopes[0],
          accountRef,
          environment,
          serviceRef,
          sourceSystem,
          country,
          kind,
          methodRef,
          destinationRef: location,
          offerRef: price.selectedOffer.offerRef,
          offerRevision: price.selectedOffer.ownerRevision,
          purchaseRef: purchase.purchaseRef,
        };
        const identity = {
          destinationRef: location,
          incarnationRef: 'one',
          originalId: '42',
          ownerModuleId: pickupDestinationRef.moduleId,
        };
        const occurrences = purchase.occurrences.map((o) => ({
          occurrenceRef: o.occurrenceRef,
          selectionRef: o.selectionRef,
          variantRef: o.variantRef,
          configurationRevision: o.catalog.revision,
          quantity: o.resulting.value,
          unitOfMeasure: o.resulting.unit,
        }));
        const point = {
          identity,
          destinationRef: location,
          destinationRevision: '1',
          postalAddress: snapshot.postalAddress,
          displayName: 'Praha',
          safeProviderCorrelation: 'opaque',
          status: pointStatus,
          validFrom: now,
          validUntil,
        };
        return Effect.succeed({
          selection: {
            ...binding,
            identity,
            occurrences,
            postalAddress: snapshot.postalAddress,
            destinationRevision: '1',
          },
          proof: {
            binding,
            point,
            validFrom: now,
            validUntil,
            checks: occurrences.map((occurrence) => ({ eligible: true, occurrence })),
          },
        });
      };
    }
    const run = (r) => checkoutDelivery({ ...scope, trustedStorefrontId: storefrontId }, r, config, sources, now);
    cart.purchase.shipment.dimensions.width = '21';
    assert.deepEqual((yield* run(input)).offers, []);
    cart.purchase.shipment.dimensions.width = '20';
    const discovery = yield* run(input);
    assert.equal(discovery.offers?.length, 1, JSON.stringify(discovery));
    const [{ offerRef, offerRevision, validUntil: expiry }] = discovery.offers;
    const selection = { methodRef, offerRef, offerRevision, validUntil: expiry };
    const select = { ...input, _tag: 'SELECT', selection };
    const selected = yield* run(select);
    assert.equal(selected._tag, 'SELECTED', JSON.stringify(selected));
    assert.deepEqual(selected.terms.pickup, snapshot);
    assert.equal(selected.terms.carrierRef, local ? undefined : 'PPL');
    const candidateRef = crypto.randomUUID(),
      candidateHash = 'b'.repeat(64);
    cart.candidate = {
      candidateHash,
      candidateRef: {
        tenantId,
        resourceId: candidateRef,
        moduleId: 'commerce.cart',
        resourceType: 'commerce.cart.final-cart-candidate',
      },
    };
    const verify = { ...select, _tag: 'VERIFY', candidateRef, candidateHash, chargeRef: selected.terms.chargeRef };
    const verified = yield* run(verify);
    assert.equal(verified._tag, 'VERIFIED', JSON.stringify(verified));
    if (!local) {
      pointStatus = 'CLOSED';
      const closed = yield* run(verify);
      assert.equal(closed._tag, 'BLOCKED');
      assert.equal(closed.reason, 'RESELECT');
      pointStatus = 'OPEN';
    }
    snapshot.postalAddress = { ...postalAddress, addressLine1: 'Changed 2' };
    const changed = yield* run(verify);
    assert.equal(changed._tag, 'RECONFIRM', JSON.stringify(changed));
    assert.equal(verified.terms.pickup.postalAddress.addressLine1, 'Test 1');
    console.log(
      'PASS #1943 #1962 #1990 #1999 simulated',
      kind,
      'discovery, selection, final candidate, wrong point, expiry, address change and retained snapshot',
    );
  }
});
const status = process.argv[2];
assert.ok(['OUTAGE', 'SUPPORTED'].includes(status));
await Effect.runPromise(
  Effect.gen(function* () {
    const client = yield* PgClient.makeClient({ url: Redacted.make(process.env.DATABASE_URL) });
    const db = yield* makeWithDefaults({}).pipe(Effect.provideService(PgClient.PgClient, client));
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* client`select set_config('ontos.tenant_id',${scope.tenantId},true),set_config('ontos.legal_entity_id',${scope.legalEntityId},true)`;
        const store = deliveryConfigurationForTransaction(Object.assign(tx, { scope }));
        const configuration = yield* store.current();
        const {
          providers: [{ route }],
          methods: [config],
        } = configuration;
        const { method } = config;
        assert.equal(route.environment, 'TEST');
        // Explicit #2007 purchase fixture. Never supplied to the public API or persisted as owner facts.
        const now = Date.now(),
          validUntil = method.validUntil;
        yield* proveProfiles(scope, now, validUntil);
        yield* proveHomeBinding(scope, now, validUntil);
        yield* proveLocations(scope, now, validUntil);
        const fixture = ownerFixture(scope, now, validUntil);
        const facts = yield* fixture.checkout();
        const { destination, purchase } = facts;
        const { cart, bundle } = fixture;
        cart.source.revision = 2;
        assert.equal((yield* Effect.flip(fixture.checkout())).reason, 'MISMATCH');
        cart.source.revision = 1;
        const { postalAddress } = bundle.destination;
        bundle.destination.postalAddress = { ...postalAddress, postalCode: '99999' };
        assert.equal((yield* Effect.flip(fixture.checkout())).reason, 'UNVERIFIABLE');
        bundle.destination.postalAddress = postalAddress;
        for (const decision of [bundle.deliveryEvidence, bundle.fulfillmentEvidence]) {
          const { decidedAt } = decision;
          decision.decidedAt = new Date(now + 3600000).toISOString();
          assert.equal((yield* Effect.flip(fixture.checkout())).reason, 'STALE');
          decision.decidedAt = decidedAt;
        }
        console.log(
          'PASS #2007 simulated owner contracts through checkoutFacts, wrong Cart revision, different address and future decisions blocked',
        );
        const targetRef = yield* offerIdentity({
          destination,
          methodRef: method.methodRef,
          methodRevision: method.revision,
          purchase,
          serviceRef: method.serviceRef,
        });
        const check = { operation: 'SERVICE', route, targetRef, now };
        const result = yield* store.recordProviderResult(
          check,
          {
            operation: check.operation,
            route,
            targetRef,
            status,
            observedAt: now,
            validUntil: now + 60000,
            revision: 'proof-' + now,
            packedLimitsRequired: false,
          },
          'proof-' + status,
        );
        assert.equal(result.status, status);
        const decision = yield* store.serviceDecision(targetRef, route.routeRef, route.revision);
        assert.equal(decision.status, status);
        assert.equal(
          yield* store.serviceDecision('offer:' + 'b'.repeat(64), route.routeRef, route.revision),
          undefined,
        );
        const services = yield* deliveryServices(tx);
        assert.equal((yield* services.current()).providers.length, 0, 'TEST route visible on customer read');
        const sources = ownerEvidence({ transaction: (fn) => fn(services) });
        const assess = (address) => evaluateOffer({ configuration, destination: address, facts, now, sources }, config);
        const evaluated = yield* assess(destination);
        if (status === 'SUPPORTED') {
          assert.equal(evaluated.offer?.amountMinor, 9900, JSON.stringify(evaluated));
          assert.equal(evaluated.offer.displayBasis, 'GROSS');
          // Exercise the E30 selection contract with the same explicit fixture and saved TEST configuration.
          const { storefrontId } = purchase;
          const choose = (_tag, selection) =>
            checkoutDelivery(
              { ...scope, trustedStorefrontId: storefrontId },
              { ...fixture.request, _tag, selection },
              configuration,
              { ...sources, checkout: fixture.checkout },
              now,
            );
          const discovery = yield* choose('DISCOVER');
          assert.equal(discovery.offers?.length, 1, JSON.stringify(discovery));
          const [{ methodRef, offerRef, offerRevision, validUntil: expiry }] = discovery.offers;
          const selection = { methodRef, offerRef, offerRevision, validUntil: expiry };
          const verified = yield* choose('VERIFY_PRICE', selection);
          assert.equal(verified._tag, 'PRICE_VERIFIED', JSON.stringify(verified));
          assert.equal(verified.offer.amountMinor, 9900);
          assert.equal((yield* choose('VERIFY_PRICE', { ...selection, offerRevision: 'stale' }))._tag, 'RECONFIRM');
          assert.equal((yield* choose('VERIFY_PRICE', { ...selection, offerRef: 'other' })).reason, 'MISMATCH');
          assert.deepEqual(yield* choose('SELECT', selection), { _tag: 'BLOCKED', reason: 'UNAVAILABLE' });
          console.log(
            'PASS #2007 fixture DISCOVERY to PRICE_VERIFIED, stale RECONFIRM, wrong offer MISMATCH, SELECT blocked. TEST provider excluded from customer reads',
          );
          assert.equal((yield* assess({ ...destination, destinationRef: 'uncovered' })).status, 'UNAVAILABLE');
          console.log(
            'PASS #2007 guest input fixture, persisted common price 9900 minor, other destination unavailable',
          );
        } else assert.equal(evaluated.status, 'UNAVAILABLE', JSON.stringify(evaluated));
        console.log('TEST adapter', status, 'exact decision', decision.status, 'different target absent');
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
);
JS
node --input-type=module - "$status" <<'JS'
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(new URL('./apps/shell-super-app/package.json', import.meta.url))('@playwright/test');
const browser = await chromium.launch();
const origin = 'http://localhost:3020';
try {
  const page = await (await browser.newContext()).newPage();
  for (const [path, data] of [
    ['sign-in', { email: 'demo@test.com', password: 'password1234' }],
    ['legal-entity/switch', { legalEntityId: '71000000-0000-4000-8000-000000000010' }],
  ]) {
    assert.equal(
      (await page.request.post(origin + '/shell-super-app-api/auth/' + path, { headers: { origin }, data })).status(),
      200,
    );
  }
  const payload = page.waitForResponse((r) => r.status() === 200 && r.url().endsWith('/reads/delivery-health'));
  await page.goto(origin + '/en/delivery/diagnostics');
  const {
    alerts: [alert],
  } = await (await payload).json();
  assert.ok(!('credentialRef' in alert));
  await page.getByText(alert.accountRef, { exact: false }).first().waitFor();
  const title = process.argv[2] === 'SUPPORTED' ? 'Recovered' : 'Outage';
  await page.getByRole('heading', { name: title + ' · home · Service availability' }).waitFor();
  await page.getByText('Correlation ID proof-' + process.argv[2]).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /simulation|credentialRef/);
  console.log('PASS diagnostics', title, 'no credential reference');
} finally {
  await browser.close();
}
JS
done
