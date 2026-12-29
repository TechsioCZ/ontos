/**
 * The identity an Action's idempotency is decided on, when it is less than the payload the handler receives.
 *
 * Core fingerprints a request by its normalized payload: the payload encoded through the Action's own schema. A payload
 * may carry proofs of the moment it was sent (a context reference that expires, a receipt sealed at every verification)
 * that the handler must see in full and that are no part of what the caller intended: a retry with the same
 * Idempotency-Key and a fresh proof is the same intent. An Action declares that by annotating its payload schema with
 * `ontos/action-request-identity`, a list of constants: at each named path of the normalized payload that exists, the
 * hash is built from the constant instead of the value. The handler, the policies and the access facts still read the
 * real payload; only the value the request hash is built from is projected to the intent.
 */
import { Result, Schema } from 'effect';

const REQUEST_IDENTITY_ANNOTATION = 'ontos/action-request-identity';

/** A normalized payload or any part of it: the encoded form a schema produced, opaque to Core. */
type NormalizedValue = typeof Schema.Unknown.Type;

const RequestIdentityConstantsSchema = Schema.Array(
  Schema.Struct({ path: Schema.NonEmptyArray(Schema.String), value: Schema.Unknown }),
);
const NormalizedObjectSchema = Schema.Record(Schema.String, Schema.Unknown);
const isNormalizedObject = Schema.is(NormalizedObjectSchema);

const withConstantAt = (root: NormalizedValue, path: readonly string[], value: NormalizedValue): NormalizedValue => {
  const [head, ...rest] = path;
  if (head === undefined) {
    return value;
  }
  if (!isNormalizedObject(root) || !Object.hasOwn(root, head)) {
    return root;
  }
  return { ...root, [head]: withConstantAt(root[head], rest, value) };
};

const declaredConstants = (schema: { readonly ast: Schema.Top['ast'] }) => {
  // Effect puts an annotation of a checked schema on its last check, so that is read as well as the schema's own.
  for (const carrier of [schema.ast.annotations, schema.ast.checks?.at(-1)?.annotations]) {
    const declared = carrier?.[REQUEST_IDENTITY_ANNOTATION];
    if (declared !== undefined) {
      return Result.getOrThrow(Schema.decodeUnknownResult(RequestIdentityConstantsSchema)(declared));
    }
  }
  return [];
};

/** The value an Action's request hash is built from: its normalized payload with the declared constants put in. */
export const requestIdentityOf = (
  schema: { readonly ast: Schema.Top['ast'] },
  normalizedPayload: NormalizedValue,
): NormalizedValue => {
  let identity = normalizedPayload;
  for (const { path, value } of declaredConstants(schema)) {
    identity = withConstantAt(identity, path, value);
  }
  return identity;
};
