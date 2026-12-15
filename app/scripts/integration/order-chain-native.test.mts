import { randomInt } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Cause, Config, Effect, Layer, Option } from 'effect';
import type { Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  OrderChainFailure,
  commitApprovedOrder,
  prepareOrderTerms,
  probePricingContext,
  serveStaffUnits,
  staffSearch,
} from './support/order-chain-native.spec.mts';

/*
 * A business buyer's Order, end to end on native PostgreSQL through each owner's own governed Action, with every owner
 * a real process: Cart, Catalog, Pricing, Customer Context, Party Registry, Storefront Registry, Market Catalog, Tax,
 * Payment Term Catalog and Commerce Order behind the real Shell gateway, and the deployed Commerce Order worker.
 * The buyer's Cart is priced, proposed and approved under its Counterparty's approval hierarchy, finalized by Cart,
 * quoted by Pricing, prepared, revalidated and committed by Commerce Order; its Tax is finalized and its Payment Term
 * resolved by their owners. In the very next staff page after the commit OntOS Search finds the Order by its number,
 * a prefix of it and its buyer's Party name for staff holding the Order and Party reads in the selling company, and
 * nothing at all for staff without the Order read or with another company selected.
 *
 * The run first clones the verified schema into a disposable database and then runs this test again as a child
 * against it (`runStandalonePreproposalNativeTest`), as the native preproposal proofs do.
 */

/** A word of letters only, so the buyer's name is one search token no other record of the run shares. */
const runWord = () =>
  Array.from({ length: 10 }, (_, index) => {
    const letter = String.fromCodePoint(97 + randomInt(26));
    return index === 0 ? letter.toUpperCase() : letter;
  }).join('');

/** `value` of a step that must have produced it. */
const present = <Value,>(value: Value | undefined, stage: string) =>
  value === undefined
    ? Effect.fail(new OrderChainFailure({ detail: 'The step produced nothing', stage }))
    : Effect.succeed(value);

/** The Order chain itself, run by the child against the cloned schema. */
const businessBuyerOrderChain = Effect.gen(function* businessBuyerOrderChain() {
  const { makeRegisteredPreproposalNativeFixture, runRegisteredPreproposalBasisChain } = yield* Effect.promise(
    async () => await import('../../verticals/commerce-customer-context/tests/support/preproposal-basis-native.ts'),
  );
  const word = runWord();
  const fixture = yield* makeRegisteredPreproposalNativeFixture({
    orderChain: { buyerName: `Odběratel ${word}`, prepareTerms: prepareOrderTerms },
  });
  const world = yield* present(fixture.orderChain, 'world');
  const proof = yield* runRegisteredPreproposalBasisChain(fixture);
  const approval = yield* fixture.approveProposal(proof);
  expect(approval.approved.request.status).toBe('APPROVED');
  yield* serveStaffUnits(world);
  // The deployed Commerce Order worker delivers the preparation, proof and consumption work of the chain.
  yield* world.startOrderWorker();

  const probe = (pricing: Schema.Json) =>
    probePricingContext(
      fixture.transport.authorize('pricing-module', 'commerce-customer-context', Option.none()),
      world.buyerPrincipalId,
      pricing,
    ).pipe(Effect.catchCause((cause) => Effect.succeed(`probe failed: ${Cause.pretty(cause).slice(0, 2000)}`)));
  const { committed } = yield* commitApprovedOrder(
    world,
    {
      cartRef: fixture.cart.revised.cart.cartRef,
      cartRevision: fixture.cart.revised.cart.revisionRef.revision,
      requestRef: approval.submitted.request.requestRef,
    },
    probe,
  );
  expect(committed.attempt.status).toBe('COMMITTED');
  const order = yield* present(committed.order ?? undefined, 'committed-order');
  expect(order.orderRef.resourceType).toBe('commerce.order.order');
  const orderId = order.orderRef.resourceId;
  const number = orderId.startsWith('order:') ? orderId.slice('order:'.length) : orderId;

  // The very next staff pages after the commit: no rebuild or catch-up runs in between.
  const search = yield* staffSearch(world);
  const nothing = { hits: [], total: 0 };
  for (const query of [number, number.slice(0, 8)]) {
    expect((yield* search('ordersAndParties', query)).hits, query).toContain(orderId);
    expect((yield* search('ordersOnly', query)).hits, query).toContain(orderId);
    expect(yield* search('partiesOnly', query), query).toEqual(nothing);
  }
  const byBuyer = yield* search('ordersAndParties', word);
  expect(byBuyer.hits).toContain(world.buyerPartyId);
  expect(byBuyer.hits).toContain(orderId);
  expect(yield* search('ordersOnly', word)).toEqual(nothing);
  expect(yield* search('partiesOnly', word)).toEqual({ hits: [world.buyerPartyId], total: 1 });
  for (const query of [number, number.slice(0, 8), word]) {
    expect(yield* search('nothing', query), query).toEqual(nothing);
    expect(yield* search('otherCompany', query), query).toEqual(nothing);
  }
});

/** The run that clones the schema and starts the child (`runStandalonePreproposalNativeTest`). */
const standalone = Effect.gen(function* standaloneOrderChain() {
  const { runStandalonePreproposalNativeTest } = yield* Effect.promise(
    async () => await import('../../verticals/commerce-customer-context/tests/support/preproposal-native-bootstrap.ts'),
  );
  return yield* runStandalonePreproposalNativeTest('order-chain');
});

it.live(
  "commits a business buyer's Order through its owners' Actions and OntOS Search finds it in the next page",
  () =>
    Effect.scoped(
      Effect.gen(function* orderChainProof() {
        const child = yield* Config.Boolean('ONTOS_ORDER_CHAIN_NATIVE').pipe(Config.withDefault(false));
        yield* child ? businessBuyerOrderChain : standalone;
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, FetchHttpClient.layer))),
  { timeout: 1_200_000 },
);
