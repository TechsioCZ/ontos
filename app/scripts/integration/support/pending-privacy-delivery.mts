import { Data, Duration, Effect, Option, Schema } from 'effect';

export const pendingPrivacyDeliveryRows = Schema.Array(
  Schema.Struct({
    delivery_status: Schema.OptionFromNullOr(Schema.String),
    matched: Schema.Boolean,
  }),
);

class PrivacyFixtureDeliveryFailure extends Data.TaggedError('PrivacyFixtureDeliveryFailure')<{
  readonly reason: 'missing-message' | 'duplicate' | 'missing-worker' | 'not-eligible' | 'matcher-timeout';
}> {}

export const awaitEligiblePrivacyFixtureDelivery = <ER, RR, EM, RM>(
  read: Effect.Effect<typeof pendingPrivacyDeliveryRows.Type, ER, RR>,
  match: Effect.Effect<void, EM, RM>,
) =>
  Effect.gen(function* waitForExactAdmittedDelivery() {
    for (;;) {
      const rows = yield* read;
      const [row] = rows;
      if (row === undefined) {
        return yield* new PrivacyFixtureDeliveryFailure({ reason: 'missing-message' });
      }
      if (rows.length !== 1) {
        return yield* new PrivacyFixtureDeliveryFailure({ reason: 'duplicate' });
      }
      if (Option.isSome(row.delivery_status)) {
        const status = row.delivery_status.value;
        if (row.matched && (status === 'pending' || status === 'processing')) {
          return yield* Effect.void;
        }
        return yield* new PrivacyFixtureDeliveryFailure({ reason: 'not-eligible' });
      }
      if (row.matched) {
        return yield* new PrivacyFixtureDeliveryFailure({ reason: 'missing-worker' });
      }
      yield* match;
      yield* Effect.sleep(Duration.millis(50));
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(10),
      orElse: () => new PrivacyFixtureDeliveryFailure({ reason: 'matcher-timeout' }),
    }),
  );
