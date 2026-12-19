import { Effect, Fiber, Layer, Match, Option, Ref, Schema, Scope } from 'effect';
import { createAuthorityToken, RetrievalSession } from './session-internal.ts';
import type { CapabilityIdentity, IssuedRetrievalRanking } from './session-internal.ts';
import type { RetrievalAuthoritySnapshot, RetrievalEvidence, RetrievalGroupPolicy } from './contracts.ts';
import {
  CURRENT_EXACT_CODE,
  CODE_PREFIX,
  HISTORICAL_CODE,
  RetrievalGroupPolicySchema,
  RetrievalRankedGroupSchema,
} from './contracts.ts';
import { RetrievalBoundaryError } from './errors.ts';
import { sameReadInput } from './data.ts';
import type { RetrievalReadInput } from './data.ts';
import type { RankedRetrievalGroup } from './merge.ts';

interface IssuedAuthority {
  readonly identity: CapabilityIdentity;
  readonly input: RetrievalReadInput;
  readonly snapshot: RetrievalAuthoritySnapshot;
}
interface OpenSession {
  readonly authorities: readonly IssuedAuthority[];
  readonly kind: 'Open';
  readonly rankings: readonly { readonly identity: CapabilityIdentity; readonly ranking: IssuedRetrievalRanking }[];
}
type SessionState = OpenSession | { readonly kind: 'Closed' };
const permanentlyClosed: SessionState = Object.freeze({ kind: 'Closed' });
const closedSession = () => new RetrievalBoundaryError({ cause: 'Retrieval session closed', stage: 'scope' });
const freezeEvidence = (evidence: RetrievalEvidence): void => {
  Object.freeze(evidence.basis.ref);
  Object.freeze(evidence.basis);
  if (
    (evidence.locator.kind === 'image' || evidence.locator.kind === 'document-page') &&
    evidence.locator.region !== undefined
  ) {
    Object.freeze(evidence.locator.region);
  }
  Object.freeze(evidence.locator);
  if (evidence.kind === CURRENT_EXACT_CODE || evidence.kind === HISTORICAL_CODE || evidence.kind === CODE_PREFIX) {
    Object.freeze(evidence.attributedRef);
  }
  if (evidence.kind === 'lexical') {
    Object.freeze(evidence.slots);
  }
  Object.freeze(evidence);
};
const freezeGroups = (groups: IssuedRetrievalRanking['groups']): void => {
  for (const group of groups) {
    for (const hit of group.hits) {
      for (const evidence of hit.evidence) {
        freezeEvidence(evidence);
      }
      Object.freeze(hit.evidence);
      Object.freeze(hit.ref);
      for (const path of hit.paths) {
        Object.freeze(path.coherentSubject);
        for (const evidence of path.evidence) {
          freezeEvidence(evidence);
        }
        Object.freeze(path.evidence);
        for (const predicate of path.satisfiedPredicates) {
          if (predicate.kind === 'identity') {
            Object.freeze(predicate.ref);
          }
          if (predicate.kind === 'relation') {
            Object.freeze(predicate.from);
            Object.freeze(predicate.to);
          }
          Object.freeze(predicate);
        }
        Object.freeze(path.satisfiedPredicates);
        Object.freeze(path);
      }
      Object.freeze(hit.paths);
      Object.freeze(hit);
    }
    Object.freeze(group.hits);
    Object.freeze(group);
  }
  Object.freeze(groups);
};
const freezeRanking = (ranking: IssuedRetrievalRanking): void => {
  freezeGroups(ranking.groups);
  for (const policy of ranking.policies) {
    Object.freeze(policy.ordinaryPriority);
    Object.freeze(policy);
  }
  Object.freeze(ranking.policies);
  Object.freeze(ranking);
};

/** Composition owner. Install once per request scope; only the Layer is public. */
export const RetrievalSessionLive = Layer.effect(
  RetrievalSession,
  Effect.gen(function* buildRequestSession() {
    const state = yield* Ref.make<SessionState>({ authorities: [], kind: 'Open', rankings: [] });
    const requestScope = yield* Effect.scope;
    const lifetime = yield* Scope.fork(requestScope);
    const scopeClosed = () =>
      Match.value(requestScope.state).pipe(
        Match.tagsExhaustive({ Closed: () => true, Empty: () => false, Open: () => false }),
      );
    // Close admission before the child scope interrupts and awaits in-flight owner reads.
    yield* Effect.addFinalizer(() => Ref.set(state, permanentlyClosed));
    const ensureOpen = Effect.gen(function* checkSessionAdmission() {
      if (scopeClosed() || (yield* Ref.get(state)).kind === 'Closed') {
        return yield* closedSession();
      }
      return yield* Effect.void;
    });
    return {
      consumeAuthority: Effect.fn('RetrievalSession.consume')(function* consumeIssuedAuthority(
        identity: CapabilityIdentity,
        input: RetrievalReadInput,
      ) {
        const previous = yield* Ref.modify(state, (current) =>
          current.kind === 'Closed' || scopeClosed()
            ? [Option.none<IssuedAuthority>(), current]
            : [
                Option.fromUndefinedOr(current.authorities.find((issued) => issued.identity === identity)),
                { ...current, authorities: current.authorities.filter((issued) => issued.identity !== identity) },
              ],
        );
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
        const issued = { identity: token, input: structuredClone(input), snapshot: structuredClone(snapshot) };
        const admitted = yield* Ref.modify(state, (current) =>
          current.kind === 'Closed' || scopeClosed()
            ? [false, current]
            : [true, { ...current, authorities: [...current.authorities, issued] }],
        );
        if (!admitted) {
          return yield* closedSession();
        }
        return token;
      }),
      readRanking: Effect.fn('RetrievalSession.ranking')(function* lookupAuthorizedRanking(
        identity: CapabilityIdentity,
      ) {
        const current = yield* Ref.get(state);
        if (current.kind === 'Closed' || scopeClosed()) {
          return Option.none<IssuedRetrievalRanking>();
        }
        return Option.fromUndefinedOr(current.rankings.find((entry) => entry.identity === identity)).pipe(
          Option.map((entry) => {
            const snapshot = structuredClone(entry.ranking);
            freezeRanking(snapshot);
            return snapshot;
          }),
        );
      }),
      rememberRanking: Effect.fn('RetrievalSession.remember')(function* retainAuthorizedRanking(
        groups: readonly RankedRetrievalGroup[],
        policies: readonly RetrievalGroupPolicy[],
      ) {
        const ranking = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            groups: Schema.Array(RetrievalRankedGroupSchema),
            policies: Schema.Array(RetrievalGroupPolicySchema),
          }),
          { onExcessProperty: 'error' },
        )({ groups, policies }).pipe(Effect.mapError((cause) => new RetrievalBoundaryError({ cause, stage: 'input' })));
        const privateSnapshot = structuredClone(ranking);
        const published = structuredClone(ranking.groups);
        freezeRanking(privateSnapshot);
        freezeGroups(published);
        const admitted = yield* Ref.modify(state, (current) =>
          current.kind === 'Closed' || scopeClosed()
            ? [false, current]
            : [
                true,
                {
                  ...current,
                  rankings: [...current.rankings, { identity: published, ranking: privateSnapshot }],
                },
              ],
        );
        if (!admitted) {
          return yield* closedSession();
        }
        return published;
      }),
      run: Effect.fn('RetrievalSession.run')(function* runWithinRetrievalScope<A, E, R>(
        effect: Effect.Effect<A, E, R>,
      ) {
        yield* ensureOpen;
        const value = yield* Effect.acquireUseRelease(
          effect.pipe(Effect.interruptible, Effect.forkIn(lifetime)),
          Fiber.join,
          Fiber.interrupt,
        );
        yield* ensureOpen;
        return value;
      }),
    };
  }),
);
