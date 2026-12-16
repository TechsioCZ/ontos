import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { defineScopedRoutine } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { AssortmentPolicyPersistenceUnavailable } from '../../shared/domain/policy-errors.ts';

const CanonicalJsonSchema: Schema.Codec<Schema.Json> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Finite,
    Schema.String,
    Schema.Array(CanonicalJsonSchema),
    Schema.Record(Schema.String, CanonicalJsonSchema),
  ]),
);
const CanonicalJsonRecordSchema = Schema.Record(Schema.String, CanonicalJsonSchema);
const DecisionSetProofPayloadSchema = Schema.Struct({
  fenceToken: Schema.String,
  query: CanonicalJsonSchema,
  rows: Schema.Array(CanonicalJsonSchema),
});
type DecisionSetProofPayload = typeof DecisionSetProofPayloadSchema.Type;
const CanonicalJsonStringSchema = Schema.fromJsonString(CanonicalJsonSchema);

const lockDecisionSetFence = defineScopedRoutine({
  name: 'lock_decision_set_fence',
  ownerModuleKey: 'commerce.assortment',
  parameters: [{ source: 'tenantId', type: 'uuid' }],
  resultSchema: Schema.Struct({ generation: Schema.String }),
  routineKey: 'decision-set.lock-fence',
  schema: 'assortment',
});

const canonicalJson = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) {
    return value.map(canonicalJson);
  }
  if (Schema.is(CanonicalJsonRecordSchema)(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => left.localeCompare(right, 'en'))
        .map(([key, child]) => [key, canonicalJson(child)]),
    );
  }
  return value;
};

const encodeCanonical = (value: Schema.Json) => Schema.encodeEffect(CanonicalJsonStringSchema)(canonicalJson(value));

/** Capture the invariant v1 payload bytes once, without exposing mutable buffers to callers. */
export const prepareDecisionSetProof = Effect.fn('DecisionSetProof.prepare')(function* prepareDecisionSetProof(
  fenceToken: DecisionSetProofPayload['fenceToken'],
  rows: readonly Schema.Json[],
) {
  const fence = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.String))(fenceToken);
  const encodedRows = yield* Effect.forEach(rows, encodeCanonical, { concurrency: 1 });
  const ordered = encodedRows.toSorted((left, right) => left.localeCompare(right, 'en'));
  // Canonical v1 key order: fenceToken, query, rows. Only the query varies by Product.
  const prefix = utf8ToBytes(`{"fenceToken":${fence},"query":`);
  const suffix = utf8ToBytes(`,"rows":[${ordered.join(',')}]}`);
  return Effect.fnUntraced(function* proveQuery(query: Schema.Json) {
    const encoded = yield* encodeCanonical(query);
    const digest = sha256.create().update(prefix).update(utf8ToBytes(encoded)).update(suffix).digest();
    return `v1-${Hex.encode(digest)}`;
  });
});

/**
 * Bind an exact owner query, its complete JSON rows, and the locked tenant fence into one
 * resource identity. Rows are sorted as a set so SQL row order cannot alter proof identity.
 */
export const decisionSetProofResourceId = Effect.fn('DecisionSetProof.decisionSetProofResourceId')(
  function* decisionSetProofResourceId(input: {
    readonly fenceToken: DecisionSetProofPayload['fenceToken'];
    readonly query: Schema.Json;
    readonly rows: readonly Schema.Json[];
  }) {
    const prove = yield* prepareDecisionSetProof(input.fenceToken, input.rows);
    return yield* prove(input.query);
  },
);

type DecisionSetFenceQueryFailure = InstanceType<typeof AssortmentPolicyPersistenceUnavailable>;
type DecisionSetFenceQuery = () => Effect.Effect<
  readonly Readonly<{ readonly generation: string }>[],
  DecisionSetFenceQueryFailure
>;

/** Validate the result of the owner-scoped fence query. */
export const readDecisionSetFenceTokenFromQuery = (readFence: DecisionSetFenceQuery) =>
  readFence().pipe(
    Effect.flatMap((rows) => {
      const generation = rows[0]?.generation;
      return generation === undefined
        ? Effect.fail(
            new AssortmentPolicyPersistenceUnavailable({
              code: 'assortment_policy_persistence_unavailable',
              reason: 'Assortment decision-set proof is temporarily unavailable',
            }),
          )
        : Effect.succeed(generation);
    }),
  );

/** Read and lock the owner fence under the Core-installed tenant scope. */
export const readDecisionSetFenceToken = (transaction: Pick<ScopedTransactionExecutor, 'invoke'>) =>
  readDecisionSetFenceTokenFromQuery(() =>
    transaction.invoke(lockDecisionSetFence, []).pipe(
      Effect.mapError((cause) => {
        const failure = new AssortmentPolicyPersistenceUnavailable({
          code: 'assortment_policy_persistence_unavailable',
          reason: 'Assortment decision-set proof is temporarily unavailable',
        });
        Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
        return failure;
      }),
    ),
  );
