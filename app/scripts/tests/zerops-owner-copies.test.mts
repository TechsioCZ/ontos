import { PgClient } from '@effect/sql-pg';
import { ConfigProvider, Context, Effect, Layer, Ref } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';

import { scriptedPgClientLayer } from '../../packages/core-runtime/src/testing/scripted-pg-client.ts';
import { testSqlConnection } from '../../packages/core-runtime/tests/support/sql-connection.ts';

import {
  GatewayAssertionRedemptionDatabase as ContextLedger,
  GatewayAssertionRedemptionLive as ContextRedemption,
} from '../../verticals/commerce-customer-context/src/auth/gateway-assertion-redemption-runtime.ts';
import { CommerceEnrollmentContinuation } from '../../verticals/commerce-customer-context/src/enrollment/continuation/enrollment-continuation.ts';
import { CommerceEnrollmentSweptContinuationLive } from '../../verticals/commerce-customer-context/src/workers/enrollment-continuation-sweeper.ts';
import {
  GatewayAssertionRedemptionDatabase as MarketLedger,
  GatewayAssertionRedemptionLive as MarketRedemption,
} from '../../verticals/commerce-market-catalog/src/auth/gateway-assertion-redemption-runtime.ts';
import { GatewayAssertionRedemptionLive as MerchandiseRedemption } from '../../verticals/merchandise/src/auth/gateway-assertion-redemption-runtime.ts';
import {
  GatewayAssertionRedemptionDatabase as PartyLedger,
  GatewayAssertionRedemptionLive as PartyRedemption,
} from '../../verticals/party-registry/src/auth/gateway-assertion-redemption-runtime.ts';
import {
  GatewayAssertionRedemptionDatabase as PricingLedger,
  GatewayAssertionRedemptionLive as PricingRedemption,
} from '../../verticals/pricing/src/auth/gateway-assertion-redemption-runtime.ts';
import { backgroundWorkEnvironment } from '../zerops/http-processes.mts';

const CONTEXT = 'commerce-customer-context';

/**
 * The layers with which the copied owners start their redemption cleanups and the enrollment sweep, over a database and an
 * enrollment journal that only count who asks. Each loop asks within its first minute. The first builds of the staff search,
 * two of Merchandise's among them, are not here: they name their owner by the module key of their index, which
 * zerops-http-processes.test.mts checks for every owner.
 */
const loopsOfCopy = Effect.fnUntraced(function* loopsOfCopy(replica: number) {
  const asked = yield* Ref.make<readonly string[]>([]);
  const ask = (name: string) => Ref.update(asked, (names) => [...names, name]);
  const connection = (name: string) =>
    Effect.succeed(testSqlConnection(() => ask(name).pipe(Effect.as([])))).pipe(
      scriptedPgClientLayer,
      Layer.provideMerge(Reactivity.layer),
    );
  const ledger = (name: string) =>
    connection(name).pipe(
      Layer.build,
      Effect.map((services) => ({ client: Context.get(services, PgClient.PgClient) })),
    );
  const refusal = new Error('No enrollment to continue');
  const journal = Layer.succeed(CommerceEnrollmentContinuation, {
    advance: () => Effect.die(refusal),
    openSweepPass: ask(`${CONTEXT}: enrollment`).pipe(Effect.andThen(Effect.interrupt)),
  });
  yield* Layer.build(
    Layer.mergeAll(
      ContextRedemption.pipe(Layer.provide(Layer.effect(ContextLedger, ledger(CONTEXT)))),
      MarketRedemption.pipe(Layer.provide(Layer.effect(MarketLedger, ledger('commerce-market-catalog')))),
      MerchandiseRedemption.pipe(Layer.provide(connection('merchandise'))),
      PartyRedemption.pipe(Layer.provide(Layer.effect(PartyLedger, ledger('party-registry')))),
      PricingRedemption.pipe(Layer.provide(Layer.effect(PricingLedger, ledger('pricing')))),
      CommerceEnrollmentSweptContinuationLive.pipe(Layer.provide(journal)),
    ),
  ).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(backgroundWorkEnvironment('owners', replica, 2)),
    ),
  );
  yield* TestClock.adjust('1 minute');
  return [...new Set(yield* Ref.get(asked))].toSorted();
});

it.effect('starts every loop of the copied owners once, in the copy that serves the shop', () =>
  Effect.gen(function* loopsOnce() {
    expect(yield* loopsOfCopy(0)).toEqual([]);
    expect(yield* loopsOfCopy(1)).toEqual([
      CONTEXT,
      `${CONTEXT}: enrollment`,
      'commerce-market-catalog',
      'merchandise',
      'party-registry',
      'pricing',
    ]);
  }),
);
