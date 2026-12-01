import { Effect, Match, Option, Schema } from 'effect';

import { computeCanonicalValueHash } from '../../actions/repository.ts';
import type { CallOutcome } from '../../sdk/index.ts';
import { OwnerReadContinuation, OwnerReadContinuationSchema } from './continuation.ts';
import type { ContinuationState, OwnerCoverageAuthority } from './continuation.ts';
import { OwnerCoverageInvalid, OwnerReadPageSchema, OwnerReadTimeSchema } from './contract.ts';
import type {
  OwnerReadBinding,
  OwnerReadCalls,
  OwnerReadConsistency,
  OwnerReadContext,
  OwnerReadOutcome,
  OwnerReadPage,
  OwnerReadPolicy,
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
const contextFingerprint = (context: OwnerReadContext, scopeRevision: string) => {
  const { correlationId: _correlationId, traceId: _traceId, ...identity } = context.scope;
  return fingerprint({
    configurationRevision: context.configurationRevision,
    consumer: context.consumer,
    consumerScope: context.consumerScope,
    identity,
    purpose: context.purpose,
    scopeRevision,
  });
};

class CoverageStopped extends Schema.TaggedError<CoverageStopped>()('CoverageStopped', {
  reason: Schema.Literals(['denied', AUTHORIZATION_UNAVAILABLE, OWNER_UNAVAILABLE]),
}) {}
const currentScope = Effect.fn('OwnerCoverage.currentScope')(function* currentScope(
  policy: OwnerReadPolicy,
  input: OwnerReadPageInput,
  context: OwnerReadContext,
) {
  const decision = yield* policy.authorizeCurrent(context, input);
  if (decision.kind === 'allowed') {
    return decision.scopeRevision;
  }
  return yield* new CoverageStopped({ reason: decision.kind === 'denied' ? 'denied' : AUTHORIZATION_UNAVAILABLE });
});
const continuationFor = Effect.fn('OwnerCoverage.continuationFor')(function* continuationFor(
  token: OwnerReadPageInput['continuation'],
  authority: OwnerCoverageAuthority,
  callName: string,
  binding: OwnerReadBinding,
) {
  if (!Schema.is(OwnerReadContinuationSchema)(token)) {
    return Option.none<ContinuationState>();
  }
  const stored = OwnerReadContinuation.read(token, authority);
  if (stored === undefined || stored.state.callName !== callName || !same(stored.state.binding, binding)) {
    return Option.none<ContinuationState>();
  }
  const digest = yield* fingerprint(stored.state);
  return digest === stored.fingerprint ? Option.some(stored.state) : Option.none<ContinuationState>();
});

interface VerifiedRows {
  readonly changed: boolean;
  readonly rows: readonly OwnerReadRow[];
  readonly seen: ReadonlySet<string>;
  readonly stopped: OwnerReadOutcome | null;
}
const rowDecision = Effect.fn('OwnerCoverage.rowDecision')(function* rowDecision(
  row: OwnerReadRow,
  input: OwnerReadPageInput,
  context: OwnerReadContext,
  basis: OwnerReadConsistency | undefined,
  policy: OwnerReadPolicy,
): Effect.fn.Return<'allowed' | 'denied' | 'owner-unavailable' | 'authorization-unavailable'> {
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
  context: OwnerReadContext,
  basis: OwnerReadConsistency | undefined,
  policy: OwnerReadPolicy,
) {
  const initial: VerifiedRows = { changed: false, rows: [], seen: new Set<string>(), stopped: null };
  return yield* Effect.reduce(
    rows,
    () => initial,
    Effect.fn('OwnerCoverage.verifyNextRow')(function* verifyNextRow(state: VerifiedRows, row: OwnerReadRow) {
      if (state.stopped !== null) {
        return state;
      }
      const identity = computeCanonicalValueHash(row.ref);
      if (row.ref.tenantId !== context.scope.tenantId || state.seen.has(identity)) {
        return { ...state, stopped: restart() };
      }
      const access = yield* rowDecision(row, input, context, basis, policy);
      const seen = new Set([...state.seen, identity]);
      if (access === OWNER_UNAVAILABLE || access === AUTHORIZATION_UNAVAILABLE) {
        return { ...state, seen, stopped: unavailable(access) };
      }
      return {
        changed: state.changed || access !== 'allowed',
        rows: access === 'allowed' ? [...state.rows, row] : state.rows,
        seen,
        stopped: null,
      };
    }),
  );
});
const compatibleCoverage = (
  coverage: OwnerSetCoverage,
  binding: OwnerReadBinding,
  declaration: OwnerReadCalls[string],
  previous: ContinuationState | undefined,
): boolean => {
  if (coverage.consistency.kind === 'unsupported') {
    return false;
  }
  return (
    coverage.ownerModuleId === declaration.operation.provider.moduleId &&
    coverage.operationKey === declaration.operation.provider.entrypointKey &&
    same(coverage.binding, binding) &&
    (binding.time.kind !== 'at' || same(binding.time.instant, coverage.consistency.asOf)) &&
    (previous === undefined || same(previous.consistency, coverage.consistency))
  );
};
const continuePage = Effect.fn('OwnerCoverage.continuePage')(function* continuePage(
  page: Extract<OwnerReadPage, { kind: 'page' }>,
  coverage: OwnerSetCoverage,
  rows: readonly OwnerReadRow[],
  input: OwnerReadPageInput,
  context: OwnerReadContext,
  previous: ContinuationState | undefined,
  authority: OwnerCoverageAuthority,
): Effect.fn.Return<OwnerReadOutcome, OwnerCoverageInvalid> {
  if (page.position.kind === 'end') {
    return { coverage, kind: 'complete', rows };
  }
  if (context.consumer === 'commerce-search') {
    return restart(rows);
  }
  const cursors = previous?.cursors ?? [];
  if (new Set(cursors).has(page.position.cursor) || cursors.length >= 100) {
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
  const continuation = new OwnerReadContinuation(authority, state, digest);
  return { kind: 'incomplete', next: { continuation, kind: 'continue' }, rows };
});
const releasePage = Effect.fn('OwnerCoverage.releasePage')(function* releasePage(
  page: Extract<OwnerReadPage, { kind: 'page' }>,
  binding: OwnerReadBinding,
  declaration: OwnerReadCalls[string],
  previous: ContinuationState | undefined,
  input: OwnerReadPageInput,
  context: OwnerReadContext,
  policy: OwnerReadPolicy,
  scopeRevision: string,
  authority: OwnerCoverageAuthority,
): Effect.fn.Return<OwnerReadOutcome, OwnerCoverageInvalid | CoverageStopped> {
  const rows = [...(previous?.rows ?? []), ...page.rows];
  if (rows.length > 10_000) {
    return restart();
  }
  const verified = yield* verifyRows(
    rows,
    input,
    context,
    page.coverage.kind === 'owner-set' ? page.coverage.consistency : undefined,
    policy,
  );
  if (verified.stopped !== null) {
    return verified.stopped;
  }
  if ((yield* currentScope(policy, input, context)) !== scopeRevision) {
    return restart();
  }
  if (verified.changed || page.coverage.kind !== 'owner-set') {
    return restart(verified.rows);
  }
  const { coverage } = page;
  if (!compatibleCoverage(coverage, binding, declaration, previous)) {
    return restart(verified.rows);
  }
  const proof = yield* policy.verifyCoverage(coverage, context, {
    endOfSet: page.position.kind === 'end',
    rows: verified.rows,
  });
  if (proof === 'unavailable') {
    return unavailable(OWNER_UNAVAILABLE);
  }
  if (proof !== 'valid') {
    return restart(verified.rows);
  }
  if ((yield* currentScope(policy, input, context)) !== scopeRevision) {
    return restart();
  }
  return yield* continuePage(page, coverage, verified.rows, input, context, previous, authority);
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

/** Only descriptor-declared Core calls execute owner reads. Customer continuations retain no state. */
export const makeOwnerCoverageReader = (calls: OwnerReadCalls, policy: OwnerReadPolicy) => {
  const registeredCalls = Object.freeze({ ...calls });
  const authority = Object.freeze({ kind: 'owner-coverage-authority' } satisfies OwnerCoverageAuthority);
  const readPage = Effect.fn('OwnerCoverage.readPage')(function* readPage(
    untrusted: OwnerReadPageInput,
    context: OwnerReadContext,
  ): Effect.fn.Return<OwnerReadOutcome, OwnerCoverageInvalid | CoverageStopped> {
    const input = yield* Schema.decodeUnknownEffect(
      OwnerReadPageInputSchema,
      strict,
    )(untrusted).pipe(Effect.mapError((cause) => new OwnerCoverageInvalid({ cause, code: 'schema' })));
    const declaration = Object.hasOwn(registeredCalls, input.callName) ? registeredCalls[input.callName] : undefined;
    if (declaration === undefined || declaration.operation.kind !== 'read') {
      return unavailable('unsupported');
    }
    if ((yield* policy.validateRequest(input.callName, input)) !== 'valid') {
      return unavailable('unsupported');
    }
    const scopeRevision = yield* currentScope(policy, input, context);
    if (context.consumer === 'commerce-search' && input.continuation !== undefined) {
      return restart();
    }
    const binding: OwnerReadBinding = {
      contextFingerprint: yield* contextFingerprint(context, scopeRevision),
      mode: 'complete',
      predicateFingerprint: yield* fingerprint(input.predicate),
      sortFingerprint: yield* fingerprint(input.sort),
      time: input.time,
    };
    const previous = Option.getOrUndefined(
      yield* continuationFor(input.continuation, authority, input.callName, binding),
    );
    if (input.continuation !== undefined && previous === undefined) {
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
    return yield* releasePage(page, binding, declaration, previous, input, context, policy, scopeRevision, authority);
  });
  return Object.freeze({
    calls: registeredCalls,
    readPage: (input: OwnerReadPageInput, context: OwnerReadContext) =>
      readPage(input, context).pipe(
        Effect.catchTags({
          CoverageStopped: (failure) => Effect.succeed(unavailable(failure.reason)),
        }),
      ),
  });
};
export type OwnerCoverageReader = ReturnType<typeof makeOwnerCoverageReader>;
