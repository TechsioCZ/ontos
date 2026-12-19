import {
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
} from '@app/core-runtime/auth/gateway-assertion-redemption';
import { NodeCrypto } from '@effect/platform-node';
import { Clock, Context, Effect, Layer, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { GatewayAssertionRedemptionLive } from '../../api/auth/gateway-assertion-redemption.ts';
import { GatewayAssertionRedemptionDatabase } from '../../src/auth/gateway-assertion-redemption-runtime.ts';
import { scratchDatabase } from '../support/scratch-database.fixture.ts';

it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Channel Publication gateway assertion redemption',
  (suite) => {
    suite.effect('redeems the same assertion exactly once across concurrent transactions', () =>
      Effect.scoped(
        Effect.gen(function* verifyChannelPublicationAssertionRedemption() {
          // A scratch database of its own, dropped with the test, so the shared database keeps no ledger row.
          const { runtime } = yield* scratchDatabase;
          const services = yield* Layer.build(
            GatewayAssertionRedemptionLive.pipe(
              Layer.provide(Layer.succeed(GatewayAssertionRedemptionDatabase, { client: runtime })),
            ),
          );
          const redemption = Context.get(services, GatewayAssertionRedemptionService);
          const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          const jti = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
          const redeem = redemption.consume({
            audience: 'channel-publication',
            expiresAtEpochSeconds: now + 60,
            issuer: 'channel-publication-redemption-fixture',
            jti,
          });
          const attempts = yield* Effect.all([Effect.result(redeem), Effect.result(redeem)], { concurrency: 2 });
          expect(attempts.filter(Result.isSuccess)).toHaveLength(1);
          expect(
            attempts.filter(Result.isFailure).map(({ failure }) => Schema.is(GatewayAssertionReplayError)(failure)),
          ).toEqual([true]);
          expect(Schema.is(GatewayAssertionReplayError)(yield* Effect.flip(redeem))).toBe(true);
        }),
      ),
    );
  },
);
