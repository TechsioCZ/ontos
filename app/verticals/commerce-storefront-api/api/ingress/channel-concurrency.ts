import { Clock, Config, Context, Effect, HashMap, Layer, Option, Ref, Schema } from 'effect';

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

/**
 * The request rate of one Storefront Client on one instance, unless configured: that many requests at once, refilled
 * evenly over the window. Like the in-flight default it is a conservative choice, not a measurement.
 */
export const DEFAULT_CLIENT_REQUEST_RATE = { requests: 300, windowSeconds: 5 } as const;

const ClientRequestRateSchema = Schema.Struct({
  requests: Schema.Int.check(Schema.isBetween({ maximum: 1_000_000, minimum: 1 })),
  windowSeconds: Schema.Int.check(Schema.isBetween({ maximum: 3600, minimum: 1 })),
});
type ClientRequestRate = typeof ClientRequestRateSchema.Type;

/** Optional deployment configuration: absent means the default, a stated unusable value is an error. */
export const clientRequestRate = Config.schema(
  Schema.fromJsonString(ClientRequestRateSchema),
  'ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT',
).pipe(Config.withDefault(DEFAULT_CLIENT_REQUEST_RATE));

/** The application of a verified storefront access token. Nothing a caller states may be passed here. */
export interface StorefrontClientKey {
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

/** The limits one Storefront Client gets on one instance. */
export interface ClientLimits {
  readonly inFlight: number;
  readonly requestRate: ClientRequestRate;
}

/** The application and Tenant a named limit applies to, as the verified token states them. */
const LimitedStorefrontAppIdSchema = Schema.String.check(Schema.isMinLength(1)).pipe(
  Schema.brand('LimitedStorefrontAppId'),
);
const LimitedTenantIdSchema = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('LimitedTenantId'));

const ClientLimitsEntrySchema = Schema.Struct({
  inFlight: Schema.Int.check(Schema.isGreaterThan(0)),
  requestRate: ClientRequestRateSchema,
  storefrontAppId: LimitedStorefrontAppIdSchema,
  tenantId: LimitedTenantIdSchema,
});

/**
 * Limits of named Storefront Clients instead of the deployment's defaults, for example the dedicated client a capacity
 * run measures with: `[{ "tenantId", "storefrontAppId", "inFlight", "requestRate": { "requests", "windowSeconds" } }]`.
 * Every other client keeps the defaults. Absent means none; a stated unusable value is an error.
 */
export const clientLimitEntries = Config.schema(
  ClientLimitsEntrySchema.pipe(Schema.Array, Schema.fromJsonString),
  'ONTOS_STOREFRONT_CLIENT_LIMITS',
).pipe(Config.withDefault([]));

/** The limits of one verified client: its named entry, or the deployment's defaults. */
export const clientLimitsOf = (
  client: StorefrontClientKey,
  defaults: ClientLimits,
  entries: readonly (typeof ClientLimitsEntrySchema.Type)[],
): ClientLimits => {
  const named = entries.find(
    ({ storefrontAppId, tenantId }) => storefrontAppId === client.storefrontAppId && tenantId === client.tenantId,
  );
  return named === undefined ? defaults : { inFlight: named.inFlight, requestRate: named.requestRate };
};

interface SlotRequest<Refusal, RefusalRequirements> {
  readonly client: StorefrontClientKey;
  readonly limit: number;
  /** Answers a request over the limit; the request itself does not run. */
  readonly refused: Effect.Effect<never, Refusal, RefusalRequirements>;
}

interface RateRequest<Refusal, RefusalRequirements> {
  readonly client: StorefrontClientKey;
  readonly rate: ClientRequestRate;
  /** Answers a request over the rate, told how long until the client has one again; the request does not run. */
  readonly refused: (retryAfterSeconds: number) => Effect.Effect<never, Refusal, RefusalRequirements>;
}

const keyOf = ({ storefrontAppId, tenantId }: StorefrontClientKey): string => `${tenantId}\u0000${storefrontAppId}`;

/** What a client has left of its rate, as of the last request counted. */
interface RateBucket {
  readonly countedAtMillis: number;
  readonly requests: number;
}

/**
 * Takes one request from a bucket refilled evenly since it was last counted; `0` when the bucket had one. A clock
 * stepped back refills nothing and takes nothing away.
 */
const takeFromBucket = (held: RateBucket | undefined, rate: ClientRequestRate, now: number) => {
  const millisPerRequest = (rate.windowSeconds * 1000) / rate.requests;
  const refilled =
    held === undefined
      ? rate.requests
      : Math.min(rate.requests, held.requests + Math.max(0, now - held.countedAtMillis) / millisPerRequest);
  const admitted = refilled >= 1;
  return {
    bucket: { countedAtMillis: now, requests: admitted ? refilled - 1 : refilled },
    retryAfterSeconds: admitted ? 0 : Math.max(1, Math.ceil(((1 - refilled) * millisPerRequest) / 1000)),
  };
};

/** One token bucket per client; an exhausted one refuses instead of queueing the request. */
const withinRate =
  (buckets: Ref.Ref<HashMap.HashMap<string, RateBucket>>) =>
  <Refusal, RefusalRequirements>({ client, rate, refused }: RateRequest<Refusal, RefusalRequirements>) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Ref.modify(buckets, (held) => {
          const key = keyOf(client);
          const { bucket, retryAfterSeconds } = takeFromBucket(
            held.pipe(HashMap.get(key), Option.getOrUndefined),
            rate,
            now,
          );
          return [retryAfterSeconds, HashMap.set(held, key, bucket)];
        }),
      ),
      Effect.flatMap((retryAfterSeconds) => (retryAfterSeconds === 0 ? Effect.void : refused(retryAfterSeconds))),
    );

/**
 * The requests in flight and the request rate per client on this instance. An in-flight entry exists only while its
 * client has a request in flight; a rate bucket stays for each application that has presented a verified token, so
 * both are bounded by what Shell has issued.
 */
const makeClientSlots = Effect.gen(function* clientSlots() {
  const inFlight = yield* Ref.make(HashMap.empty<string, number>());
  const buckets = yield* Ref.make(HashMap.empty<string, RateBucket>());
  const take = (key: string, limit: number) =>
    Ref.modify(inFlight, (held) => {
      const count = held.pipe(
        HashMap.get(key),
        Option.getOrElse(() => 0),
      );
      return count < limit ? [true, HashMap.set(held, key, count + 1)] : [false, held];
    });
  const giveBack = (key: string) =>
    Ref.update(inFlight, (held) => {
      const count = held.pipe(
        HashMap.get(key),
        Option.getOrElse(() => 0),
      );
      return count > 1 ? HashMap.set(held, key, count - 1) : HashMap.remove(held, key);
    });
  return {
    trackedClients: Ref.get(inFlight).pipe(Effect.map(HashMap.size)),
    /** Counts one request against the rate of its client. */
    withinRate: withinRate(buckets),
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
