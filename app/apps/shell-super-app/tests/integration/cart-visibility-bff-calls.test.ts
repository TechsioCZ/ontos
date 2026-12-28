import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  CART_CHANGE_OPERATIONS,
  CART_REQUEST_OPERATIONS,
} from '../../../../packages/commerce-storefront-api-contracts/src/carts.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { decodeHeldCart } from '../support/cart-visibility-world.ts';
import type { Observed } from '../support/cart-visibility-world.ts';
import { cartWorldOptions, seedCartPopulationAuthority } from '../support/commerce-storefront-cart-fixtures.ts';
import { edge, makeWorld } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { bootBrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import type { BrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import type { RelayedCall } from '../support/storefront-acceptance/owner-relay.ts';
import { headerValues, rawRequest } from '../support/storefront-acceptance/raw-http.ts';
import type { RawResponse } from '../support/storefront-acceptance/raw-http.ts';

/*
 * One public request per intent (#1974): the reference Storefront Application, served by its own `modern serve` with its
 * real BFF, is asked for the Guest's add, read, change, price confirmation and remove through its own `/_bff` routes with
 * plain HTTP (a cookie jar kept by the suite, the anti-forgery token the BFF mints, the approved origin); between the BFF
 * and the real D24 sits the harness's recording pass-through, which forwards every byte. Each intent must reach D24 as
 * exactly one request, D24 must record one request for each, and the owners each record names must be the owners of the
 * declared composition. Real: BFF, D24, owners, Cart, Shell, PostgreSQL, SpiceDB. Substituted: the owner seeds (SQL) and the
 * browser (Chromium is not driven: the requests are the ones the page's script would send, written by the suite).
 * Not proven: the number of D24's own hops to one owner (the Shell relays the owners' calls to one another as well, under one
 * credential, so they cannot be told apart from D24's there), and a price confirmation the owners accept (no proposed price
 * terms are seeded; the confirmation sent is refused by the owner, and it is still one request).
 */

const composed = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

const appRoot = new URL('../../../../', import.meta.url).pathname;
const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);
const GUEST_COOKIE = '__Host-ontos-guest';
const CSRF_COOKIE = '__Host-ontos-csrf';
const LOG_RECORD_START = /^(?=\[\d{2}:\d{2}:\d{2}\.\d{3}\] )/mu;
const TokenSchema = Schema.fromJsonString(Schema.Struct({ token: Schema.String }));
const decodeToken = Schema.decodeUnknownSync(TokenSchema);

interface Intent {
  readonly d24: readonly string[];
  readonly name: string;
  readonly status: number;
}

interface Request {
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly method?: string;
  readonly path: string;
}

const d24Line = ({ request }: RelayedCall) => `${request.method} ${request.path.split('?')[0] ?? ''}`;
const etagOf = (answer: RawResponse) => headerValues(answer, 'etag')[0] ?? '';
const lineOf = (answer: RawResponse) => decodeHeldCart(answer.body).lines?.[0]?.lineId ?? '';

const pairOf = (response: RawResponse, name: string) =>
  headerValues(response, 'set-cookie')
    .map((header) => header.split(';')[0] ?? '')
    .find((pair) => pair.startsWith(`${name}=`));

/** The browser's side: a cookie jar and the requests the page's script would send. */
const visitorOf = (boot: BrowserWorld, marketCookie: string) => {
  const jar = new Map<string, string>([['ontos-market', marketCookie]]);
  const absorb = (response: RawResponse) => {
    for (const name of [GUEST_COOKIE, CSRF_COOKIE]) {
      const pair = pairOf(response, name);
      if (pair !== undefined) {
        jar.set(name, pair);
      }
    }
    return response;
  };
  const ask = (init: Request) =>
    rawRequest({
      body: init.body,
      headers: { cookie: [...jar.values()].join('; '), ...init.headers },
      host: boot.deployment.hostHeader(boot.browser.host),
      method: init.method ?? 'GET',
      path: init.path,
      port: boot.deployment.port,
    }).pipe(Effect.map(absorb), Effect.orDie);
  return { ask };
};

/** What D24 itself recorded for each Cart request: the route, the status and the owners it names as called. */
const d24RecordsOf = (transcript: string) =>
  transcript
    .split(LOG_RECORD_START)
    .filter((entry) => entry.includes('Commerce storefront request {') && entry.includes("routeKey: 'cart"))
    .map((entry) => ({
      owners: [
        ...(/ownersCalled: \[(?<listed>[^\]]*)\]/u.exec(entry)?.groups?.['listed'] ?? '').matchAll(
          /'(?<owner>[^']+)'/gu,
        ),
      ].map((found) => found.groups?.['owner'] ?? ''),
      route: /routeKey: '(?<route>[^']+)'/u.exec(entry)?.groups?.['route'] ?? '',
      status: Number(/status: (?<status>\d+)/u.exec(entry)?.groups?.['status'] ?? '0'),
    }));

/** The names a module key of an operation goes by as a process: `commerce.tax` is the `tax` process, `commerce.cart` the `commerce-cart` one. */
const ownerNamesOfOperation = (operation: string) => {
  const moduleKey = operation.includes('.api.')
    ? (operation.split('.api.')[0] ?? '')
    : operation.split('.').slice(0, -1).join('.');
  const dashed = moduleKey.replaceAll('.', '-');
  return [dashed, dashed.replace(/^commerce-/u, '')];
};

const bffCalls = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* bff() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
      const boot = yield* bootBrowserWorld(accessCase, world);
      const { products, relay } = boot;
      const { ask } = visitorOf(boot, `ontos-market=${world.marketId}:${world.companyA}`);
      const observed: Observed = {};
      const intents: Intent[] = [];

      const tokenAnswer = yield* ask({ path: '/_bff/token' });
      expect(tokenAnswer.status, tokenAnswer.body).toBe(200);
      const csrf = decodeToken(tokenAnswer.body).token;
      const change = (init: Request & { readonly key: string }) =>
        ask({
          ...init,
          headers: {
            'content-type': 'application/json',
            'idempotency-key': init.key,
            origin: boot.browser.origin,
            'x-csrf-token': csrf,
            ...init.headers,
          },
        });
      const intent = (name: string, run: Effect.Effect<RawResponse>) =>
        Effect.gen(function* measured() {
          const before = relay.calls().length;
          const answer = yield* run;
          const d24 = relay.calls().slice(before).map(d24Line);
          intents.push({ d24, name, status: answer.status });
          return answer;
        });
      const read = (name: string) => intent(name, ask({ path: '/_bff/carts/current' }));

      const product = products.purchasable;
      const addBody = JSON.stringify({
        additions: [
          {
            productId: product.productId,
            quantity: { amount: '2', unitId: product.unitId },
            variantId: product.variantId,
          },
        ],
      });
      yield* read('read-empty');
      const add = yield* intent(
        'add',
        change({
          body: addBody,
          key: globalThis.crypto.randomUUID(),
          method: 'POST',
          path: '/_bff/carts/current/lines',
        }),
      );
      expect(add.status, add.body).toBe(200);
      const held = yield* read('read');
      expect(held.status, held.body).toBe(200);
      const changed = yield* intent(
        'change',
        change({
          body: JSON.stringify({ quantity: { amount: '3', unitId: product.unitId } }),
          headers: { 'if-match': etagOf(held) },
          key: globalThis.crypto.randomUUID(),
          method: 'PATCH',
          path: `/_bff/carts/current/lines/${lineOf(held)}`,
        }),
      );
      expect(changed.status, changed.body).toBe(200);
      const afterChange = yield* read('read-after-change');
      // The price confirmation names terms no owner proposed in this world: the owner refuses it, but it is still one request.
      const confirmed = yield* intent(
        'confirm-price',
        change({
          body: JSON.stringify({ termsRef: 'terms-that-were-never-proposed' }),
          headers: { 'if-match': etagOf(afterChange) },
          key: globalThis.crypto.randomUUID(),
          method: 'POST',
          path: '/_bff/carts/current/price-confirmation',
        }),
      );
      observed['confirmPriceStatus'] = confirmed.status;
      const beforeRemoval = yield* read('read-before-removal');
      const removed = yield* intent(
        'remove',
        change({
          headers: { 'if-match': etagOf(beforeRemoval) },
          key: globalThis.crypto.randomUUID(),
          method: 'DELETE',
          path: `/_bff/carts/current/lines/${lineOf(beforeRemoval)}`,
        }),
      );
      expect(removed.status, removed.body).toBe(204);

      // Exactly one public D24 request per intent.
      observed['intents'] = intents.map(({ d24, name, status }) => ({ d24: [...d24], name, status }));
      for (const entry of intents) {
        expect(entry.d24, `${entry.name} reaches D24 as one request`).toHaveLength(1);
      }

      // D24's own record: one "Commerce storefront request" for each request the BFF sent, and the owners each names as called
      // are owners of the declared composition (the operations' owners, and the channel's own registry).
      const declaredOwners = new Set([
        'storefront-registry',
        ...[...CART_REQUEST_OPERATIONS, ...CART_CHANGE_OPERATIONS].flatMap(ownerNamesOfOperation),
      ]);
      const records = d24RecordsOf(yield* world.processes.get(edge)?.transcript ?? Effect.succeed(''));
      observed['d24Records'] = records.map(({ owners, route, status }) => ({ owners, route, status }));
      observed['declaredOwners'] = [...declaredOwners];
      expect(records.length, 'D24 recorded one request for each request the BFF sent').toBe(intents.length);
      expect(
        records.flatMap(({ owners }) => owners).filter((owner) => !declaredOwners.has(owner)),
        'an owner D24 asked that its composition does not declare',
      ).toEqual([]);

      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-visibility`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-visibility/bff-calls.json`,
        JSON.stringify(observed, undefined, 2),
      );
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '900 seconds' })(
  'the composed Cart calls per intent',
  (suite) => {
    describe('BFF to D24', () => {
      suite.effect(
        'sends one public D24 request per intent and D24 asks only the owners its composition declares',
        () => bffCalls,
        2_400_000,
      );
    });
  },
);
