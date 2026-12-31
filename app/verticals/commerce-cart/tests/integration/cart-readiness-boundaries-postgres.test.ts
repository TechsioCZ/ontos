import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import type { WholeCandidatePricingAnswer } from '../../src/services/cart-owner-ports.ts';
import { AdminSql, l1bHarness, l1bTestLive, noCart, principalA, variant } from '../support/cart-l1b-harness.ts';
import { approvingPorts } from '../support/cart-owner-fixtures.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1958 H5 and #1956 H5 against a real PostgreSQL under the request role. The owners are scripted at the Cart's
 * ports of their published answers: Pricing answers the held pre-Tax terms unchanged while TAX no longer verifies them.
 */
const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};

const heldCart = () =>
  Effect.gen(function* makeHeldCart() {
    const h = yield* l1bHarness(services);
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    const issued: WholeCandidatePricingAnswer[] = [];
    const record = (answer: WholeCandidatePricingAnswer) => Effect.sync(() => issued.push(answer));
    const recording: PortOverrides = {
      pricing: { evaluate: (request) => approvingPorts().pricing.evaluate(request).pipe(Effect.tap(record)) },
    };
    const added = yield* h.submit(
      principalA,
      scope,
      noCart,
      { additions: [h.addition(variant(1), '1'), h.addition(variant(2), '2')], kind: 'ADD' },
      recording,
    );
    return { added, h, issued, scope };
  });

const taxOnlyChangeScenario = Effect.gen(function* taxOnlyChange() {
  const { added, h, issued, scope } = yield* heldCart();
  const issuedTerms = issued.flatMap((answer) => (answer.status === 'PRICED' ? [answer.terms] : []));
  expect(issuedTerms.length).toBeGreaterThan(0);
  const asked: unknown[] = [];
  // Pricing states the held terms are still exactly those; only the merchandise Tax can no longer be verified.
  const taxChanged: PortOverrides = {
    pricing: {
      evaluate: (request) =>
        approvingPorts()
          .pricing.evaluate(request)
          .pipe(
            Effect.tap(() => Effect.sync(() => asked.push(request.previousTerms))),
            Effect.map((answer): WholeCandidatePricingAnswer =>
              answer.status === 'PRICED' ? { ...answer, merchandiseTax: 'NOT_ESTABLISHED' } : answer,
            ),
          ),
    },
  };
  const rowsBefore = yield* h.revisionRows(added.cartRef.resourceId);
  const view = yield* h.read(principalA, scope, taxChanged);
  expect(view).toMatchObject({
    readiness: {
      blockers: expect.arrayContaining([expect.objectContaining({ code: 'TAX' })]),
      state: expect.any(String),
    },
    state: 'OPEN_CART',
  });
  const blockers = view.state === 'OPEN_CART' ? (view.readiness?.blockers ?? []) : [];
  // The Tax change neither asks the customer to reconfirm the price nor replaces the terms the Cart holds.
  expect(blockers.map(({ code }) => code)).not.toContain('PRICE_RECONFIRMATION');
  expect(blockers.map(({ code }) => code)).not.toContain('PRICING');
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.every((previous) => previous !== undefined)).toBe(true);
  if (view.state === 'OPEN_CART') {
    expect(yield* h.revisionRows(view.cartRef.resourceId)).toEqual(rowsBefore);
    // Tax verifies again: the same Cart is ready at the very terms it held before the Tax changed.
    const restored = yield* h.read(principalA, scope);
    expect(restored).toMatchObject({ readiness: { blockers: [], state: 'READY' }, revision: view.revision });
  }
});

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'keeps the valid pre-Tax Pricing terms of a held Cart when only the Tax changed: Tax blocks, the price is not asked to be reconfirmed (#1958 H5)',
    () => taxOnlyChangeScenario,
  );

  suite.effect(
    'creates no lifecycle state, Order Acceptance, Approval, Reservation or commitment record when readiness is judged, ready or not (#1956 H5)',
    () =>
      Effect.gen(function* readinessCreatesNothing() {
        const { added, h, scope } = yield* heldCart();
        const admin = yield* AdminSql;
        const footprint = Effect.gen(function* measure() {
          const [rows] = yield* admin<{
            readonly carts: number;
            readonly finals: number;
            readonly revisions: number;
            readonly statuses: readonly string[];
          }>`select
            (select count(*)::int from commerce_cart.carts where tenant_id = ${h.tenantId}) as carts,
            (select count(*)::int from commerce_cart.final_cart_candidates where tenant_id = ${h.tenantId}) as finals,
            (select count(*)::int from commerce_cart.cart_revisions where tenant_id = ${h.tenantId}) as revisions,
            (select coalesce(array_agg(distinct status order by status), '{}') from commerce_cart.cart_revisions where tenant_id = ${h.tenantId}) as statuses`;
          return rows ?? { carts: -1, finals: -1, revisions: -1, statuses: [] };
        });
        const before = yield* footprint;
        const refusing: PortOverrides = {
          pricing: { evaluate: () => Effect.succeed({ reason: 'NOT_PURCHASABLE', status: 'REJECTED' } as const) },
        };
        const ready = yield* h.read(principalA, scope);
        const notReady = yield* h.read(principalA, scope, refusing);
        expect(ready).toMatchObject({ readiness: { state: 'READY' }, state: 'OPEN_CART' });
        expect(notReady).toMatchObject({ readiness: { state: expect.stringMatching(/NOT_READY|UNVERIFIABLE/u) } });
        // Judging readiness changed nothing and the Cart still knows only OPEN: no new state, no commitment-side record.
        expect(yield* footprint).toEqual(before);
        expect(before.statuses).toEqual(['OPEN']);
        expect(before.finals).toBe(0);
        expect(added.cartRef.resourceId).toBeDefined();
        // No table of the Cart's schema is an Approval, a Reservation or an Order Acceptance.
        const owned = yield* admin<{
          readonly name: string;
        }>`select table_name as name from information_schema.tables where table_schema = 'commerce_cart' and table_name ~* '(approval|reserv|acceptance|commitment)'`;
        expect(owned).toEqual([]);
      }),
  );
});
