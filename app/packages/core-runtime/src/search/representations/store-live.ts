import type { SQL } from 'drizzle-orm';
import { Effect, Option, Result, Schema } from 'effect';

import type { DatabaseIdentityEnrollment } from '../../db/database-identities.ts';
import { installOperationalScope } from '../../db/scoped-transaction.ts';
import type { CoreTransaction } from '../../db/types.ts';
import type { OperationalScope } from '../../operations/context.ts';
import { coreSearchTransactionRunner } from '../persistence.ts';
import type { CoreSearchPersistenceDatabase } from '../persistence.ts';
import { coreSearchStableJson } from '../structured/contracts.ts';
import {
  ExtractedTextFragmentSchema,
  representationIdentityKey,
  RepresentationIdentitySchema,
  RepresentationScopeSchema,
  RepresentationSourceBasisSchema,
} from './contracts.ts';
import type { RepresentationIdentity, RepresentationScope } from './contracts.ts';
import {
  abandonRepresentationAttempt,
  beginRepresentationAttempt,
  publishRepresentation,
  readRepresentation,
  RepresentationAttemptLimitSchema,
} from './lifecycle.ts';
import type { RepresentationAttempt, RepresentationState } from './lifecycle.ts';
import {
  createRepresentationSource,
  observeRepresentationSource,
  representationSourceStateKey,
  restrictRepresentationSource,
} from './source.ts';
import type { RepresentationSourceState, RepresentationUseObservation } from './source.ts';
import { representationStoreStatements as statements } from './store-sql.ts';
import {
  processingRepresentationAttempt,
  representationRestrictionDigest,
  RepresentationStoreError,
  toStoredRepresentationSource,
} from './store.ts';
import type {
  CoreSearchRepresentationStore,
  StoredRepresentationSource,
  StoredRepresentationSourceTransition,
} from './store.ts';

const strict = { onExcessProperty: 'error' } as const;
const natural = Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 }));
const invalidatedState = 'invalidated';
const invalidated = Schema.Literal(invalidatedState);
const unavailableKind = Schema.Literal('unavailable');
const restrictedKind = Schema.Literal('restricted');
const ready = Schema.Literal('ready');
const sourceRestricted = 'source_restricted';
const sourceSnapshot = Schema.fromJsonString(
  Schema.Struct({
    admission: Schema.Union([
      Schema.Struct({ kind: Schema.Literal('current'), ownerEvidenceRef: Schema.String }),
      Schema.Struct({ kind: unavailableKind }),
      Schema.Struct({ kind: invalidated }),
      Schema.Struct({ decisionDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)), kind: restrictedKind }),
    ]),
    basis: RepresentationSourceBasisSchema,
    fence: natural,
    scope: RepresentationScopeSchema,
  }),
);
const representationSnapshot = Schema.fromJsonString(
  Schema.Struct({
    attemptLimit: RepresentationAttemptLimitSchema,
    attempts: natural,
    identity: RepresentationIdentitySchema,
    processing: Schema.Union([
      Schema.Struct({ kind: Schema.Literal('pending') }),
      Schema.Struct({ kind: Schema.Literal('processing'), sourceFence: natural }),
      Schema.Struct({
        content: Schema.Struct({
          fragments: Schema.Array(ExtractedTextFragmentSchema),
          kind: Schema.Literal('text_extraction'),
          provenance: Schema.Literal('machine_extraction'),
        }),
        kind: ready,
        sourceFence: natural,
      }),
      Schema.Struct({ kind: Schema.Literal('unsupported'), reason: Schema.String }),
      Schema.Struct({ kind: Schema.Literal('failed'), reason: Schema.String, retryable: Schema.Boolean }),
      Schema.Struct({ kind: invalidated, reason: Schema.String }),
    ]),
  }).check(
    Schema.makeFilter(({ attemptLimit, attempts, processing }) =>
      attempts <= attemptLimit && (attempts > 0 || (processing.kind !== 'ready' && processing.kind !== 'processing'))
        ? undefined
        : 'Inconsistent representation attempt state',
    ),
  ),
);

const unavailable = () => new RepresentationStoreError({ reason: 'storage_unavailable' });
const missingSource = () => new RepresentationStoreError({ reason: 'missing_source' });
const missingRepresentation = () => new RepresentationStoreError({ reason: 'missing_representation' });
const readSourceRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ source: sourceSnapshot })), strict);
const readRepresentationRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      representation: representationSnapshot,
      source: sourceSnapshot,
    }),
  ),
  strict,
);
// Discard driver and decoder diagnostics: they may contain document text.
const boundedStorage = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.result,
    Effect.flatMap((result) =>
      Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.fail(unavailable()),
    ),
  );
const execute = (tx: CoreTransaction, statement: SQL) => boundedStorage(tx.execute(statement, 'objects'));
const sourceOf = (identity: RepresentationIdentity) => ({ basis: identity.source, scope: identity.scope });
type Source = ReturnType<typeof sourceOf>;

const lookupSource = Effect.fn('Representations.lookupSource')(function* lookupSource(
  tx: CoreTransaction,
  key: Source,
) {
  const [row, extra] = yield* execute(tx, statements.readSource(key)).pipe(
    Effect.flatMap(readSourceRows),
    boundedStorage,
  );
  if (
    row !== undefined &&
    (extra !== undefined || representationSourceStateKey(row.source) !== representationSourceStateKey(key))
  ) {
    return yield* unavailable();
  }
  return row?.source;
});

const readSource = (tx: CoreTransaction, key: Source) =>
  lookupSource(tx, key).pipe(
    Effect.flatMap((source) => (source === undefined ? Effect.fail(missingSource()) : Effect.succeed(source))),
  );

const executeInsert = (source: Source) => (tx: CoreTransaction) =>
  execute(tx, statements.insertSource(source.scope, source.basis)).pipe(
    Effect.map((rows) =>
      rows.length === 1
        ? toStoredRepresentationSource(createRepresentationSource(source.scope, source.basis))
        : undefined,
    ),
  );

const readState = Effect.fn('Representations.readState')(function* readState(
  tx: CoreTransaction,
  identity: RepresentationIdentity,
) {
  const [row, extra] = yield* execute(tx, statements.readRepresentation(identity)).pipe(
    Effect.flatMap(readRepresentationRows),
    boundedStorage,
  );
  if (
    row !== undefined &&
    (extra !== undefined ||
      representationSourceStateKey(row.source) !== representationSourceStateKey(sourceOf(identity)) ||
      representationIdentityKey(row.representation.identity) !== representationIdentityKey(identity))
  ) {
    return yield* unavailable();
  }
  return row;
});

const requireState = (tx: CoreTransaction, identity: RepresentationIdentity) =>
  readState(tx, identity).pipe(
    Effect.flatMap((row) => (row === undefined ? Effect.fail(missingRepresentation()) : Effect.succeed(row))),
  );

type StoredState = Effect.Success<ReturnType<typeof requireState>>;

const readChangedState = (tx: CoreTransaction, identity: RepresentationIdentity, previous: StoredState) =>
  requireState(tx, identity).pipe(
    Effect.flatMap((next) =>
      coreSearchStableJson(next) === coreSearchStableJson(previous) ? Effect.fail(unavailable()) : Effect.succeed(next),
    ),
  );

const writeState = (
  tx: CoreTransaction,
  source: StoredRepresentationSource,
  previous: RepresentationState,
  next: RepresentationState,
) =>
  previous === next
    ? Effect.succeed(true)
    : execute(tx, statements.compareAndSetRepresentation(source, previous, next)).pipe(
        Effect.map((rows) => rows.length === 1),
      );

const writeSource = Effect.fn('Representations.writeSource')(function* writeSource(
  tx: CoreTransaction,
  previous: StoredRepresentationSource,
  next: StoredRepresentationSourceTransition,
): Effect.fn.Return<StoredRepresentationSourceTransition, InstanceType<typeof RepresentationStoreError>> {
  if (coreSearchStableJson(previous) === coreSearchStableJson(next.source)) {
    return next;
  }
  const rows = yield* execute(tx, statements.compareAndSetSource(previous, next.source));
  return rows.length === 1 ? next : { kind: 'conflict', source: yield* readSource(tx, previous) };
});

const isAttempt = (state: RepresentationState, expected: RepresentationAttempt) => {
  const current = processingRepresentationAttempt(state);
  return (
    current?.attemptNumber === expected.attemptNumber &&
    current.identityKey === expected.identityKey &&
    current.sourceFence === expected.sourceFence
  );
};

type BeginResult = Effect.Success<ReturnType<CoreSearchRepresentationStore['begin']>>;
type BeginBarrier = Extract<BeginResult, { kind: 'unready' }>;
const sourceChanged = 'source_changed';
const invalidationReason = 'source_fence_changed';

const checkBegin = (
  { representation, source }: { representation: RepresentationState; source: StoredRepresentationSource },
  observation: RepresentationUseObservation,
  expectedFence: number,
) => {
  if (source.admission.kind === 'restricted') {
    return { kind: 'unready', reason: sourceRestricted } as const;
  }
  if (source.fence !== expectedFence) {
    return { kind: 'unready', reason: sourceChanged } as const;
  }
  return beginRepresentationAttempt(representation, { ...source, admission: source.admission }, observation);
};

/** Processing needs a non-mutating lookup and a creation result that distinguishes the insert winner. */
export type RepresentationProcessingStore = Omit<CoreSearchRepresentationStore, 'begin'> & {
  readonly begin: (
    identity: RepresentationIdentity,
    observation: RepresentationUseObservation,
    expectedFence?: number,
  ) => ReturnType<CoreSearchRepresentationStore['begin']>;
  readonly beginBarrier: (
    identity: RepresentationIdentity,
    observation: RepresentationUseObservation,
    expectedFence: number,
  ) => Effect.Effect<Option.Option<BeginBarrier>, InstanceType<typeof RepresentationStoreError>>;
  readonly insertSource: (
    source: Source,
  ) => Effect.Effect<Option.Option<StoredRepresentationSource>, InstanceType<typeof RepresentationStoreError>>;
  readonly lookupSource: (
    source: Source,
  ) => Effect.Effect<Option.Option<StoredRepresentationSource>, InstanceType<typeof RepresentationStoreError>>;
};

/** Each operation owns its transaction; the trusted operational scope never comes from the representation request. */
export const makeRepresentationStoreLive = (
  database: CoreSearchPersistenceDatabase,
  { authority, enrollment }: { readonly authority: OperationalScope; readonly enrollment: DatabaseIdentityEnrollment },
): RepresentationProcessingStore => {
  const { runOwnedTransaction } = coreSearchTransactionRunner(database);
  const inScope = (tx: CoreTransaction) => boundedStorage(installOperationalScope(tx, authority, enrollment));
  const scoped = <Value>(
    scope: RepresentationScope,
    run: (tx: CoreTransaction) => Effect.Effect<Value, InstanceType<typeof RepresentationStoreError>>,
  ) =>
    Effect.suspend(() =>
      scope.tenantId !== authority.tenantId || scope.legalEntityId !== authority.legalEntityId
        ? Effect.fail(unavailable())
        : runOwnedTransaction((tx) => inScope(tx).pipe(Effect.andThen(run(tx)))).pipe(
            Effect.catchTag('CoreSearchProjectionUnavailable', () => Effect.fail(unavailable())),
          ),
    );
  return {
    abandon: (identity, attempt) =>
      scoped(identity.scope, (tx) => {
        const save = Effect.fnUntraced(function* save(
          row: StoredState,
        ): Effect.fn.Return<boolean, InstanceType<typeof RepresentationStoreError>> {
          const { representation, source } = row;
          if (!isAttempt(representation, attempt)) {
            return false;
          }
          const next =
            source.fence === attempt.sourceFence
              ? abandonRepresentationAttempt(representation, attempt)
              : ({ ...representation, processing: { kind: invalidatedState, reason: invalidationReason } } as const);
          return (yield* writeState(tx, source, representation, next))
            ? true
            : yield* save(yield* readChangedState(tx, identity, row));
        });
        return requireState(tx, identity).pipe(Effect.flatMap(save));
      }),
    begin: (identity, observation, expectedFence) =>
      scoped(identity.scope, (tx) => {
        const start = Effect.fnUntraced(function* start(
          row: NonNullable<Effect.Success<ReturnType<typeof readState>>>,
          fence: number,
        ): Effect.fn.Return<BeginResult, InstanceType<typeof RepresentationStoreError>> {
          const { representation, source } = row;
          const result = checkBegin(row, observation, fence);
          if (result.kind === 'unready') {
            return { kind: result.kind, reason: result.reason };
          }
          if (!(yield* writeState(tx, source, representation, result.state))) {
            return yield* start(yield* readChangedState(tx, identity, row), fence);
          }
          return { attempt: result.attempt, kind: result.kind };
        });
        return requireState(tx, identity).pipe(Effect.flatMap((row) => start(row, expectedFence ?? row.source.fence)));
      }),
    beginBarrier: (identity, observation, expectedFence) =>
      scoped(identity.scope, (tx) =>
        requireState(tx, identity).pipe(
          Effect.map((row) => {
            const result = checkBegin(row, observation, expectedFence);
            return result.kind === 'unready'
              ? Option.some({ kind: result.kind, reason: result.reason })
              : Option.none();
          }),
        ),
      ),
    ensureRepresentation: (identity, limit) =>
      scoped(
        identity.scope,
        Effect.fnUntraced(function* ensureRepresentation(tx) {
          yield* readSource(tx, sourceOf(identity));
          yield* execute(tx, statements.insertRepresentation(identity, limit));
          yield* requireState(tx, identity);
        }),
      ),
    ensureSource: (source) =>
      scoped(
        source.scope,
        Effect.fnUntraced(function* ensureSource(tx) {
          yield* execute(tx, statements.insertSource(source.scope, source.basis));
          return yield* readSource(tx, source);
        }),
      ),
    insertSource: (source) =>
      scoped(source.scope, (tx) => executeInsert(source)(tx).pipe(Effect.map(Option.fromUndefinedOr))),
    lookupSource: (source) =>
      scoped(source.scope, (tx) => lookupSource(tx, source).pipe(Effect.map(Option.fromUndefinedOr))),
    observe: (key, fence, observation) =>
      scoped(
        key.scope,
        Effect.fnUntraced(function* observe(tx) {
          const source = yield* readSource(tx, key);
          if (source.fence !== fence || source.admission.kind === 'restricted') {
            return { kind: source.fence === fence ? 'updated' : 'conflict', source } as const;
          }
          const next = observeRepresentationSource({ ...source, admission: source.admission }, fence, observation);
          return yield* writeSource(tx, source, { kind: next.kind, source: toStoredRepresentationSource(next.source) });
        }),
      ),
    processingAttempt: (identity) =>
      scoped(
        identity.scope,
        Effect.fnUntraced(function* processingAttempt(tx) {
          const row = yield* readState(tx, identity);
          return row === undefined ? undefined : processingRepresentationAttempt(row.representation);
        }),
      ),
    publish: (identity, attempt, observation, outcome) =>
      scoped(identity.scope, (tx) => {
        const save = Effect.fnUntraced(function* save(
          row: StoredState,
        ): Effect.fn.Return<
          Effect.Success<ReturnType<CoreSearchRepresentationStore['publish']>>,
          InstanceType<typeof RepresentationStoreError>
        > {
          const { representation, source } = row;
          if (!isAttempt(representation, attempt)) {
            return { kind: 'rejected', reason: 'stale_attempt' } as const;
          }
          const result =
            source.admission.kind === 'restricted'
              ? ({
                  kind: 'rejected',
                  reason: sourceRestricted,
                  state: {
                    ...representation,
                    processing: { kind: invalidatedState, reason: sourceRestricted },
                  },
                } as const)
              : publishRepresentation(
                  representation,
                  attempt,
                  { ...source, admission: source.admission },
                  observation,
                  outcome,
                );
          if (!(yield* writeState(tx, source, representation, result.state))) {
            return yield* save(yield* readChangedState(tx, identity, row));
          }
          return result.kind === 'rejected' ? { kind: result.kind, reason: result.reason } : { kind: result.kind };
        });
        return requireState(tx, identity).pipe(Effect.flatMap(save));
      }),
    read: (identity, observation, generation) =>
      scoped(
        identity.scope,
        Effect.fnUntraced(function* read(tx) {
          const { representation, source } = yield* requireState(tx, identity);
          return source.admission.kind === 'restricted'
            ? ({ kind: 'unready', reason: sourceRestricted } as const)
            : readRepresentation(representation, { ...source, admission: source.admission }, observation, generation);
        }),
      ),
    restrict: (key, fence, restriction) =>
      scoped(
        key.scope,
        Effect.fnUntraced(function* restrict(tx) {
          const source = yield* readSource(tx, key);
          // The digest is not a recoverable restriction. Validate the incoming decision before using its digest.
          const base: RepresentationSourceState = { ...source, admission: { kind: 'unavailable' } };
          const next = restrictRepresentationSource(base, fence, restriction);
          if (next.source === base) {
            return { kind: next.kind, source };
          }
          if (
            source.admission.kind === 'restricted' &&
            source.admission.decisionDigest === representationRestrictionDigest(restriction)
          ) {
            return { kind: 'updated', source } as const;
          }
          return yield* writeSource(tx, source, { kind: next.kind, source: toStoredRepresentationSource(next.source) });
        }),
      ),
  };
};
