import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import { Effect, Order, PlatformError, Predicate, Schema } from 'effect';
import { Hex } from 'effect/encoding';

const JsonTextSchema = Schema.fromJsonString(Schema.Json);
const unsafeText = (text: string): boolean => text.includes(String.fromCodePoint(0)) || /[\uD800-\uDFFF]/u.test(text);

const maxContainerDepth = 64;

type JsonCandidate = typeof Schema.Unknown.Type;
interface PendingValue {
  readonly depth: number;
  readonly value: JsonCandidate;
}

const isJsonScalar = (value: JsonCandidate) =>
  value === null ||
  Predicate.isBoolean(value) ||
  (Predicate.isString(value) && !unsafeText(value)) ||
  (Predicate.isNumber(value) && Number.isFinite(value));

type JsonContainerCandidate = Parameters<typeof Reflect.ownKeys>[0];

const enqueueChildren = (value: JsonContainerCandidate, depth: number, pending: PendingValue[]) => {
  const array = Array.isArray(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
    return false;
  }
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) {
    return false;
  }
  for (const [index, key] of keys.entries()) {
    if (array && key === 'length') {
      continue;
    }
    if (!Predicate.isString(key) || unsafeText(key) || (array && key !== String(index))) {
      return false;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor?.enumerable !== true || !('value' in descriptor)) {
      return false;
    }
    pending.push({ depth, value: descriptor.value });
  }
  return true;
};

const isStorageJson = (input: JsonCandidate) => {
  const pending: PendingValue[] = [{ depth: 0, value: input }];
  let entry = pending.pop();
  while (entry !== undefined) {
    const { depth, value } = entry;
    if (
      !isJsonScalar(value) &&
      (!Predicate.isObjectKeyword(value) || depth >= maxContainerDepth || !enqueueChildren(value, depth + 1, pending))
    ) {
      return false;
    }
    entry = pending.pop();
  }
  return true;
};

// A depth-bounded preflight also rejects cycles before any recursive codec runs.
export const ConfigurationJsonSchema = Schema.Unknown.check(Schema.makeFilter(isStorageJson)).pipe(
  Schema.decodeTo(Schema.Json),
);

const canonical = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (Predicate.isObjectKeyword(value)) {
    return Object.fromEntries(
      Object.entries<Schema.Json>(value)
        .toSorted(([left], [right]) => Order.String(left, right))
        .map(([key, child]) => [key, canonical(child)]),
    );
  }
  return value;
};

/** Hash admitted storage JSON in canonical key order. */
export const fingerprintConfigurationSection = Effect.fn('CommerceSearch.fingerprintConfigurationSection')(
  function* fingerprintConfigurationSection(value: Schema.Json): Effect.fn.Return<string, PlatformError.PlatformError> {
    const encoded = yield* Schema.decodeUnknownEffect(ConfigurationJsonSchema)(value).pipe(
      Effect.flatMap((admitted) => Schema.encodeEffect(JsonTextSchema)(canonical(admitted))),
      Effect.catchTag('SchemaError', () =>
        Effect.fail(
          PlatformError.systemError({
            _tag: 'Unknown',
            description: 'Configuration encoding failed',
            method: 'encode',
            module: 'Configuration',
          }),
        ),
      ),
    );
    const digest = yield* sha256Bytes(globalThis.crypto, new TextEncoder().encode(encoded), '5 seconds');
    return Hex.encode(digest);
  },
);
