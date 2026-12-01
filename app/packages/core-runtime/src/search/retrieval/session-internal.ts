import { Context, Effect, Schema } from 'effect';
import type { Option } from 'effect';
import type { RetrievalAuthoritySnapshot, RetrievalGroupPolicy, UnparsedRetrievalInput } from './contracts.ts';
import type { RetrievalReadInput } from './data.ts';
import type { RankedRetrievalGroup } from './merge.ts';
import { RetrievalBoundaryError } from './errors.ts';

const authorityBrand: unique symbol = Symbol('VerifiedRetrievalAuthority');
export interface VerifiedRetrievalAuthority {
  readonly [authorityBrand]: true;
}
export type CapabilityIdentity = typeof Schema.ObjectKeyword.Type;
export interface IssuedRetrievalRanking {
  readonly groups: readonly RankedRetrievalGroup[];
  readonly policies: readonly RetrievalGroupPolicy[];
}
interface RetrievalSessionService {
  readonly consumeAuthority: (
    identity: CapabilityIdentity,
    input: RetrievalReadInput,
  ) => Effect.Effect<Option.Option<RetrievalAuthoritySnapshot>>;
  readonly issueAuthority: (
    input: RetrievalReadInput,
    snapshot: RetrievalAuthoritySnapshot,
  ) => Effect.Effect<VerifiedRetrievalAuthority, RetrievalBoundaryError>;
  readonly readRanking: (identity: CapabilityIdentity) => Effect.Effect<Option.Option<IssuedRetrievalRanking>>;
  readonly rememberRanking: (
    groups: readonly RankedRetrievalGroup[],
    policies: readonly RetrievalGroupPolicy[],
  ) => Effect.Effect<readonly RankedRetrievalGroup[], RetrievalBoundaryError>;
  readonly run: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | RetrievalBoundaryError, R>;
}
/** Private contextual contract. The owning public Layer retains all state in its scoped closure. */
export class RetrievalSession extends Context.Service<RetrievalSession, RetrievalSessionService>()(
  '@app/core-runtime/search/retrieval/session-internal/RetrievalSession',
) {}

/** Bind public operations to the owning request Scope, including their asynchronous Current read. */
export const withinRetrievalScope = Effect.fn('RetrievalSession.withinScope')(function* runScopedRetrievalOperation<
  A,
  E,
  R,
>(effect: Effect.Effect<A, E, R>) {
  const session = yield* RetrievalSession;
  return yield* session.run(effect);
});

/** A fresh identity is not a grant until the governed composition registers it after the Current read. */
export const createAuthorityToken = (): VerifiedRetrievalAuthority => {
  const token: VerifiedRetrievalAuthority = { [authorityBrand]: true };
  return Object.freeze(token);
};

export const consumeRetrievalAuthority = Effect.fn('RetrievalAuthority.consume')(function* consumeAuthorityCapability(
  token: UnparsedRetrievalInput,
  input: RetrievalReadInput,
) {
  const identity = yield* Schema.decodeUnknownEffect(Schema.ObjectKeyword)(token).pipe(
    Effect.mapError((cause) => new RetrievalBoundaryError({ cause, stage: 'input' })),
  );
  const session = yield* RetrievalSession;
  return yield* session.consumeAuthority(identity, input);
});
