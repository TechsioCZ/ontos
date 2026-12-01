import { Context, Effect, Schema } from 'effect';
import type { OperationalScope } from '../../operations/context.ts';
import { RetrievalPathSchema, RetrievalReadinessSchema } from './contracts.ts';
import type {
  RetrievalBatch,
  RetrievalCompleteSetEvidence,
  RetrievalHardPredicate,
  RetrievalPath,
  RetrievalRequest,
  RetrievalRerankOrder,
  UnparsedRetrievalInput,
} from './contracts.ts';
import { RetrievalBoundaryError } from './errors.ts';
import type { MergedRetrievalHit, RankedRetrievalGroup } from './merge.ts';

export const RetrievalCapabilitiesSchema = Schema.Array(
  Schema.Struct({
    path: RetrievalPathSchema,
    readiness: RetrievalReadinessSchema,
  }),
).check(
  Schema.makeFilter((capabilities) =>
    new Set(capabilities.map((capability) => capability.path)).size === capabilities.length
      ? undefined
      : 'A retrieval path must have exactly one readiness answer',
  ),
);
export type RetrievalCapabilities = typeof RetrievalCapabilitiesSchema.Type;
export type RetrievalReadinessOutcome =
  | {
      readonly kind: 'ready';
      readonly paths: readonly RetrievalPath[];
      readonly quality: 'requested' | 'permitted-lexical-fallback';
    }
  | { readonly kind: 'disabled' | 'unsupported' | 'unavailable' };

const ReadinessInputSchema = Schema.Struct({
  capabilities: RetrievalCapabilitiesSchema,
  fallback: Schema.Literals(['forbid', 'lexical-preserves-meaning']),
  paths: Schema.NonEmptyArray(RetrievalPathSchema),
});

/** No model activation. Explicit permission is required for a meaning-preserving lexical fallback. */
export const resolveRetrievalReadiness = Effect.fn('Retrieval.readiness')(function* resolveCapabilityReadiness(
  input: UnparsedRetrievalInput,
) {
  const data = yield* Schema.decodeUnknownEffect(ReadinessInputSchema, { onExcessProperty: 'error' })(input).pipe(
    Effect.mapError((cause) => new RetrievalBoundaryError({ cause, stage: 'input' })),
  );
  const capabilities = new Map(data.capabilities.map((capability) => [capability.path, capability.readiness]));
  const states = data.paths.map(
    (path) =>
      ({
        path,
        readiness: capabilities.get(path) ?? { kind: 'unsupported' },
      }) satisfies RetrievalCapabilities[number],
  );
  if (states.some(({ readiness }) => readiness.kind === 'disabled')) {
    return { kind: 'disabled' } satisfies RetrievalReadinessOutcome;
  }
  const failed = states.filter(({ readiness }) => readiness.kind !== 'ready');
  if (failed.length === 0) {
    return { kind: 'ready', paths: data.paths, quality: 'requested' } satisfies RetrievalReadinessOutcome;
  }
  if (
    data.fallback === 'lexical-preserves-meaning' &&
    failed.every(({ path }) => path === 'semantic') &&
    states.some(({ path, readiness }) => path === 'lexical' && readiness.kind === 'ready')
  ) {
    return {
      kind: 'ready',
      paths: data.paths.filter((path) => path !== 'semantic'),
      quality: 'permitted-lexical-fallback',
    } satisfies RetrievalReadinessOutcome;
  }
  return {
    kind: failed.some(({ readiness }) => readiness.kind === 'unavailable') ? 'unavailable' : 'unsupported',
  } satisfies RetrievalReadinessOutcome;
});

export type RetrievalPortFailure = { readonly kind: 'unsupported' } | { readonly kind: 'unavailable' };

/** The actual provider verifies this owner-issued scope handle before matching or ANN/top-k. */
export interface AuthorizedRetrievalCorpus {
  readonly consumer: RetrievalRequest['consumer'];
  readonly enforcedPredicates: readonly RetrievalHardPredicate[];
  readonly handle: string;
  readonly requestBinding: RetrievalRequest['requestBinding'];
  readonly tenantId: RetrievalRequest['tenantId'];
}

/** No default Layer, fake model/provider, AI activation, or inferred owner facts. */
export interface CoreHybridRetrievalReadService {
  readonly authorizeCorpus: (
    scope: OperationalScope,
    request: RetrievalRequest,
  ) => Effect.Effect<AuthorizedRetrievalCorpus, RetrievalPortFailure>;
  readonly capabilities: (
    scope: OperationalScope,
    request: RetrievalRequest,
  ) => Effect.Effect<RetrievalCapabilities, RetrievalPortFailure>;
  readonly readCurrentAuthority: (
    scope: OperationalScope,
    input: { readonly batches: readonly RetrievalBatch[]; readonly request: RetrievalRequest },
  ) => Effect.Effect<UnparsedRetrievalInput, RetrievalPortFailure>;
  /** Validate through readAuthorizedRetrievalGroups before sending these groups to a model. */
  readonly rerank: (
    scope: OperationalScope,
    input: { readonly groups: readonly RankedRetrievalGroup[]; readonly request: RetrievalRequest },
  ) => Effect.Effect<readonly RetrievalRerankOrder[], RetrievalPortFailure>;
  readonly retrieve: (
    scope: OperationalScope,
    input: {
      readonly authorization: AuthorizedRetrievalCorpus;
      readonly limit: number;
      readonly path: RetrievalPath;
      readonly request: RetrievalRequest;
    },
  ) => Effect.Effect<RetrievalBatch, RetrievalPortFailure>;
}

export class CoreHybridRetrievalRead extends Context.Service<CoreHybridRetrievalRead, CoreHybridRetrievalReadService>()(
  '@app/core-runtime/search/retrieval/ports/CoreHybridRetrievalRead',
) {}

export type RetrievalCompleteRead =
  | {
      readonly evidence: RetrievalCompleteSetEvidence;
      readonly kind: 'ready';
      readonly members: readonly MergedRetrievalHit[];
    }
  | { readonly kind: 'unsupported' | 'unavailable' };
