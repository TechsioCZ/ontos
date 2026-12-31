import { PrivacyDispatchLivenessSource } from '../access/enforcement/privacy-dispatch-liveness.ts';
import type { PrivacyDispatchLiveness } from '../access/enforcement/privacy-dispatch-liveness.ts';
import { Context, Effect, Option, Predicate, Schedule } from 'effect';
import type { DateTime, Duration } from 'effect';

import { AccessPrincipalKindSource } from '../access/enforcement/actor.ts';
import { withAdmissionReads } from '../access/enforcement/admission-reads.ts';
import type { AccessPrincipalKinds, PrincipalKindQuery } from '../access/enforcement/actor.ts';
import { AccessDecisionLog } from '../access/enforcement/decision-log.ts';
import type { AccessDecisionLogEntry, AccessDecisionLogWriter } from '../access/enforcement/decision-log.ts';
import { LegalEntityCandidates } from '../access/enforcement/legal-entities.ts';
import type { AccessLegalEntityCandidates } from '../access/enforcement/legal-entities.ts';
import { AccessWorkloadBindingSource } from '../access/enforcement/workload-port.ts';
import type { AccessWorkloadBindings, WorkloadBindingQuery } from '../access/enforcement/workload-port.ts';
import type {
  AccessDecisionPorts,
  GateInput,
  ListGateInput,
  SelectableLegalEntitiesInput,
} from '../access/enforcement/contract.ts';
import { AccessDecisionGate } from '../access/enforcement/contract.ts';
import type { ListManyInput, UnitListAccess } from '../access/enforcement/list-many.ts';
import { withOptional } from '../access/decision/optional.ts';
import { AccessIntent } from '../access/decision/authority.ts';
import type { AccessIntentSource } from '../access/decision/authority.ts';
import { DecisionCheck } from '../access/decision/engine.ts';
import type { DecisionCheckPort, ListAccessResolution } from '../access/decision/engine.ts';
import type { AccessDecision } from '../access/decision/contract.ts';
import type { AccessDecisionUnavailable } from '../access/decision/errors.ts';
import type { LegalEntityId } from '../access/ids.ts';
import type { CoreTransaction } from '../db/types.ts';
import type { OperationalScope } from './context.ts';
import {
  AccessAuthorityChanging,
  AccessAuthorityCurrentnessLive,
  authorityTakenByAccessWriter,
  sameAuthorityRevision,
} from '../access/enforcement/currentness.ts';
import type { AccessAuthorityCurrentness, AccessAuthorityRevision } from '../access/enforcement/currentness.ts';
import { prepareEngineEvidence } from '../access/enforcement/prepared-check.ts';
import { accessDecisionUnavailable } from '../access/decision/errors.ts';

export interface PreparedAccessDecision {
  readonly decision: AccessDecision;
  /** Re-plans current joined intent under the persisted revision fence, using exact remote evidence. */
  readonly recheck: (
    now: Date,
    transaction: CoreTransaction,
  ) => Effect.Effect<AccessDecision, AccessDecisionUnavailable>;
}

/**
 * The gate as a runtime asks it: the five enforcement ports are bound once, when the runtime is
 * wired, so a request path carries no service requirement of its own. A composition that forgets a
 * port fails where the seam is bound instead of at the first protected request (CUTOVER-PLAN §3.1
 * step 8). Every answer stays the gate's own — ALLOWED, NEEDS_APPROVAL, DENIED or UNAVAILABLE — and
 * nothing here reads the clock or invents a reason.
 */
export interface BoundAccessGate {
  /**
   * How long an Action whose owner transaction met an access writer may start over (prepare and owner transaction
   * again) before it answers the 503. Absent, it answers at once.
   */
  readonly authorityReadyWait?: Duration.Duration;
  /**
   * The one decision of this request. `transaction` is a transaction the caller already owns (O75):
   * the owner phase of an Action decides inside the transaction its write commits with, so every
   * port read of that decision joins it instead of opening a second connection. A caller without a
   * transaction leaves it out and the decision reads in a transaction of the request scope.
   * `operationAt` is that joined transaction's trusted instant: every time-dependent intent read of
   * the decision (membership, assignment, delegation and connection validity) is evaluated at it.
   */
  readonly decide: (
    input: GateInput,
    transaction?: CoreTransaction,
    operationAt?: DateTime.Utc,
  ) => Effect.Effect<AccessDecision>;
  /**
   * Many decisions of one request in ONE engine snapshot, one answer and one evidence row each, exactly
   * as `decide` would give them one at a time. `transaction` joins a transaction the caller already
   * owns, exactly as for `decide`; without it the batch reads in a transaction of the request scope.
   */
  readonly decideMany: (
    input: readonly GateInput[],
    transaction?: CoreTransaction,
    operationAt?: DateTime.Utc,
  ) => Effect.Effect<readonly AccessDecision[]>;
  /**
   * A list, search or history page: the owner applies the returned predicate in its own query (O25).
   * `transaction` and `operationAt` join a transaction the caller already owns, exactly as for `decide`.
   */
  readonly list: (
    input: ListGateInput,
    transaction?: CoreTransaction,
    operationAt?: DateTime.Utc,
  ) => Effect.Effect<ListAccessResolution>;
  /**
   * Many list questions of one request (one search over many row-scoped units), one answer per unit
   * in input order. `transaction` and `operationAt` join a transaction the caller already owns, exactly
   * as for `list`.
   */
  readonly listMany: (
    input: readonly ListManyInput[],
    transaction?: CoreTransaction,
    operationAt?: DateTime.Utc,
  ) => Effect.Effect<readonly UnitListAccess[]>;
  readonly prepare?: (input: GateInput) => Effect.Effect<PreparedAccessDecision, AccessDecisionUnavailable>;
  /**
   * The companies whose context this actor may select (O28). An unreadable authority stays a typed
   * failure, so the caller answers a retryable 503 and never "none".
   */
  readonly selectableLegalEntities: (
    input: SelectableLegalEntitiesInput,
  ) => Effect.Effect<readonly LegalEntityId[], AccessDecisionUnavailable>;
}

/**
 * The seam's own questions before this composition provides their ports: the shape a deployment's
 * `AccessDecisionLive` and a suite's scripted double both answer.
 */
export interface UnboundAccessGate {
  readonly decide: (input: GateInput) => Effect.Effect<AccessDecision, never, AccessDecisionRequirements>;
  readonly decideMany: (
    input: readonly GateInput[],
  ) => Effect.Effect<readonly AccessDecision[], never, AccessDecisionRequirements>;
  readonly list: (input: ListGateInput) => Effect.Effect<ListAccessResolution, never, AccessDecisionRequirements>;
  readonly listMany: (
    input: readonly ListManyInput[],
  ) => Effect.Effect<readonly UnitListAccess[], never, AccessDecisionRequirements>;
  /**
   * The same seam over other ports (O75): a binding that joins a caller's transaction rebinds the
   * gate to ports that read through it. A gate that carries no ports of its own leaves it out.
   */
  readonly rebind?: (ports: AccessDecisionPorts) => UnboundAccessGate;
  readonly selectableLegalEntities: (
    input: SelectableLegalEntitiesInput,
  ) => Effect.Effect<readonly LegalEntityId[], AccessDecisionUnavailable, AccessDecisionRequirements>;
}

/** The ports the seam reads through context; named so a composition cannot forget one. */
export type AccessDecisionRequirements =
  | AccessIntent
  | AccessDecisionLog
  | AccessPrincipalKindSource
  | DecisionCheck
  | LegalEntityCandidates;

/** The ports one composition binds; naming them keeps a missing port a type error, not a 500. */
export interface AccessEnforcementPorts {
  readonly candidates: AccessLegalEntityCandidates;
  readonly check: DecisionCheckPort;
  readonly currentness?: AccessAuthorityCurrentness;
  readonly decisionLog: AccessDecisionLogWriter;
  /**
   * The intent source, not a resolved authority: the gate asks it for one port per request scope
   * (O66), which is exactly what the seam's service reads.
   */
  readonly intent: AccessIntentSource;
  readonly principalKinds: AccessPrincipalKinds;
  readonly privacyDispatchLiveness?: PrivacyDispatchLiveness;
  /**
   * The registered workload identities of the acting principal (O73). Optional so a composition that
   * only ever decides human or agent requests stays valid; the seam then admits no workload.
   */
  readonly workloadBindings?: AccessWorkloadBindings;
}

/** The ports resolved from a composition's own layers, in the order a failure should name them. */
export const AccessEnforcementPortsLive = Effect.gen(function* resolveAccessEnforcementPorts() {
  const [intent, candidates, check, decisionLog, principalKinds] = yield* Effect.all(
    [AccessIntent, LegalEntityCandidates, DecisionCheck, AccessDecisionLog, AccessPrincipalKindSource] as const,
    { concurrency: 5 },
  );
  // The registry is optional: a composition that binds none admits no workload and fails closed (O73).
  const workloadBindings = yield* Effect.serviceOption(AccessWorkloadBindingSource);
  const privacyDispatchLiveness = Option.getOrUndefined(yield* Effect.serviceOption(PrivacyDispatchLivenessSource));
  return Object.freeze(
    withOptional(
      withOptional(
        { candidates, check, decisionLog, intent, principalKinds },
        'privacyDispatchLiveness',
        privacyDispatchLiveness,
      ),
      'workloadBindings',
      Option.getOrUndefined(workloadBindings),
    ),
  );
});

/**
 * The same ports, over a transaction a caller already owns (O75). Every read that can join does:
 * the intent loader is rebuilt over the transaction through its own `callerTransactions` factory, and
 * the actor, evidence and company ports are asked with that transaction, so an owner-phase decision
 * is proved from the rows, cells and memberships the transaction its write commits with sees. The
 * engine port is a transport, not a database read, so it is passed through unchanged.
 *
 * This is a derivation, never a detection: the transaction is the caller's explicit argument, and a
 * joined read keeps the caller's own snapshot instead of claiming one it did not open. A caller
 * without a transaction keeps the request source, whose reads open their own REPEATABLE READ
 * transaction per call. `operationAt`, when named, is the caller transaction's trusted instant, and
 * the joined intent source evaluates every time-dependent read at it rather than at the application
 * clock.
 */
export const joinAccessEnforcementPorts = (
  ports: AccessEnforcementPorts,
  transaction: CoreTransaction,
  operationAt?: DateTime.Utc,
): AccessEnforcementPorts => {
  const { privacyDispatchLiveness, workloadBindings } = ports;
  const joined = {
    candidates: Object.freeze({
      listCandidateIds: (scope: OperationalScope) => ports.candidates.listCandidateIds(scope, transaction),
    }),
    check: ports.check,
    decisionLog: Object.freeze({
      record: (entry: AccessDecisionLogEntry) => ports.decisionLog.record(entry, transaction),
      recordAll: (entries: readonly AccessDecisionLogEntry[]) => ports.decisionLog.recordAll(entries, transaction),
    }),
    // The intent source joins through its own factory: a composition whose loader can join answers
    // over the transaction, and one whose loader cannot keeps the request source it already has.
    intent: ports.intent.joined?.(transaction, operationAt) ?? ports.intent,
    principalKinds: Object.freeze({
      readKind: (query: PrincipalKindQuery) => ports.principalKinds.readKind(query, transaction),
    }),
  };
  const withLiveness = withOptional(
    joined,
    'privacyDispatchLiveness',
    privacyDispatchLiveness === undefined
      ? undefined
      : Object.freeze({
          read: (scope: OperationalScope, dispatch: Parameters<PrivacyDispatchLiveness['read']>[1]) =>
            privacyDispatchLiveness.read(scope, dispatch, transaction),
        }),
  );
  return Object.freeze(
    workloadBindings === undefined
      ? withLiveness
      : {
          ...withLiveness,
          workloadBindings: Object.freeze({
            readWorkloadAuthority: (query: WorkloadBindingQuery) =>
              workloadBindings.readWorkloadAuthority(query, transaction),
          }),
        },
  );
};

/**
 * The joined ports of ONE prepared question's re-check, which holds the caller's transaction and usually the Tenant
 * lock. A workload's re-check reads its kind and then its registrations: the kind read installs the question's scope in
 * the transaction, so the registry read straight after it does not install the same scope again. Both rows are still
 * read fresh. The scope counts as installed for that one next read only and for the very same scope object. Asking any
 * other port ends it first, a kind read that then fails included: that read may already have installed another scope.
 */
const joinPreparedQuestion = (ports: AccessEnforcementPorts, transaction: CoreTransaction): AccessEnforcementPorts => {
  const joined = joinAccessEnforcementPorts(ports, transaction);
  const { workloadBindings } = ports;
  if (workloadBindings === undefined) {
    return joined;
  }
  let installed: OperationalScope | null = null;
  const endingInstall = <A, E>(read: () => Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      installed = null;
      return read();
    });
  const { privacyDispatchLiveness } = joined;
  const others = {
    ...joined,
    candidates: Object.freeze({
      listCandidateIds: (scope: OperationalScope) => endingInstall(() => joined.candidates.listCandidateIds(scope)),
    }),
    decisionLog: Object.freeze({
      record: (entry: AccessDecisionLogEntry) => endingInstall(() => joined.decisionLog.record(entry)),
      recordAll: (entries: readonly AccessDecisionLogEntry[]) =>
        endingInstall(() => joined.decisionLog.recordAll(entries)),
    }),
    intent: Object.freeze({
      authorityFor: (scope: OperationalScope) => {
        installed = null;
        return joined.intent.authorityFor(scope);
      },
    }),
  };
  return Object.freeze({
    ...withOptional(
      others,
      'privacyDispatchLiveness',
      privacyDispatchLiveness === undefined
        ? undefined
        : Object.freeze({
            read: (scope: OperationalScope, dispatch: Parameters<PrivacyDispatchLiveness['read']>[1]) =>
              endingInstall(() => privacyDispatchLiveness.read(scope, dispatch)),
          }),
    ),
    principalKinds: Object.freeze({
      readKind: (query: PrincipalKindQuery) =>
        endingInstall(() => joined.principalKinds.readKind(query)).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              installed = query.scope;
            }),
          ),
        ),
    }),
    workloadBindings: Object.freeze({
      readWorkloadAuthority: (query: WorkloadBindingQuery) =>
        Effect.suspend(() => {
          const scopeInstalled = installed === query.scope;
          installed = null;
          return workloadBindings.readWorkloadAuthority(query, transaction, scopeInstalled);
        }),
    }),
  });
};

const contextOf = (ports: AccessEnforcementPorts) => {
  const base = Context.make(AccessIntent, ports.intent).pipe(
    Context.add(AccessDecisionLog, ports.decisionLog),
    Context.add(AccessPrincipalKindSource, ports.principalKinds),
    Context.add(DecisionCheck, ports.check),
    Context.add(LegalEntityCandidates, ports.candidates),
  );
  // The registry is not part of the seam's own requirements: the gate reads it through its ports,
  // never from context, so a scripted gate needs no registry at all (O73).
  return ports.workloadBindings === undefined
    ? base
    : Context.add(base, AccessWorkloadBindingSource, ports.workloadBindings);
};

/** The ports the seam's own service takes, from the ports this binding holds. */
const decisionPortsOf = (ports: AccessEnforcementPorts): AccessDecisionPorts =>
  withOptional(
    withOptional(
      {
        authorityFor: ports.intent.authorityFor,
        check: ports.check,
        decisionLog: ports.decisionLog,
        legalEntities: ports.candidates,
        principalKinds: ports.principalKinds,
      },
      'privacyDispatchLiveness',
      ports.privacyDispatchLiveness,
    ),
    'workloadBindings',
    ports.workloadBindings,
  );

/** A writer revision that passed while the engine answered: the preparation starts over once the writer is done. */
const requireUnchangedAuthority =
  (before: readonly AccessAuthorityRevision[]) =>
  (after: readonly AccessAuthorityRevision[]): Effect.Effect<void, AccessAuthorityChanging> =>
    sameAuthorityRevision(before, after)
      ? Effect.void
      : Effect.fail(new AccessAuthorityChanging({ reason: 'Persisted authority changed while the engine answered' }));

/**
 * The gate bound to these ports. The gate itself is the seam's own service (`AccessDecisionLive` in
 * a deployment, a scripted double in a suite); the ports are what this composition provides.
 */
export const bindAccessGate = (gate: UnboundAccessGate, ports: AccessEnforcementPorts): BoundAccessGate => {
  const context = contextOf(ports);
  // The request read isolation is the default: only a caller that hands its own transaction gets the
  // joined ports, so a preflight or a standalone decision keeps opening its own scoped read.
  const boundTo = (transaction: CoreTransaction | undefined, operationAt: DateTime.Utc | undefined) => {
    if (transaction === undefined) {
      return { context, seam: gate };
    }
    const joinedPorts = joinAccessEnforcementPorts(ports, transaction, operationAt);
    // A gate that can rebind is proved from the caller's transaction; a scripted gate that cannot
    // keeps answering itself, because it reads no ports at all.
    return { context: contextOf(joinedPorts), seam: gate.rebind?.(decisionPortsOf(joinedPorts)) ?? gate };
  };
  const prepare = Effect.fn('AccessGate.prepare')(function* prepareAccessDecision(input: GateInput) {
    const { currentness } = ports;
    const { rebind } = gate;
    if (currentness === undefined || rebind === undefined || ports.intent.joined === undefined) {
      return yield* accessDecisionUnavailable('The gate cannot prepare and join current persisted authority');
    }
    const administrative = input.carrier.accessDeclaration?.kind === 'admin';
    const readCurrent = () => currentness.read(input.scope, input.legalEntityScope, administrative);
    const prepareOnce = Effect.gen(function* prepareAgainstReadyAuthority() {
      const before = yield* readCurrent();
      const evidence = prepareEngineEvidence(ports.check);
      const capturePorts = { ...ports, check: evidence.capture };
      const capturing = rebind(decisionPortsOf(capturePorts));
      const decision = yield* capturing.decide(input).pipe(
        Effect.provideContext(contextOf(capturePorts)),
        // This second revision read MUST follow the remote answer. Parallelizing it would allow
        // a complete writer revision to pass between the read and the engine response.
        Effect.tap(() => readCurrent().pipe(Effect.flatMap(requireUnchangedAuthority(before)))),
      );
      return { before, decision, evidence };
    });
    const { readyWait } = currentness;
    // A writer holds the fence only while it reconciles, so the preparation waits for Ready instead of answering the
    // 503 at once. Every attempt reads in its own short transaction: nothing is locked while it waits, so the writer
    // can give the fence back. A Ready authority takes the single pass it always took.
    const capability = input.carrier.accessDeclaration?.key ?? 'an undeclared Action';
    let writerRefusals = 0;
    // A pass after a refusal reads the identity again: what the admission read before the wait may be the writer's past.
    const waitingForWriter = Effect.suspend(() =>
      writerRefusals === 0 ? prepareOnce : withAdmissionReads(prepareOnce),
    ).pipe(
      Effect.tapErrorTag('AccessAuthorityChanging', () =>
        Effect.sync(() => {
          writerRefusals += 1;
        }),
      ),
      Effect.retry({
        schedule: Schedule.spaced('250 millis').pipe(Schedule.upTo({ duration: readyWait })),
        while: (failure) => Predicate.isTagged(failure, 'AccessAuthorityChanging'),
      }),
    );
    const { before, decision, evidence } = yield* (readyWait === undefined ? prepareOnce : waitingForWriter).pipe(
      Effect.catchTag('AccessAuthorityChanging', (failure) =>
        Effect.logWarning(
          `The authority of ${capability} stayed with an access writer through ${writerRefusals} refusals; answering 503`,
        ).pipe(Effect.andThen(Effect.fail(accessDecisionUnavailable(failure.reason, failure)))),
      ),
    );
    if (writerRefusals > 0) {
      yield* Effect.logInfo(
        `The authority of ${capability} waited for an access writer through ${writerRefusals} refusals`,
      );
    }
    evidence.seal();
    return Object.freeze({
      decision,
      recheck: Effect.fn('AccessGate.recheckPrepared')(function* recheckPreparedAccessDecision(
        now: Date,
        transaction: CoreTransaction,
      ) {
        const current = yield* currentness
          .read(input.scope, input.legalEntityScope, administrative, transaction)
          .pipe(
            Effect.catchTag('AccessAuthorityChanging', (failure) =>
              failure.pipe(authorityTakenByAccessWriter, Effect.fail),
            ),
          );
        if (!sameAuthorityRevision(before, current)) {
          return yield* authorityTakenByAccessWriter();
        }
        const joined = joinPreparedQuestion({ ...ports, check: evidence.replay }, transaction);
        const rebound = gate.rebind?.(decisionPortsOf(joined));
        if (rebound === undefined) {
          return yield* accessDecisionUnavailable('The prepared gate lost its transaction-bound intent');
        }
        return yield* rebound.decide({ ...input, now }).pipe(Effect.provideContext(contextOf(joined)));
      }),
    });
  });
  const bound = {
    decide: (input: GateInput, transaction?: CoreTransaction, operationAt?: DateTime.Utc) => {
      const active = boundTo(transaction, operationAt);
      return active.seam.decide(input).pipe(Effect.provideContext(active.context));
    },
    decideMany: (input: readonly GateInput[], transaction?: CoreTransaction, operationAt?: DateTime.Utc) => {
      const active = boundTo(transaction, operationAt);
      return active.seam.decideMany(input).pipe(Effect.provideContext(active.context));
    },
    list: (input: ListGateInput, transaction?: CoreTransaction, operationAt?: DateTime.Utc) => {
      const active = boundTo(transaction, operationAt);
      return active.seam.list(input).pipe(Effect.provideContext(active.context));
    },
    listMany: (input: readonly ListManyInput[], transaction?: CoreTransaction, operationAt?: DateTime.Utc) => {
      const active = boundTo(transaction, operationAt);
      return active.seam.listMany(input).pipe(Effect.provideContext(active.context));
    },
    selectableLegalEntities: (input: SelectableLegalEntitiesInput) =>
      gate.selectableLegalEntities(input).pipe(Effect.provideContext(context)),
  };
  if (ports.currentness === undefined) {
    return Object.freeze(bound);
  }
  const { readyWait } = ports.currentness;
  return Object.freeze(
    readyWait === undefined ? { ...bound, prepare } : { ...bound, authorityReadyWait: readyWait, prepare },
  );
};

/** The runtime's own wiring: the seam from the tag, the ports from the layers it is built with. */
export const bindLiveAccessGate = Effect.gen(function* bindAccessGateFromLayers() {
  const [gate, ports] = yield* Effect.all([AccessDecisionGate, AccessEnforcementPortsLive], { concurrency: 2 });
  return bindAccessGate(gate, ports);
});

/** Action execution additionally needs persisted currentness; Read and inspection gates do not. */
export const bindLiveActionAccessGate = Effect.gen(function* bindActionAccessGateFromLayers() {
  const [gate, ports, currentness] = yield* Effect.all(
    [AccessDecisionGate, AccessEnforcementPortsLive, AccessAuthorityCurrentnessLive],
    { concurrency: 3 },
  );
  return bindAccessGate(gate, { ...ports, currentness });
});
