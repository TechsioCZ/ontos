import { Effect, Predicate, Result, Schema } from 'effect';
import { CoreSearchProjectionInvalid } from '../projection.ts';
import { CoreSearchCatchUpCoverageSchema } from './contracts.ts';

type UnparsedCatchUpData = typeof Schema.Unknown.Type;

const invalid = (kind = 'command-data') =>
  new CoreSearchProjectionInvalid({
    cause: { kind },
    code: 'core_search_projection_invalid',
    reason: 'Core Search catch-up command is invalid',
  });

const arrayIndex = /^(?:0|[1-9]\d*)$/u;

const copyMembers = (
  keys: readonly PropertyKey[],
  length: number | undefined,
  descriptorOf: (key: string) => PropertyDescriptor | undefined,
  copyMember: (key: string, value: UnparsedCatchUpData) => Result.Result<void, CoreSearchProjectionInvalid>,
): Result.Result<void, CoreSearchProjectionInvalid> => {
  for (const key of keys) {
    if (!Predicate.isString(key) || (length !== undefined && !(arrayIndex.test(key) && Number(key) < length))) {
      return Result.fail(invalid());
    }
    const descriptor = descriptorOf(key);
    if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, 'value')) {
      return Result.fail(invalid());
    }
    const member = copyMember(key, descriptor.value);
    if (Result.isFailure(member)) {
      return member;
    }
  }
  return Result.void;
};

/** Inspect caller descriptors only; never give a caller accessor a private receiver. */
const copyData = (
  input: UnparsedCatchUpData,
  ancestors: Set<object>,
): Result.Result<unknown, CoreSearchProjectionInvalid> => {
  if (
    input === null ||
    input === undefined ||
    Predicate.isString(input) ||
    Predicate.isBoolean(input) ||
    Predicate.isNumber(input)
  ) {
    return Result.succeed(input);
  }
  if (!Predicate.isObjectKeyword(input) || Predicate.isFunction(input) || ancestors.has(input)) {
    return Result.fail(invalid());
  }
  const array = Array.isArray(input);
  const prototype: unknown = Reflect.getPrototypeOf(input);
  if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) {
    return Result.fail(invalid());
  }
  const arrayLength: unknown = array ? Reflect.getOwnPropertyDescriptor(input, 'length')?.value : undefined;
  const length = Predicate.isNumber(arrayLength) ? arrayLength : undefined;
  const keys = Reflect.ownKeys(input).filter((key) => !array || key !== 'length');
  if (array && keys.length !== length) {
    return Result.fail(invalid());
  }
  const copy: object = array ? [] : { __proto__: null };
  ancestors.add(input);
  const result = copyMembers(
    keys,
    length,
    (key) => Reflect.getOwnPropertyDescriptor(input, key),
    (key, value) =>
      Result.map(copyData(value, ancestors), (member) => {
        Object.defineProperty(copy, key, { configurable: true, enumerable: true, value: member, writable: true });
      }),
  );
  ancestors.delete(input);
  return Result.isFailure(result) ? Result.fail(result.failure) : Result.succeed(copy);
};

export const admitCoreSearchCatchUpCommand = <S extends Schema.Decoder<unknown>>(
  schema: S,
  input: UnparsedCatchUpData,
) =>
  Effect.suspend(() =>
    Effect.fromResult(
      Result.try({
        catch: () => invalid(),
        try: () => copyData(input, new Set()),
      }).pipe(Result.flatMap((result) => result)),
    ),
  ).pipe(
    Effect.flatMap((copy) => {
      const proof = Predicate.isObject(copy) ? Reflect.getOwnPropertyDescriptor(copy, 'coverage') : undefined;
      return proof !== undefined && !Schema.is(CoreSearchCatchUpCoverageSchema)(proof.value)
        ? Effect.fail(invalid())
        : Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' })(copy).pipe(
            Effect.mapError((cause) => invalid(cause._tag)),
          );
    }),
  );
