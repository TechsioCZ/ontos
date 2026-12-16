import { Config, Effect, Option, Record as Rec, Redacted, Result, Schema } from 'effect';
import { Base64 } from 'effect/encoding';

const customer = 'commerce-customer-context';
const storefront = 'commerce-storefront-api';
export const worker = 'outbox-worker-host';

// Effect's Node spawner deletes undefined overrides from an inherited environment.
const marketSettings = [
  'ONTOS_PURCHASING_CONTEXT_KEY',
  'ONTOS_STOREFRONT_CURSOR_KEY',
  'ONTOS_STOREFRONT_ROUTE_LIMITS',
] as const;
export const withoutDemoMarketSettings = Rec.fromIterableWith(marketSettings, (key) => [key, undefined]);

class DemoMarketConfigurationError extends Schema.TaggedError<DemoMarketConfigurationError>()(
  'DemoMarketConfigurationError',
  { message: Schema.String },
) {}

const required = (variable: keyof typeof withoutDemoMarketSettings, valid: (value: string) => boolean) => {
  const invalid = () => new DemoMarketConfigurationError({ message: `Missing or invalid ${variable}` });
  return Config.Redacted(variable).pipe(
    Effect.mapError(invalid),
    Effect.filterOrFail((value) => valid(Redacted.value(value)), invalid),
  );
};

const key = (value: string) => {
  const bytes = Base64.decode(value);
  return Result.isSuccess(bytes) && bytes.success.length === 32 && Base64.encode(bytes.success) === value;
};

/** Resolve once before migration; launch only with the values checked for this release. */
export const demoMarketEnvironment = Effect.fn('Demo.marketEnvironment')(function* demoMarketEnvironment(
  modules: readonly string[],
  workerOwners: readonly string[],
) {
  const environments = new Map<string, Record<string, Redacted.Redacted<string>>>();
  if (modules.includes(customer)) {
    const settings = { ONTOS_PURCHASING_CONTEXT_KEY: yield* required('ONTOS_PURCHASING_CONTEXT_KEY', key) };
    environments.set(customer, settings);
    if (workerOwners.includes(customer)) {
      environments.set(worker, settings);
    }
  }
  if (modules.includes(storefront)) {
    const decode = yield* Effect.promise(async () => {
      const { ChannelRouteLimitsSchema } = await import('@app/commerce-storefront-api-contracts/deployment');
      return Schema.decodeUnknownOption(Schema.fromJsonString(ChannelRouteLimitsSchema), {
        onExcessProperty: 'error',
      });
    });
    const purchasing = environments.get(customer)?.['ONTOS_PURCHASING_CONTEXT_KEY'];
    const cursor = yield* required(
      'ONTOS_STOREFRONT_CURSOR_KEY',
      (value) => key(value) && (purchasing === undefined || Redacted.value(purchasing) !== value),
    );
    environments.set(storefront, {
      ONTOS_STOREFRONT_CURSOR_KEY: cursor,
      ONTOS_STOREFRONT_ROUTE_LIMITS: yield* required('ONTOS_STOREFRONT_ROUTE_LIMITS', (value) =>
        Option.isSome(decode(value)),
      ),
    });
  }
  return environments;
});
