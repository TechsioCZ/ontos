import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import {
  addBodyOf,
  exerciseCart,
  expectPricedAndVerified,
  platform,
  seeded,
  trail,
} from '../support/commerce-storefront-cart-journey-kit.ts';
import { expectRetailRoles } from '../support/commerce-storefront-real-roles-expect.ts';
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The real Cart journeys of the composed world (E29, #1906, #1915): the production Shell, the real edge, and Cart, TAX,
 * Customer Context, Market Catalog, Catalog, Assortment, Availability, Pricing and Payment Term Catalog as real processes
 * over one case database, with the Tenant's Cart population authority installed by the Cart's own routine. Nothing is
 * stubbed; what a step cannot do, it states as the exact typed refusal of the owner that gave it, and the suite asserts it.
 *
 * Guest: the empty read, the first add (every owner of the candidate answers for real, the Cart's own Action stores the
 * line), the read back, a same-key retry that answers the stored reply, another intent under that key refused, a change of
 * the Quantity and the removal of the line. A retry that presents the Guest session the first reply issued is refused by
 * Customer Context (`issue-guest-session`, action_request_hash_conflict): the edge sends another request under the same
 * derived key; that is the edge's and Customer Context's, not the Cart's (not run here).
 * Retail customer: the signed-in read passes; the first add asks Assortment, Availability, Pricing and TAX for the
 * customer's own admission (E29 Q2, all four 200), then runs the owners for real and the Cart's own Action stores the
 * line; the same lifecycle follows as for a Guest. The Guest-to-Retail transfer is in
 * `commerce-storefront-cart-retail-journey.test.ts`, the Counterparty Buyer in
 * `commerce-storefront-cart-buyer-journey.test.ts`.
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

const addDiagnostic = (calls: Parameters<typeof expectPricedAndVerified>[0]) =>
  calls
    .map(({ owner, path, status }) => {
      const operation =
        /(?:^|\/)(?:reads|actions)\/(?<operation>[a-z][a-z-]+)$/u.exec(path)?.groups?.['operation'] ?? 'other';
      return `${owner}/${operation}:${status}`;
    })
    .join(' → ');

const guestJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* guest() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      const purchase = yield* seeded(accessCase, world);
      const traced = yield* trail(world);
      const bearer = yield* world.accessToken(world.storefront);
      const market = `marketId=${world.marketId}`;
      const paths = () => traced.calls.map(({ path }) => path.replace(/^.*\/(?:reads|actions)\//u, ''));

      // 1. An empty read of a visitor who holds nothing: the real Cart answers, no Cart is created.
      const empty = yield* world.storefrontCall({ bearer, path: `carts/current?${market}` });
      expect({ status: empty.status, text: empty.text }).toMatchObject({
        status: 200,
        text: '{"state":"NO_OPEN_CART"}',
      });

      expect(
        [...new Set(traced.calls.map(({ owner }) => owner))],
        'the empty read asks no owner but the registry',
      ).toEqual(['storefront-registry']);

      // 2. The first add: the Guest continuity is issued inside the request, every owner of the candidate is asked for real
      //    (Pricing prices it, TAX taxes it, the Cart verifies it) and the Cart's own Action stores the line.
      traced.reset();
      const added = { productId: purchase.productId, unitId: purchase.unitId, variantId: purchase.variantId };
      const idempotencyKey = randomUUID();
      const add = yield* world.storefrontCall({
        bearer,
        body: addBodyOf(added, '2'),
        idempotencyKey,
        path: `carts/current/lines?${market}`,
      });
      expect(add.status, addDiagnostic(traced.calls)).toBe(200);
      const issued = traced.calls.find(({ path }) => path.endsWith('issue-guest-session'));
      expect(issued?.status).toBe(200);
      expect(issued?.body).toContain('"continuity":"ISSUED"');
      const quantity = traced.calls.find(({ path }) => path.endsWith('commerce-quantity-resolution'));
      expect(quantity?.body).toContain('COMMERCE_QUANTITY_PERMITTED');
      expect(quantity?.body, 'the Guest holder of the Quantity evidence').toContain('"evidenceRef":"ccc:quantity:');
      const assortment = traced.calls.find(({ path }) => path.endsWith('issue-purchase-eligibility'));
      expect(assortment?.status).toBe(200);
      expect(assortment?.body, "Assortment decides the Guest's PURCHASE for the exact candidate").toContain(
        '"outcome":"ELIGIBLE"',
      );
      expect(paths().some((path) => path.endsWith('current-availability'))).toBe(true);
      yield* expectPricedAndVerified(traced.calls);

      // 3. Read back, retry, conflict, change, remove.
      yield* exerciseCart(world, { added, firstSend: { bearer }, idempotencyKey, market, reply: add.text });
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

const retailJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* retail() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true, true));
      const purchase = yield* seeded(accessCase, world);
      // Core itself assigned the customer's roles at the binding: nothing is granted to the customer by the test.
      yield* expectRetailRoles(accessCase, world);
      const traced = yield* trail(world);
      const bearer = yield* world.accessToken(world.storefront);
      const cookie = yield* signIn(world);
      const read = yield* world.storefrontCall({ bearer, cookie, path: `carts/current?marketId=${world.marketId}` });
      // The customer's context is issued and the candidate verified by the real owners, and the Cart accepts the customer's
      // own session assertion: nothing is open yet.
      expect({ status: read.status, text: read.text }).toMatchObject({ status: 200, text: '{"state":"NO_OPEN_CART"}' });
      const issued = traced.calls.find(({ path }) => path.endsWith('issue-purchase-purpose-context'));
      expect(issued?.body).toContain('PURCHASE_CONTEXT_ISSUED');
      const verified = traced.calls.find(({ path }) => path.endsWith('verify-purchase-candidate'));
      expect(verified?.status).toBe(200);
      const current = traced.calls.find(({ path }) => path.endsWith('reads/current-cart'));
      expect({ body: current?.body, status: current?.status }).toEqual({
        body: '{"state":"NO_OPEN_CART"}',
        status: 200,
      });

      // The first add asks the four admitting owners for the customer's own first hop (E29 Q2), then runs Assortment,
      // Availability, the Price Group resolution, Pricing, TAX and the Cart's verification for real; the Cart's own
      // Action stores the line.
      traced.reset();
      const added = { productId: purchase.productId, unitId: purchase.unitId, variantId: purchase.variantId };
      const idempotencyKey = randomUUID();
      const add = yield* world.storefrontCall({
        bearer,
        body: addBodyOf(added, '2'),
        cookie,
        idempotencyKey,
        path: `carts/current/lines?marketId=${world.marketId}`,
      });
      expect(add.status, addDiagnostic(traced.calls)).toBe(200);
      const admissions = traced.calls.filter(({ path }) => path.endsWith('admit-purchase-candidate'));
      expect(
        admissions
          .map(({ owner, status }) => `${owner}:${status}`)
          .toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(['assortment:200', 'availability:200', 'pricing:200', 'tax:200']);
      const assortment = traced.calls.find(({ path }) => path.endsWith('issue-purchase-eligibility'));
      expect(assortment?.body).toContain('"outcome":"ELIGIBLE"');
      expect(traced.calls.some(({ path }) => path.endsWith('current-availability'))).toBe(true);
      // Customer Context answers Pricing's Price Group resolution of the verified holder.
      const priceGroup = traced.calls.filter(({ path }) => path.endsWith('purchase-price-group-resolution'));
      expect(priceGroup.length > 0 && priceGroup.every(({ status }) => status === 200)).toBe(true);
      yield* expectPricedAndVerified(traced.calls);
      yield* exerciseCart(world, {
        added,
        firstSend: { bearer, cookie },
        idempotencyKey,
        market: `marketId=${world.marketId}`,
        reply: add.text,
      });
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'the composed Cart journeys',
  (suite) => {
    describe('Guest', () => {
      suite.effect(
        'reads an empty Cart, adds a line (Guest session issued, candidate priced and verified), reads it back, answers a same-key retry from the stored reply, refuses another intent under the key, changes the Quantity and removes the line',
        () => guestJourney,
        1_200_000,
      );
    });
    describe('Retail customer', () => {
      suite.effect(
        'reads the Cart with its own assertion, adds a line after the four owners admitted the customer (Q2), reads it back, answers a same-key retry from the stored reply, refuses another intent under the key, changes the Quantity and removes the line',
        () => retailJourney,
        1_200_000,
      );
    });
  },
);
