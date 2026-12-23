import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Predicate, Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import type { CreateRulePayload } from '../actions/policy-administration.ts';

export const CanonicalJsonSchema: Schema.Codec<Schema.Json> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Finite,
    Schema.String,
    Schema.Array(CanonicalJsonSchema),
    Schema.Record(Schema.String, CanonicalJsonSchema),
  ]),
);
const JsonStringSchema = Schema.fromJsonString(CanonicalJsonSchema);
// The codec checks the full tree. Sorting only needs the node kind, not another
// recursive validation of every descendant at each object along its path.
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value);
export const canonicalJson = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) {
    return value.map(canonicalJson);
  }
  if (isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => left.localeCompare(right, 'en'))
        .map(([key, child]) => [key, canonicalJson(child)]),
    );
  }
  return value;
};
const canonicalize = <Value extends object>(value: Value): string => {
  const decoded = Result.getOrThrow(Schema.decodeUnknownResult(CanonicalJsonSchema)(value));
  return Result.getOrThrow(Schema.encodeResult(JsonStringSchema)(canonicalJson(decoded)));
};

export const assortmentMeaningFingerprint = <Value extends object>(value: Value): string => {
  const canonical = canonicalize(value);
  return Hex.encode(sha256(utf8ToBytes(canonical)));
};

export const ruleMeaning = (input: Pick<CreateRulePayload, 'effect' | 'purpose' | 'selector'>) => ({
  effect: input.effect,
  purpose: input.purpose,
  selector: input.selector,
});
