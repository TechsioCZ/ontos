import { Chunk, Effect, HashSet, Match, Option, Ref, Schema } from 'effect';

import { computeCanonicalValueHash } from '../../actions/repository.ts';
import type { CallOutcome } from '../../sdk/index.ts';
import { OwnerReadAccess } from './access.ts';
import { OwnerReadContinuation, OwnerReadContinuationSchema } from './continuation.ts';
import type { ContinuationState } from './continuation.ts';
import { OwnerCoverageInvalid, OwnerReadPageSchema, OwnerReadTimeSchema } from './contract.ts';
import type {
  OwnerReadBinding,
  OwnerReadCalls,
  OwnerReadConsistency,
  OwnerReadContext,
  OwnerReadOutcome,
  OwnerReadPage,
  OwnerReadRequest,
  OwnerReadRow,
  OwnerSetCoverage,
} from './contract.ts';

const AUTHORIZATION_UNAVAILABLE = 'authorization-unavailable';
const OWNER_UNAVAILABLE = 'owner-unavailable';
const strict = { onExcessProperty: 'error' } as const;
const key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000));
const OwnerReadPageInputSchema = Schema.Struct({
  callName: key,
  continuation: Schema.optionalKey(Schema.Unknown),
  predicate: Schema.Unknown,
  sort: Schema.Unknown,
  time: Schema.toType(OwnerReadTimeSchema),
});
export type OwnerReadPageInput = typeof OwnerReadPageInputSchema.Type;
const fingerprint = <Value>(value: Value) =>
  Effect.try({
    catch: (cause) => new OwnerCoverageInvalid({ cause, code: 'integrity' }),
    try: () => computeCanonicalValueHash(value),
  });
const same = <Value>(left: Value, right: Value): boolean =>
  computeCanonicalValueHash(left) === computeCanonicalValueHash(right);
const restart = (rows: readonly OwnerReadRow[] = []): OwnerReadOutcome => ({
  kind: 'incomplete',
  next: { kind: 'restart' },
  rows,
});
const unavailable = (reason: Extract<OwnerReadOutcome, { kind: 'unavailable' }>['reason']): OwnerReadOutcome => ({
  kind: 'unavailable',
  reason,
});
const contextFingerprint = (context: OwnerReadContext, scopeRevision: string, declaration: OwnerReadCalls[string]) => {
  const { correlationId: _correlationId, traceId: _traceId, ...identity } = context.scope;
  return fingerprint({
    configurationRevision: context.configurationRevision,
    consumer: context.consumer,
    consumerScope: context.consumerScope,
    identity,
    provider: declaration.operation.provider,
    purpose: context.purpose,
    requirementKey: declaration.requirementKey,
    route: declaration.operation.route,
    scopeRevision,
  });
};

class CoverageStopped extends Schema.TaggedError<CoverageStopped>()('CoverageStopped', {
  reason: Schema.Literals(['denied', AUTHORIZATION_UNAVAILABLE, OWNER_UNAVAILABLE]),
}) {}
interface RetainedPage {
  readonly continuation: OwnerReadContinuation;
  readonly fingerprint: string;
  readonly state: ContinuationState;
}
type SessionState = Readonly<{ kind: 'Open'; retained: Option.Option<RetainedPage> }> | Readonly<{ kind: 'Closed' }>;
type ReadSession = Ref.Ref<SessionState>;

const currentScope = Effect.fn('OwnerCoverage.currentScope')(function* currentScope(input: OwnerReadPageInput) {
  const { context, policy } = yield* OwnerReadAccess;
  const decision = yield* policy.authorizeCurrent(context, input);
  if (decision.kind === 'allowed') {
    return decision.scopeRevision;
  }
  return yield* new CoverageStopped({ reason: decision.kind === 'denied' ? 'denied' : AUTHORIZATION_UNAVAILABLE });
});
const continuationFor = Effect.fn('OwnerCoverage.continuationFor')(function* continuationFor(
  token: OwnerReadPageInput['continuation'],
  retained: Option.Option<RetainedPage>,
  callName: string,
  binding: OwnerReadBinding,
) {
  if (Option.isNone(retained)) {
    return Option.none<ContinuationState>();
  }
  const stored = retained.value;
  if (
    !Schema.is(OwnerReadContinuationSchema)(token) ||
    stored.continuation !== token ||
    stored.state.callName !== callName ||
    !same(stored.state.binding, binding)
  ) {
    return Option.none<ContinuationState>();
  }
  const digest = yield* fingerprint(stored.state);
  return digest === stored.fingerprint ? Option.some(stored.state) : Option.none<ContinuationState>();
});

interface VerifiedRows {
  readonly changed: boolean;
  readonly rows: Chunk.Chunk<OwnerReadRow>;
  readonly seen: HashSet.HashSet<string>;
  readonly stopped: OwnerReadOutcome | null;
}
const rowDecision = Effect.fn('OwnerCoverage.rowDecision')(function* rowDecision(
  row: OwnerReadRow,
  input: OwnerReadPageInput,
  basis: OwnerReadConsistency | undefined,
): Effect.fn.Return<'allowed' | 'denied' | 'owner-unavailable' | 'authorization-unavailable', never, OwnerReadAccess> {
  const { context, policy } = yield* OwnerReadAccess;
  const access = yield* policy.authorizeRow(row, context);
  if (access === 'unavailable') {
    return AUTHORIZATION_UNAVAILABLE;
  }
  if (access === 'denied') {
    return 'denied';
  }
  const fact = yield* policy.verifyRow(row, input.time, context, basis);
  if (fact === 'unavailable') {
    return OWNER_UNAVAILABLE;
  }
  return fact === 'valid' ? 'allowed' : 'denied';
});
const verifyRows = Effect.fn('OwnerCoverage.verifyRows')(function* verifyRows(
  rows: readonly OwnerReadRow[],
  input: OwnerReadPageInput,
  basis: OwnerReadConsistency | undefined,
) {
  const { context } = yield* OwnerReadAccess;
  const initial: VerifiedRows = { changed: false, rows: Chunk.empty(), seen: HashSet.empty(), stopped: null };
  return yield* Effect.reduce(
    rows,
    () => initial,
    Effect.fn('OwnerCoverage.verifyNextRow')(function* verifyNextRow(state: VerifiedRows, row: OwnerReadRow) {
      if (state.stopped !== null) {
        return state;
      }
      const identity = computeCanonicalValueHash(row.ref);
      if (row.ref.tenantId !== context.scope.tenantId || HashSet.has(state.seen, identity)) {
        return { ...state, stopped: restart() };
      }
      const access = yield* rowDecision(row, input, basis);
      const seen = HashSet.add(state.seen, identity);
      if (access === OWNER_UNAVAILABLE || access === AUTHORIZATION_UNAVAILABLE) {
        return { ...state, seen, stopped: unavailable(access) };
      }
      return {
        changed: state.changed || access !== 'allowed',
        rows: access === 'allowed' ? Chunk.append(state.rows, row) : state.rows,
        seen,
        stopped: null,
      };
    }),
  );
});
const matchesRead = (
  coverage: OwnerSetCoverage,
  binding: OwnerReadBinding,
  declaration: OwnerReadCalls[string],
): boolean =>
  coverage.ownerModuleId === declaration.operation.provider.moduleId &&
  coverage.operationKey === declaration.operation.provider.entrypointKey &&
  same(coverage.binding, binding) &&
  (binding.time.kind !== 'at' ||
    (coverage.consistency.kind !== 'unsupported' && same(binding.time.instant, coverage.consistency.asOf)));
const continuePage = Effect.fn('OwnerCoverage.continuePage')(function* continuePage(
  page: Extract<OwnerReadPage, { kind: 'page' }>,
  coverage: OwnerSetCoverage,
  rows: readonly OwnerReadRow[],
  input: OwnerReadPageInput,
  previous: ContinuationState | undefined,
  session: ReadSession,
): Effect.fn.Return<OwnerReadOutcome, OwnerCoverageInvalid, OwnerReadAccess> {
  const { context } = yield* OwnerReadAccess;
  if ((yield* Ref.get(session)).kind === 'Closed') {
    return restart();
  }
  if (page.position.kind === 'end') {
    return { coverage, kind: 'complete', rows };
  }
  if (context.consumer === 'commerce-search') {
    return restart(rows);
  }
  const cursors = previous?.cursors ?? [];
  if (cursors.includes(page.position.cursor) || cursors.length >= 100) {
    return restart(rows);
  }
  const state: ContinuationState = {
    binding: coverage.binding,
    callName: input.callName,
    consistency: coverage.consistency,
    cursor: page.position.cursor,
    cursors: [...cursors, page.position.cursor],
    rows,
  };
  const digest = yield* fingerprint(state);
  const continuation = new OwnerReadContinuation();
  const retained = yield* Ref.modify(session, (current): readonly [boolean, SessionState] =>
    current.kind === 'Closed'
      ? [false, current]
      : [true, { kind: 'Open', retained: Option.some({ continuation, fingerprint: digest, state }) }],
  );
  if (!retained) {
    return restart();
  }
  return { kind: 'incomplete', next: { continuation, kind: 'continue' }, rows };
});
const releasePage = Effect.fn('OwnerCoverage.releasePage')(function* releasePage(
  page: Extract<OwnerReadPage, { kind: 'page' }>,
  binding: OwnerReadBinding,
  declaration: OwnerReadCalls[string],
  previous: ContinuationState | undefined,
  input: OwnerReadPageInput,
  scopeRevision: string,
  session: ReadSession,
): Effect.fn.Return<OwnerReadOutcome, OwnerCoverageInvalid | CoverageStopped, OwnerReadAccess> {
  const { context, policy } = yield* OwnerReadAccess;
  const { coverage } = page;
  if (coverage.kind === 'owner-set' && !matchesRead(coverage, binding, declaration)) {
    return restart();
  }
  const rows = [...(previous?.rows ?? []), ...page.rows];
  if (rows.length > 10_000) {
    return restart();
  }
  const verified = yield* verifyRows(rows, input, coverage.kind === 'owner-set' ? coverage.consistency : undefined);
  if (verified.stopped !== null) {
    return verified.stopped;
  }
  if ((yield* currentScope(input)) !== scopeRevision) {
    return restart();
  }
  const permitted = verified.rows.pipe(Chunk.toReadonlyArray);
  if (
    verified.changed ||
    coverage.kind !== 'owner-set' ||
    coverage.consistency.kind === 'unsupported' ||
    (previous !== undefined && !same(previous.consistency, coverage.consistency))
  ) {
    return restart(permitted);
  }
  const proof = yield* policy.verifyCoverage(coverage, context, {
    endOfSet: page.position.kind === 'end',
    rows: permitted,
  });
  if (proof === 'unavailable') {
    return unavailable(OWNER_UNAVAILABLE);
  }
  if ((yield* currentScope(input)) !== scopeRevision) {
    return restart();
  }
  if (proof !== 'valid') {
    return restart(permitted);
  }
  return yield* continuePage(page, coverage, permitted, input, previous, session);
});
const answeredPage = (answer: CallOutcome<OwnerReadPage>) =>
  Match.value(answer).pipe(
    Match.tagsExhaustive({
      Forbidden: () => Effect.fail(new CoverageStopped({ reason: 'denied' })),
      NotFound: () => Effect.fail(new CoverageStopped({ reason: OWNER_UNAVAILABLE })),
      Ok: ({ value }) =>
        Schema.decodeUnknownEffect(
          Schema.toType(OwnerReadPageSchema),
          strict,
        )(value).pipe(Effect.mapError((cause) => new OwnerCoverageInvalid({ cause, code: 'schema' }))),
      Rejected: () => Effect.fail(new CoverageStopped({ reason: OWNER_UNAVAILABLE })),
      Unavailable: () => Effect.fail(new CoverageStopped({ reason: OWNER_UNAVAILABLE })),
    }),
  );

/** One native Scope owns the entire multi-page read; closing it permanently clears its evidence. */
export const makeOwnerCoverageReader = Effect.fn('OwnerCoverage.makeReader')(function* makeOwnerCoverageReader() {
  const session = yield* Effect.acquireRelease(
    Ref.make<SessionState>({ kind: 'Open', retained: Option.none() }),
    (state) => Ref.set(state, { kind: 'Closed' }),
  );
  const readPage = Effect.fn('OwnerCoverage.readPage')(function* readPage(
    untrusted: OwnerReadPageInput,
  ): Effect.fn.Return<OwnerReadOutcome, OwnerCoverageInvalid | CoverageStopped, OwnerReadAccess> {
    // A denied or incompatible attempt must not leave the old receipt usable after access returns.
    const current = yield* Ref.getAndUpdate(session, (state): SessionState =>
      state.kind === 'Closed' ? state : { kind: 'Open', retained: Option.none() },
    );
    if (current.kind === 'Closed') {
      return restart();
    }
    const { calls, context, policy } = yield* OwnerReadAccess;
    const input = yield* Schema.decodeUnknownEffect(
      OwnerReadPageInputSchema,
      strict,
    )(untrusted).pipe(Effect.mapError((cause) => new OwnerCoverageInvalid({ cause, code: 'schema' })));
    const declaration = Object.hasOwn(calls, input.callName) ? calls[input.callName] : undefined;
    if (declaration === undefined || declaration.operation.kind !== 'read') {
      return unavailable('unsupported');
    }
    if ((yield* policy.validateRequest(input.callName, input)) !== 'valid') {
      return unavailable('unsupported');
    }
    const scopeRevision = yield* currentScope(input);
    if (context.consumer === 'commerce-search' && input.continuation !== undefined) {
      return restart();
    }
    const binding: OwnerReadBinding = {
      contextFingerprint: yield* contextFingerprint(context, scopeRevision, declaration),
      mode: 'complete',
      predicateFingerprint: yield* fingerprint(input.predicate),
      sortFingerprint: yield* fingerprint(input.sort),
      time: input.time,
    };
    const previous = Option.getOrUndefined(
      yield* continuationFor(input.continuation, current.retained, input.callName, binding),
    );
    if ((input.continuation !== undefined && previous === undefined) || (yield* Ref.get(session)).kind === 'Closed') {
      return restart();
    }
    const request: OwnerReadRequest =
      previous === undefined
        ? { binding, predicate: input.predicate, sort: input.sort }
        : {
            binding,
            consistency: previous.consistency,
            cursor: previous.cursor,
            predicate: input.predicate,
            sort: input.sort,
          };
    const page = yield* answeredPage(yield* context.call(input.callName, request));
    if (page.kind !== 'page') {
      return unavailable(page.kind === 'unsupported' ? 'unsupported' : OWNER_UNAVAILABLE);
    }
    return yield* releasePage(page, binding, declaration, previous, input, scopeRevision, session);
  });
  return Object.freeze({
    readPage: (input: OwnerReadPageInput) =>
      readPage(input).pipe(
        Effect.catchTags({
          CoverageStopped: (failure) => Effect.succeed(unavailable(failure.reason)),
        }),
        Effect.flatMap((outcome) =>
          Ref.get(session).pipe(Effect.map((state) => (state.kind === 'Closed' ? restart() : outcome))),
        ),
      ),
  });
});
export type OwnerCoverageReader = Effect.Success<ReturnType<typeof makeOwnerCoverageReader>>;
