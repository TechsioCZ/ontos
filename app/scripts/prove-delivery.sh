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
servers=()
containers=()
cleanup() {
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
    initializeLocalDevelopment(Effect.succeed(process.env)).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
  ),
);
JS
start cart pnpm --filter @app/commerce-cart dev
start context pnpm dev:commerce-customer-context
start delivery pnpm dev:delivery
start shell pnpm dev:shell
wait_http http://localhost:4125/mf-manifest.json
wait_http http://localhost:3020/en
wait_http http://localhost:4101/.well-known/ontos-module-manifest.json
wait_http http://localhost:4115/.well-known/ontos-module-manifest.json
start composition node scripts/search-local/composition.mts --owners delivery,commerce-cart,commerce-customer-context --port 6041
wait_http http://127.0.0.1:6041/active
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { executeCartDeliveryBasisWithAuthorization as cartBasis } from './packages/commerce-cart-contracts/src/api/cart-delivery-basis-client.ts';
import { executePurchasingContextResolutionWithAuthorization as resolveContext } from './packages/commerce-customer-context-contracts/src/api/purchasing-context-resolution-client.ts';
import { executeDeliveryCheckoutWithAuthorization as checkout } from './verticals/delivery/src/api/delivery-checkout-client.ts';
import { Effect, Redacted } from 'effect';
import { FetchHttpClient } from 'effect/http';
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
    const sc = { tenantId: session.tenantId, legalEntityId };
    const end = Date.now() + 86400000;
    const m = c.methods[0],
      r = c.providers[0];
    Object.assign(m.method, { validUntil: end });
    Object.assign(m.method.geography, { validUntil: end });
    Object.assign(m.method.scopes[0], sc);
    m.method.scopes.push({ ...m.method.scopes[0], channel: 'B2B' });
    Object.assign(m.tariffs[0], sc, { validUntil: end, validFrom: Date.now() - 60000 });
    Object.assign(r.route, sc, { validUntil: end });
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
    const ctx = yield* ownerCallContext(session, 'seed', 'checkout', 'delivery', legalEntityId);
    const response = yield* checkout(
      { _tag: 'DISCOVER', cartRef: 'opaque', cartRevision: '1', purchaseRef: 'purchase', contextRef: 'unissued' },
      Redacted.value(ctx.credential),
      crypto.randomUUID(),
      { baseUrl: ctx.baseUrl, compositionRevision: ctx.compositionRevision },
    );
    assert.deepEqual(response, { _tag: 'BLOCKED', reason: 'MISMATCH' });
    console.log('PASS governed method and route revision 1. Staff without storefront DISCOVER', response);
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
  const page = await login('demo@test.com');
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
  const restricted = await login('nolist@test.com');
  await restricted.goto(origin + '/en/delivery/tariffs');
  await restricted.getByText('You do not have permission to open this module.').waitFor();
  console.log('PASS Shell-only role denied tariff page');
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
import { guest } from './verticals/delivery/tests/support/checkout.ts';
import { checkoutDelivery } from './verticals/delivery/src/domain/checkout.ts';
import { adoptCharge } from './verticals/delivery/src/domain/charge.ts';
import { offerIdentity } from './verticals/delivery/src/domain/revision.ts';
import { evaluateOffer, chargePurchase } from './verticals/delivery/src/domain/offer.ts';
import { ownerEvidence } from './verticals/delivery/src/api/owner-evidence.ts';
import { deliveryServices } from './verticals/delivery/src/api/delivery-services.ts';
const scope = {
  tenantId: '70000000-0000-4000-8000-000000000010',
  legalEntityId: '71000000-0000-4000-8000-000000000010',
};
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
        const purchase = {
          ...guest,
          ...scope,
          validUntil,
          priceMode: { ...guest.priceMode, validUntil },
          occurrences: guest.occurrences.map((o) => ({ ...o, catalog: { ...o.catalog, validUntil } })),
        };
        const destination = {
          kind: 'HOME',
          country: 'CZ',
          destinationRef: 'proof-address',
          sourceRef: 'proof',
          state: 'CURRENT',
          revision: '1',
          validUntil,
        };
        const targetRef = yield* offerIdentity({
          destination,
          methodRef: method.methodRef,
          methodRevision: method.revision,
          purchase,
          serviceRef: method.serviceRef,
        });
        const facts = {
          purchase,
          destination,
          promotionRequired: true,
          goods: {
            displayBasis: 'GROSS',
            purchase: chargePurchase(purchase),
            sellerVatPayer: true,
            sourceRef: 'proof',
            revision: '1',
            validUntil,
          },
        };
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
          const { cartRef, cartRevision, contextRef, purchaseRef, storefrontId } = purchase;
          const choose = (_tag, selection) =>
            checkoutDelivery(
              { ...scope, trustedStorefrontId: storefrontId },
              { _tag, cartRef, cartRevision, contextRef, purchaseRef, selection },
              configuration,
              { ...sources, checkout: () => Effect.succeed(facts) },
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
          assert.equal((yield* choose('SELECT', selection))._tag, 'BLOCKED');
          console.log(
            'PASS #2007 fixture DISCOVERY to PRICE_VERIFIED, stale RECONFIRM, wrong offer MISMATCH, SELECT blocked. TEST provider excluded from customer reads',
          );
          const adoption = {
            current: evaluated.input,
            selected: evaluated.price,
            promotionRequired: true,
            shippingAmountId: 'fixture',
            revision: 1,
          };
          assert.equal(adoptCharge(adoption).reason, 'PROMOTION_UNVERIFIED');
          console.log('PASS fixed offer requires SHIPPING proof even without a voucher');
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
  await page.goto(origin + '/en/delivery/diagnostics');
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
