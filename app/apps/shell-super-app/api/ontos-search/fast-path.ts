import type { OperationalScope, ReadCoreError, TrustedPrincipalContext } from '@app/core-runtime';
import {
  readStaffAccessFence,
  settleStaffSearchEvidence,
  StaffAccessFenceRefused,
} from '@app/core-runtime/search/foundation/staff-access-fence';
import type {
  StaffAccessFence,
  StaffAccessMemoBasis,
  StaffSearchEvidenceRow,
} from '@app/core-runtime/search/foundation/staff-access-fence';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Context, DateTime, Deferred, Duration, Effect, Exit, Option, Predicate, Schema, Struct } from 'effect';

import { OntosSearchSuggestionsReadInputSchema } from '../../shared/browser-api.ts';
import type {
  OntosSearchGovernedResult,
  OntosSearchReadInput,
  OntosSearchSuggestionsReadInput,
} from '../../shared/browser-api.ts';
import { ONTOS_SEARCH_EVIDENCE_POLICY, ontosSearchReadResult, ontosSearchSuggestionsReadResult } from './contracts.ts';
import { admitOntosSearchRequest, ontosSearchSuggestions } from './discovery.ts';
import type { OntosSearchCallerAdmission } from './discovery.ts';
import type { OntosSearchAdmissionSink } from './module.ts';
import type { OntosSearchPages } from './service.ts';
import { noteStaffSearch, withStaffSearchTiming } from './staff-timing.ts';
import type { StaffSearchMemoKept, StaffSearchMissReason } from './staff-timing.ts';

/*
 * The staff search fast path (issue #1599, design "Staff search fast path"). The first search of a caller runs the
 * governed read as always (the cold path: its admission asks the access engine, its page and its evidence follow).
 * Its caller admission (`OntosSearchCallerAdmission`: the authorized units and reports, nothing of the query) is kept
 * in this process with the staff access fence observed BEFORE that admission was decided. The caller's next search
 * is answered from it (the warm path): one Core page in its own snapshot, then one governed evidence transaction that
 * re-reads the fence and commits the read's evidence only while the fence is the one the admission was decided at,
 * every scope fence is Ready and the trusted time is before the memo's end. Otherwise nothing is written, the memo is
 * dropped and the search runs the cold path: a revocation is seen by the very next search. No engine call, mint or
 * owner call is made on the warm path. A memo whose end this process's clock has already passed is dropped before its
 * page: the settlement would refuse it anyway. Each search writes one timing line (`staff-timing.ts`).
 */

/** How long a caller admission serves at most, whatever its fence. */
const MEMO_LIFETIME = Duration.minutes(15);
/** Callers kept per process; the oldest is dropped first. */
const MEMO_CAPACITY = 10_000;
const READ_KEY = 'core.shell.search';
const SHELL_MODULE = 'core.shell';

interface MemoEntry {
  readonly basis: StaffAccessMemoBasis;
  readonly caller: OntosSearchCallerAdmission;
  readonly scope: OperationalScope;
}

interface PendingAdmission {
  readonly fence: StaffAccessFence;
  readonly key: string;
  readonly latch: Deferred.Deferred<boolean>;
}

// A trace can be absent or reused across callers. Carry the fence only within this governed read's Effect context.
const CurrentAdmission = Context.Reference<Option.Option<PendingAdmission>>(
  '@app/shell-super-app/api/ontos-search/fast-path/CurrentAdmission',
  { defaultValue: Option.none },
);

/** One search request of the Shell as the governed reads service receives it. */
export type OntosSearchFastRequest = (OntosSearchReadInput | OntosSearchSuggestionsReadInput) & {
  readonly correlationId: string;
  readonly principal: TrustedPrincipalContext;
};

/**
 * The cold path of one request: the governed read, after deciding whatever the warm path takes from the memo (the
 * caller's company selection). Its failures are the request's own.
 */
type ColdRead<E> = (request: OntosSearchFastRequest) => Effect.Effect<OntosSearchGovernedResult, E>;

/** The caller a memo entry belongs to: the session's whole trusted principal context and the composition. */
const memoKey = (principal: TrustedPrincipalContext, compositionRevision: string): string =>
  coreSearchStableJson([
    principal.tenantId,
    principal.principalId,
    principal.legalEntityId ?? '',
    principal.authBindingId ?? '',
    principal.authContextRef ?? '',
    principal.authMethod,
    principal.authenticationNamespaceId ?? '',
    // A connected application's admission is narrowed to its grant and decided for its operator.
    principal.connection ?? null,
    principal.delegatedByPrincipalId ?? '',
    principal.impersonatedByPrincipalId ?? '',
    principal.trustedStorefrontId ?? '',
    compositionRevision,
  ]);

/** The instant a memo decided at `fence` stops serving: its lifetime, or the tenant's next access edge before it. */
const endOf = (fence: StaffAccessFence): DateTime.Utc => {
  const lifetime = DateTime.addDuration(fence.observedAt, MEMO_LIFETIME);
  return Option.match(fence.nextEdge, {
    onNone: () => lifetime,
    onSome: (edge) => DateTime.min(edge, lifetime),
  });
};

const isTypeahead = Schema.is(OntosSearchSuggestionsReadInputSchema);

const isRefused = Schema.is(StaffAccessFenceRefused);

/**
 * Whether a decided admission is kept: only under a Ready fence, by the cold search still in flight for its caller,
 * and for the very caller the session named (a cold read may select a different company than the session saved, and
 * that decision is never reused for it).
 */
const keepVerdict = (
  pending: PendingAdmission,
  decidedKey: string,
  running: Deferred.Deferred<boolean> | undefined,
): StaffSearchMemoKept => {
  if (!pending.fence.ready) {
    return 'fenceNotReady';
  }
  if (running !== pending.latch) {
    return 'superseded';
  }
  return decidedKey === pending.key ? 'kept' : 'otherCompany';
};

/** Why a warm answer was not released, as the timing line names it. */
const missReasonOf = (exit: Exit.Exit<unknown, unknown>): StaffSearchMissReason =>
  exit.pipe(
    Exit.findErrorOption,
    Option.match({
      onNone: () => 'failed',
      onSome: (failure) => {
        if (isRefused(failure)) {
          return failure.reason;
        }
        return Predicate.isTagged(failure, 'ReadEvidencePersistenceError') ? 'evidence' : 'failed';
      },
    }),
  );

/** The read's own evidence row, as the governed read writes it for a released answer. */
const evidenceRow = (scope: OperationalScope, resultCount: number): StaffSearchEvidenceRow => ({
  accessKind: 'search',
  captureMode: ONTOS_SEARCH_EVIDENCE_POLICY.captureMode,
  outcome: 'allowed',
  outcomeCode: 'read_allowed',
  outcomeStage: 'evidence',
  policyKey: ONTOS_SEARCH_EVIDENCE_POLICY.policyKey,
  readKey: READ_KEY,
  resultCount,
  scope,
  servingModuleKey: SHELL_MODULE,
});

export interface OntosSearchFastPath {
  /** One search or typeahead request: warm when the caller's admission is kept and current, else `cold`. */
  readonly search: <E>(
    request: OntosSearchFastRequest,
    cold: ColdRead<E>,
  ) => Effect.Effect<OntosSearchGovernedResult, E>;
  /** Where the governed read reports each caller admission it decided. */
  readonly sink: OntosSearchAdmissionSink;
}

/** The staff access fence as the fast path uses it: observed before a cold admission, re-read by each warm evidence. */
export interface OntosSearchAccessFence {
  readonly read: (scope: OperationalScope) => Effect.Effect<StaffAccessFence, StaffAccessFenceRefused>;
  readonly settle: (
    input: Omit<Parameters<typeof settleStaffSearchEvidence>[1], 'enrollment'>,
  ) => Effect.Effect<void, ReadCoreError | StaffAccessFenceRefused>;
}

/** The fence over the Core database: one read-only fence transaction, and the governed evidence settlement. */
export const ontosSearchAccessFenceOver = (
  database: Parameters<typeof readStaffAccessFence>[0],
  enrollment: Parameters<typeof readStaffAccessFence>[1],
): OntosSearchAccessFence => ({
  read: (scope) => readStaffAccessFence(database, enrollment, scope),
  settle: (input) => settleStaffSearchEvidence(database, { ...input, enrollment }),
});

type FastPathArguments = readonly [fence: OntosSearchAccessFence, pages: OntosSearchPages];

export const ontosSearchFastPathOver = (...[accessFence, pages]: FastPathArguments): OntosSearchFastPath => {
  const entries = new Map<string, MemoEntry>();
  const inFlight = new Map<string, Deferred.Deferred<boolean>>();

  const finishAdmission = (key: string, latch: Deferred.Deferred<boolean>) =>
    Effect.sync(() => {
      if (inFlight.get(key) === latch) {
        inFlight.delete(key);
      }
    }).pipe(Effect.andThen(Deferred.succeed(latch, true)));

  const remember = (key: string, entry: MemoEntry) => {
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > MEMO_CAPACITY) {
      const [oldest] = entries.keys();
      if (oldest !== undefined) {
        entries.delete(oldest);
      }
    }
  };

  const sink: OntosSearchAdmissionSink = {
    admitted: Effect.fn('OntosSearchFastPath.admitted')(function* recordAdmission(scope, caller) {
      const pending = yield* CurrentAdmission;
      if (Option.isNone(pending)) {
        return;
      }
      const { fence, key, latch } = pending.value;
      const kept = keepVerdict(pending.value, memoKey(scope, caller.compositionRevision), inFlight.get(key));
      yield* noteStaffSearch({ memoKept: kept });
      if (kept === 'kept') {
        remember(key, { basis: { digest: fence.digest, endsAt: endOf(fence) }, caller, scope });
        // Waiters still settle their own evidence. They need the decision, not this request's page.
        yield* finishAdmission(key, latch);
      }
    }),
  };

  /**
   * The cold path, with the fence observed BEFORE its admission is decided, so the admission can be kept; one at a
   * time per caller, so concurrent first searches of one caller wait for its admission instead of each asking.
   */
  const cold = Effect.fn('OntosSearchFastPath.cold')(function* coldEffect<E>(
    request: OntosSearchFastRequest,
    key: string,
    governedRead: ColdRead<E>,
  ) {
    const latch = yield* Deferred.make<boolean>();
    inFlight.set(key, latch);
    yield* noteStaffSearch({ memoKept: 'notDecided' });
    return yield* accessFence.read({ ...request.principal, correlationId: request.correlationId }).pipe(
      Effect.withSpan('OntosSearchFastPath.fenceRead'),
      Effect.tapError(() => noteStaffSearch({ memoKept: 'fenceUnavailable' })),
      Effect.map((fence) => ({ fence, key, latch })),
      Effect.option,
      Effect.flatMap((observed) => governedRead(request).pipe(Effect.updateService(CurrentAdmission, () => observed))),
      Effect.ensuring(finishAdmission(key, latch)),
    );
  });

  /** The answer from a kept admission and its evidence, committed only while the admission is current. */
  const warm = Effect.fn('OntosSearchFastPath.warm')(function* warmEffect(
    request: OntosSearchFastRequest,
    entry: MemoEntry,
  ) {
    const scope: OperationalScope = { ...entry.scope, correlationId: request.correlationId };
    const input = Struct.omit(request, ['correlationId', 'principal']);
    const typeahead = isTypeahead(input);
    const admission = yield* admitOntosSearchRequest(
      entry.caller,
      scope,
      typeahead ? { query: input.query } : Struct.omit(input, ['compositionRevision']),
    );
    const answer = typeahead
      ? ontosSearchSuggestionsReadResult(
          admission.kind === 'answered'
            ? yield* ontosSearchSuggestions(admission.response.results)
            : yield* pages.suggest(admission),
        )
      : ontosSearchReadResult(admission.kind === 'answered' ? admission.response : yield* pages.page(admission));
    yield* accessFence
      .settle({
        admittedRevision: entry.caller.compositionRevision,
        basis: entry.basis,
        row: evidenceRow(scope, answer.evidence.resultCount),
      })
      .pipe(Effect.withSpan('OntosSearchFastPath.warmSettle'));
    return answer.result;
  });

  const drop = (key: string, entry: MemoEntry) =>
    Effect.sync(() => {
      if (entries.get(key) === entry) {
        entries.delete(key);
      }
    });

  /**
   * One search: warm from the caller's kept admission, else (after a running cold search of the same caller, whose
   * admission it then uses) cold. A memo already ended by this process's clock is dropped before any page. A warm
   * answer that cannot be released as decided (a moved fence, a refusal or an outage) released and wrote nothing: the
   * memo is dropped and the search runs cold, once.
   */
  const searchOnce = Effect.fn('OntosSearchFastPath.search')(function* searchEffect<E>(
    request: OntosSearchFastRequest,
    governedRead: ColdRead<E>,
  ) {
    const key = memoKey(request.principal, request.compositionRevision);
    const running = inFlight.get(key);
    if (!entries.has(key) && running !== undefined) {
      yield* Deferred.await(running).pipe(Effect.withSpan('OntosSearchFastPath.memoWait'));
    }
    const entry = entries.get(key);
    if (entry === undefined) {
      yield* noteStaffSearch({ memo: 'miss', missReason: 'absent' });
      return yield* cold(request, key, governedRead);
    }
    if (!DateTime.isLessThan(yield* DateTime.now, entry.basis.endsAt)) {
      yield* drop(key, entry);
      yield* noteStaffSearch({ memo: 'miss', missReason: 'ended' });
      return yield* cold(request, key, governedRead);
    }
    const exit = yield* Effect.exit(warm(request, entry));
    if (Exit.isSuccess(exit)) {
      yield* noteStaffSearch({ memo: 'hit' });
      return exit.value;
    }
    yield* drop(key, entry);
    yield* noteStaffSearch({ memo: 'miss', missReason: missReasonOf(exit) });
    return yield* cold(request, key, governedRead);
  });

  const search = <E>(request: OntosSearchFastRequest, governedRead: ColdRead<E>) =>
    searchOnce(request, governedRead).pipe(
      withStaffSearchTiming(
        request,
        isTypeahead(Struct.omit(request, ['correlationId', 'principal'])) ? 'suggestions' : 'full',
      ),
    );

  return { search, sink };
};
