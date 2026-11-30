import { Config, Context, Effect, HashMap, Layer, Option, Ref, Schema } from 'effect';

/**
 * The most requests one Storefront Client may have in flight on one instance of the edge, unless configured. It is a
 * conservative choice, not a measurement: many times what one request needs, and small enough that one application
 * cannot queue unbounded work. A deployment sets its own value from measurement.
 */
export const DEFAULT_CLIENT_IN_FLIGHT_LIMIT = 32;

/** Optional deployment configuration: absent means the default, a stated unusable value is an error. */
export const clientInFlightLimit = Config.schema(
  Schema.Int.check(Schema.isGreaterThan(0)),
  'ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT',
).pipe(Config.withDefault(DEFAULT_CLIENT_IN_FLIGHT_LIMIT));

/** The application of a verified storefront access token. Nothing a caller states may be passed here. */
export interface StorefrontClientKey {
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

interface SlotRequest<Refusal, RefusalRequirements> {
  readonly client: StorefrontClientKey;
  readonly limit: number;
  /** Answers a request over the limit; the request itself does not run. */
  readonly refused: Effect.Effect<never, Refusal, RefusalRequirements>;
}

const keyOf = ({ storefrontAppId, tenantId }: StorefrontClientKey): string => `${tenantId}\u0000${storefrontAppId}`;

/**
 * The requests in flight per client on this instance. An entry exists only while its client has a request in flight,
 * so the memory held is bounded by the requests the instance is serving.
 */
const makeClientSlots = Effect.map(Ref.make(HashMap.empty<string, number>()), (inFlight) => {
  const take = (key: string, limit: number) =>
    Ref.modify(inFlight, (held) => {
      const count = Option.getOrElse(HashMap.get(held, key), () => 0);
      return count < limit ? [true, HashMap.set(held, key, count + 1)] : [false, held];
    });
  const giveBack = (key: string) =>
    Ref.update(inFlight, (held) => {
      const count = Option.getOrElse(HashMap.get(held, key), () => 0);
      return count > 1 ? HashMap.set(held, key, count - 1) : HashMap.remove(held, key);
    });
  return {
    trackedClients: Ref.get(inFlight).pipe(Effect.map(HashMap.size)),
    /** Runs a request in a slot of its client, given back however the request ends. */
    withSlot:
      <Refusal, RefusalRequirements>({ client, limit, refused }: SlotRequest<Refusal, RefusalRequirements>) =>
      <Value, Failure, Requirements>(request: Effect.Effect<Value, Failure, Requirements>) => {
        const key = keyOf(client);
        return Effect.acquireUseRelease(
          take(key, limit),
          (taken): Effect.Effect<Value, Failure | Refusal, Requirements | RefusalRequirements> =>
            taken ? request : refused,
          (taken) => (taken ? giveBack(key) : Effect.void),
        );
      },
  };
});

/** One per running instance: every route group of the edge must be provided this same layer. */
export class ChannelClientSlots extends Context.Service<ChannelClientSlots, Effect.Success<typeof makeClientSlots>>()(
  '@app/commerce-storefront-api/api/ingress/channel-concurrency/ChannelClientSlots',
) {}

export const ChannelClientSlotsLive = Layer.effect(ChannelClientSlots, makeClientSlots);
