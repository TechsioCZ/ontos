import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Context, Data, Effect, Option } from 'effect';
import { Hex } from 'effect/encoding';

import { coreSearchStableJson } from '../structured/contracts.ts';

import { representationIdentityKey } from './contracts.ts';
import type { RepresentationGeneration, RepresentationIdentity } from './contracts.ts';
import {
  abandonRepresentationAttempt,
  beginRepresentationAttempt,
  createRepresentation,
  publishRepresentation,
  readRepresentation,
} from './lifecycle.ts';
import type {
  BeginRepresentationAttempt,
  PublishRepresentation,
  RepresentationAttempt,
  RepresentationAttemptLimit,
  RepresentationReadiness,
  RepresentationState,
} from './lifecycle.ts';
import {
  createRepresentationSource,
  observeRepresentationSource,
  representationSourceStateKey,
  restrictRepresentationSource,
} from './source.ts';
import type {
  RepresentationRestriction,
  RepresentationSourceState,
  RepresentationUseObservation,
  SourceTransition,
} from './source.ts';
import type { DeterministicExtractionOutcome } from './text-extraction.ts';

export const RepresentationStoreError = Data.TaggedError('RepresentationStoreError')<{
  readonly reason: 'missing_source' | 'missing_representation' | 'storage_unavailable';
}>;
export type RepresentationStoreFailure = InstanceType<typeof RepresentationStoreError>;

type Source = Pick<RepresentationSourceState, 'basis' | 'scope'>;
type SourceAdmission = RepresentationSourceState['admission'];

/** Stored fence and admission, without the owner's restriction payload. */
export interface StoredRepresentationSource extends Source {
  readonly admission:
    | Exclude<SourceAdmission, { kind: 'restricted' }>
    | { readonly decisionDigest: string; readonly kind: 'restricted' };
  readonly fence: number;
}

export type StoredRepresentationSourceTransition = Omit<SourceTransition, 'source'> & {
  readonly source: StoredRepresentationSource;
};

/** Equality evidence for decisions already validated against this source's scope and resource. */
export const representationRestrictionDigest = (restriction: RepresentationRestriction): string =>
  Hex.encode(sha256(utf8ToBytes(coreSearchStableJson([restriction.decisionRef, restriction.measure]))));

export const toStoredRepresentationSource = (source: RepresentationSourceState): StoredRepresentationSource => {
  const { admission, basis, fence, scope } = source;
  return {
    admission:
      admission.kind === 'restricted'
        ? { decisionDigest: representationRestrictionDigest(admission.restriction), kind: admission.kind }
        : admission,
    basis,
    fence,
    scope,
  };
};

export const processingRepresentationAttempt = (state: RepresentationState): RepresentationAttempt | undefined =>
  state.processing.kind === 'processing'
    ? {
        attemptNumber: state.attempts,
        identityKey: representationIdentityKey(state.identity),
        sourceFence: state.processing.sourceFence,
      }
    : undefined;

type StoreEffect<A> = Effect.Effect<A, RepresentationStoreFailure>;

/** Internal worker port. Only read returns evidence, gated by fresh authority and the requested generation. */
export interface CoreSearchRepresentationStore {
  readonly abandon: (identity: RepresentationIdentity, attempt: RepresentationAttempt) => StoreEffect<boolean>;
  readonly begin: (
    identity: RepresentationIdentity,
    observation: RepresentationUseObservation,
  ) => StoreEffect<
    | { readonly attempt: RepresentationAttempt; readonly kind: 'started' }
    | {
        readonly kind: 'unready';
        readonly reason: Extract<BeginRepresentationAttempt, { kind: 'unready' }>['reason'];
      }
  >;
  readonly ensureRepresentation: (
    identity: RepresentationIdentity,
    limit: RepresentationAttemptLimit,
  ) => StoreEffect<void>;
  readonly ensureSource: (source: Source) => StoreEffect<StoredRepresentationSource>;
  /** Absence is not a storage failure; lookup never initializes a source. */
  readonly lookupSource: (source: Source) => StoreEffect<Option.Option<StoredRepresentationSource>>;
  readonly observe: (
    source: Source,
    expectedFence: number,
    observation: RepresentationUseObservation,
  ) => StoreEffect<StoredRepresentationSourceTransition>;
  /** Recovery callers must already hold exclusive recovery authority before acting on this token. */
  readonly processingAttempt: (identity: RepresentationIdentity) => StoreEffect<RepresentationAttempt | undefined>;
  readonly publish: (
    identity: RepresentationIdentity,
    attempt: RepresentationAttempt,
    observation: RepresentationUseObservation,
    outcome: DeterministicExtractionOutcome,
  ) => StoreEffect<
    | { readonly kind: 'published' | 'settled' }
    | { readonly kind: 'rejected'; readonly reason: Extract<PublishRepresentation, { kind: 'rejected' }>['reason'] }
  >;
  readonly read: (
    identity: RepresentationIdentity,
    observation: RepresentationUseObservation,
    generation: RepresentationGeneration,
  ) => StoreEffect<RepresentationReadiness>;
  readonly restrict: (
    source: Source,
    expectedFence: number,
    restriction: RepresentationRestriction,
  ) => StoreEffect<StoredRepresentationSourceTransition>;
}

export class CoreSearchRepresentationStoreTag extends Context.Service<
  CoreSearchRepresentationStoreTag,
  CoreSearchRepresentationStore
>()('@app/core-runtime/search/representations/store/CoreSearchRepresentationStoreTag') {}

/** Every lookup, transition and replacement completes in one synchronous Effect step. */
export const makeInMemoryRepresentationStore = (): CoreSearchRepresentationStore => {
  const sources = new Map<string, RepresentationSourceState>();
  const representations = new Map<string, RepresentationState>();

  const withSource = <A>(
    source: Source,
    apply: (current: RepresentationSourceState, key: string) => A,
  ): StoreEffect<A> =>
    Effect.suspend(() => {
      const key = representationSourceStateKey(source);
      const current = sources.get(key);
      return current === undefined
        ? Effect.fail(new RepresentationStoreError({ reason: 'missing_source' }))
        : Effect.succeed(apply(current, key));
    });

  const withRepresentation = <A>(
    identity: RepresentationIdentity,
    apply: (state: RepresentationState, source: RepresentationSourceState, key: string) => A,
  ): StoreEffect<A> =>
    Effect.suspend(() => {
      const source = sources.get(representationSourceStateKey({ basis: identity.source, scope: identity.scope }));
      const key = representationIdentityKey(identity);
      const state = representations.get(key);
      if (source === undefined || state === undefined) {
        return Effect.fail(new RepresentationStoreError({ reason: 'missing_representation' }));
      }
      return Effect.succeed(apply(state, source, key));
    });

  const transitionSource = (source: Source, transition: (current: RepresentationSourceState) => SourceTransition) =>
    withSource(source, (current, key) => {
      const result = transition(current);
      sources.set(key, result.source);
      return structuredClone({ kind: result.kind, source: toStoredRepresentationSource(result.source) });
    });

  return {
    abandon: (identity, attempt) =>
      withRepresentation(identity, (state, _source, key) => {
        const next = abandonRepresentationAttempt(state, attempt);
        representations.set(key, next);
        return state !== next;
      }),
    begin: (identity, observation) =>
      withRepresentation(identity, (state, source, key) => {
        const result = beginRepresentationAttempt(state, source, observation);
        representations.set(key, result.state);
        return result.kind === 'started'
          ? ({ attempt: result.attempt, kind: result.kind } as const)
          : ({ kind: result.kind, reason: result.reason } as const);
      }),
    ensureRepresentation: (identity, limit) =>
      withSource({ basis: identity.source, scope: identity.scope }, () => {
        const key = representationIdentityKey(identity);
        if (!representations.has(key)) {
          representations.set(key, createRepresentation(identity, limit));
        }
      }),
    ensureSource: (source) =>
      Effect.sync(() => {
        const key = representationSourceStateKey(source);
        const current = sources.get(key) ?? createRepresentationSource(source.scope, source.basis);
        sources.set(key, current);
        return structuredClone(toStoredRepresentationSource(current));
      }),
    lookupSource: (source) =>
      Effect.sync(() =>
        Option.map(Option.fromUndefinedOr(sources.get(representationSourceStateKey(source))), (current) =>
          structuredClone(toStoredRepresentationSource(current)),
        ),
      ),
    observe: (source, expectedFence, observation) =>
      transitionSource(source, (current) => observeRepresentationSource(current, expectedFence, observation)),
    processingAttempt: (identity) =>
      Effect.sync(() => {
        const state = representations.get(representationIdentityKey(identity));
        return state === undefined ? undefined : processingRepresentationAttempt(state);
      }),
    publish: (identity, attempt, observation, outcome) =>
      withRepresentation(identity, (state, source, key) => {
        const result = publishRepresentation(state, attempt, source, observation, outcome);
        representations.set(key, result.state);
        return result.kind === 'rejected'
          ? ({ kind: result.kind, reason: result.reason } as const)
          : { kind: result.kind };
      }),
    read: (identity, observation, generation) =>
      withRepresentation(identity, (state, source) => readRepresentation(state, source, observation, generation)),
    restrict: (source, expectedFence, restriction) =>
      transitionSource(source, (current) => restrictRepresentationSource(current, expectedFence, restriction)),
  };
};
