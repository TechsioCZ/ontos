import { Effect, Option, Schema } from 'effect';

/**
 * How an owner's principal authentication refused a call: the caller could not be authenticated, or the owner could not
 * decide. Both are read from the public status of the owner's declared problem; nothing the verifier said travels.
 */
const PublicStatusSchema = Schema.Struct({ status: Schema.Number });
const decodePublicStatus = Schema.decodeUnknownOption(PublicStatusSchema);

const refusalClassOf = <Refusal>(refusal: Refusal) => {
  const status = Option.map(decodePublicStatus(refusal), (decoded) => decoded.status);
  if (Option.contains(status, 401)) {
    return 'unauthenticated';
  }
  return Option.contains(status, 503) ? 'unavailable' : 'refused';
};

/**
 * The owner's record of a governed call it refused at principal authentication. Such a call never reaches the Read or
 * Action runtime, so without this record nothing in the owner's log says it was asked. It names the owner module, the
 * entrypoint and the class of refusal, under the request's correlation and trace identifiers (annotated by the caller of
 * this wrapper); never the credential or the verifier's reason. The answer to the client is unchanged.
 */
export const recordPrincipalRefusal =
  (subject: { readonly key: string; readonly kind: 'Action' | 'Read'; readonly owningModuleKey: string }) =>
  <Value, Refusal, Requirements>(
    authentication: Effect.Effect<Value, Refusal, Requirements>,
  ): Effect.Effect<Value, Refusal, Requirements> =>
    Effect.tapError(authentication, (refusal) =>
      Effect.logWarning(`A governed ${subject.kind} was refused at principal authentication`, {
        owningModuleKey: subject.owningModuleKey,
        refusal: refusalClassOf(refusal),
        [subject.kind === 'Read' ? 'readKey' : 'actionKey']: subject.key,
      }),
    );
