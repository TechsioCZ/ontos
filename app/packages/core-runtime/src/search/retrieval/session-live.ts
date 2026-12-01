import { Effect, Layer, Option, Ref } from 'effect';
import { createAuthorityToken, RetrievalSession } from './session-internal.ts';
import type { CapabilityIdentity, IssuedRetrievalRanking } from './session-internal.ts';
import type { RetrievalAuthoritySnapshot, RetrievalGroupPolicy } from './contracts.ts';
import { sameReadInput } from './data.ts';
import type { RetrievalReadInput } from './data.ts';
import type { RankedRetrievalGroup } from './merge.ts';

interface IssuedAuthority {
  readonly identity: CapabilityIdentity;
  readonly input: RetrievalReadInput;
  readonly snapshot: RetrievalAuthoritySnapshot;
}
interface SessionState {
  readonly authorities: readonly IssuedAuthority[];
  readonly rankings: readonly { readonly identity: CapabilityIdentity; readonly ranking: IssuedRetrievalRanking }[];
}
const emptyState = (): SessionState => ({ authorities: [], rankings: [] });

/** Composition owner. Install once per request scope; only the Layer is public. */
export const RetrievalSessionLive = Layer.effect(
  RetrievalSession,
  Effect.gen(function* buildRequestSession() {
    const state = yield* Ref.make(emptyState());
    yield* Effect.addFinalizer(() => Ref.set(state, emptyState()));
    return {
      consumeAuthority: Effect.fn('RetrievalSession.consume')(function* consumeIssuedAuthority(
        identity: CapabilityIdentity,
        input: RetrievalReadInput,
      ) {
        const previous = yield* Ref.modify(state, (current) => [
          Option.fromUndefinedOr(current.authorities.find((issued) => issued.identity === identity)),
          { ...current, authorities: current.authorities.filter((issued) => issued.identity !== identity) },
        ]);
        return previous.pipe(
          Option.filter((issued) => sameReadInput(issued.input, input)),
          Option.map((issued) => structuredClone(issued.snapshot)),
        );
      }),
      issueAuthority: Effect.fn('RetrievalSession.issue')(function* issueCurrentAuthority(
        input: RetrievalReadInput,
        snapshot: RetrievalAuthoritySnapshot,
      ) {
        const token = createAuthorityToken();
        yield* Ref.update(state, (current) => ({
          ...current,
          authorities: [
            ...current.authorities,
            { identity: token, input: structuredClone(input), snapshot: structuredClone(snapshot) },
          ],
        }));
        return token;
      }),
      readRanking: Effect.fn('RetrievalSession.ranking')(function* lookupAuthorizedRanking(
        identity: CapabilityIdentity,
      ) {
        const current = yield* Ref.get(state);
        return Option.fromUndefinedOr(current.rankings.find((entry) => entry.identity === identity)).pipe(
          Option.map((entry) => structuredClone(entry.ranking)),
        );
      }),
      rememberRanking: Effect.fn('RetrievalSession.remember')(function* retainAuthorizedRanking(
        groups: readonly RankedRetrievalGroup[],
        policies: readonly RetrievalGroupPolicy[],
      ) {
        const published = structuredClone(groups);
        for (const group of published) {
          for (const hit of group.hits) {
            Object.freeze(hit.evidence);
            Object.freeze(hit.paths);
            Object.freeze(hit);
          }
          Object.freeze(group.hits);
          Object.freeze(group);
        }
        Object.freeze(published);
        yield* Ref.update(state, (current) => ({
          ...current,
          rankings: [
            ...current.rankings,
            { identity: published, ranking: { groups: structuredClone(groups), policies: structuredClone(policies) } },
          ],
        }));
        return published;
      }),
    };
  }),
);
