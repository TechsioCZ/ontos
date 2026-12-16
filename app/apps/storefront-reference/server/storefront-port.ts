import { Result, Schema } from 'effect';

const StorefrontPortSchema = Schema.OptionFromUndefinedOr(
  Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ maximum: 65_535, minimum: 1 })),
);

// A plain message: the framework's configuration loader rewrites it, which a schema error refuses.
class InvalidStorefrontPort extends Schema.TaggedError<InvalidStorefrontPort>()('InvalidStorefrontPort', {
  message: Schema.String,
}) {}

/** The configured listening port, none when unset. Anything else, an empty value included, is refused. */
export const readStorefrontPort = (configured?: string) =>
  Schema.decodeUnknownResult(StorefrontPortSchema)(configured).pipe(
    Result.mapError(
      () => new InvalidStorefrontPort({ message: `STOREFRONT_PORT "${configured ?? ''}" is not a TCP port` }),
    ),
  );
