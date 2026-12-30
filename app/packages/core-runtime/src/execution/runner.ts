/**
 * The kernel session of one execution: the two capabilities and the ledger that enforces the kernel's
 * one runtime rule (no call while a transaction of the execution is open, no transaction inside
 * another), the sticky owner denial, the budget, placement, and the end of the session. Kind-neutral:
 * the kind adapter supplies the execution and the owner binding (see `kernel-sessions.ts`).
 */
import { Cause, Clock, Context, Effect, Exit, Fiber, Layer, Scope } from 'effect';

import type {
  AnyDeclaredCall,
  CallCapability,
  CallOutcome,
  DeclaredCalls,
  ExecutionCapabilities,
  ExecutionIdentity,
  TransactionFacts,
  WriteCallOutcome,
} from '../sdk/index.ts';
import { CallForbiddenSchema, CallUnavailableSchema, TransactionAborted } from '../sdk/index.ts';
import { ExecutionRuleViolation } from './contract.ts';
import type {
  CallExecution,
  CallExecutionRequest,
  CallRecord,
  KernelExecution,
  KernelSession,
  OwnerBinding,
} from './contract.ts';
import { KernelCalls } from './kernel-calls.ts';
import type { KernelCallsService } from './kernel-calls.ts';
import { KernelSessions } from './kernel-sessions.ts';
import { KernelTransactions } from './kernel-transactions.ts';
import type { KernelTransactionsService } from './kernel-transactions.ts';

/** Everything the session observed. Read and changed only synchronously, so each check is atomic. */
interface Ledger {
  anyTransactionEnded: boolean;
  callsAttempted: number;
  /** Every admitted call that has not reported yet, by sequence, with the record it leaves if it never does. */
  readonly callsInFlight: Map<number, CallRecord>;
  callsSent: number;
  closed: boolean;
  /**
   * The sequence of the admitted transaction that is open, if one is. Only the release of that same
   * admission clears it: the transaction's fiber and its caller both release it, and a later admission
   * between the two is never closed by the earlier one. (Calls are already tracked by their sequence.)
   */
  openTransaction: number | null;
  ownerDenied: boolean;
  readonly records: CallRecord[];
  transactions: number;
}

/** What the session uses of the transaction opener and the call executor. */
interface KernelPorts {
  readonly checkOwner: KernelTransactionsService['checkOwner'];
  readonly execute: KernelCallsService['execute'];
  readonly open: KernelTransactionsService['open'];
}

interface SessionState<Services, Calls extends DeclaredCalls, Requirements> {
  /** The factory's requirements as the session opened. */
  readonly captured: Context.Context<Requirements>;
  readonly execution: KernelExecution<Calls>;
  readonly ledger: Ledger;
  readonly owner: OwnerBinding<Services, Requirements>;
  readonly ports: KernelPorts;
  readonly startedAt: number;
  /** Every admitted call and transaction runs in this scope; settling the session closes it. */
  readonly workScope: Scope.Scope;
}

type Refusal = Readonly<{ readonly refusal: ExecutionRuleViolation['rule'] }>;

const refusal = (rule: ExecutionRuleViolation['rule']): Refusal => ({ refusal: rule });

const die = (rule: ExecutionRuleViolation['rule'], detail: string) =>
  Effect.die(new ExecutionRuleViolation({ detail, rule }));

const transactionExecution = <Calls extends DeclaredCalls>(execution: KernelExecution<Calls>) => ({
  facts: execution.facts,
  scope: execution.scope,
  transactionMode: execution.transactionMode,
});

const durationSpent = <Calls extends DeclaredCalls>(
  state: Pick<SessionState<unknown, Calls, never>, 'execution' | 'startedAt'>,
  now: number,
) => now - state.startedAt >= state.execution.budget.maxDurationMillis;

/* Transactions ----------------------------------------------------------------------------------- */

type TransactionAdmission =
  | Refusal
  | Readonly<{ readonly aborted: 'budget_exhausted' | 'owner_denied' }>
  | Readonly<{ readonly sequence: number }>;

const admitTransaction = <Services, Calls extends DeclaredCalls, Requirements>(
  state: SessionState<Services, Calls, Requirements>,
  now: number,
): TransactionAdmission => {
  const { budget } = state.execution;
  const { ledger } = state;
  if (ledger.closed) {
    return refusal('capability_after_execution');
  }
  if (ledger.openTransaction !== null) {
    return refusal('nested_transaction');
  }
  if (ledger.callsInFlight.size > 0) {
    // Module code forked a call that has not answered: the transaction would run beside it.
    return refusal('call_inside_transaction');
  }
  if (ledger.ownerDenied) {
    return { aborted: 'owner_denied' };
  }
  if (ledger.transactions >= budget.maxTransactions || durationSpent(state, now)) {
    return { aborted: 'budget_exhausted' };
  }
  ledger.transactions += 1;
  ledger.openTransaction = ledger.transactions;
  return { sequence: ledger.transactions };
};

/** Ends the admission `sequence`, and only it: a later admission stays open. */
const releaseAdmission = (ledger: Ledger, sequence: number) =>
  Effect.sync(() => {
    if (ledger.openTransaction === sequence) {
      ledger.openTransaction = null;
    }
  });

/** The transaction's own fiber ended: its admission is released and a transaction has ended. */
const settleTransaction = (ledger: Ledger, sequence: number) =>
  releaseAdmission(ledger, sequence).pipe(
    Effect.andThen(
      Effect.sync(() => {
        ledger.anyTransactionEnded = true;
      }),
    ),
  );

/**
 * The owner binding whose denial is noted the moment the owner rule answers it, before any SQL
 * settlement: a failing ROLLBACK may turn the transaction's typed denial into a defect, never the
 * decision itself.
 */
const observingDenial = <Services, Requirements>(
  owner: OwnerBinding<Services, Requirements>,
  onDenied: () => void,
): OwnerBinding<Services, Requirements> => ({
  ...owner,
  decide: (transaction, operationAt) =>
    owner.decide(transaction, operationAt).pipe(
      Effect.tap((decision) =>
        Effect.sync(() => {
          if (decision === 'denied') {
            onDenied();
          }
        }),
      ),
    ),
});

/** The typed denial of a decided owner rule, whatever the settlement of its transaction left in `cause`. */
const ownerDeniedFrom = (cause: Cause.Cause<unknown>): TransactionAborted =>
  Object.defineProperty(new TransactionAborted({ reason: 'owner_denied' }), 'cause', {
    configurable: true,
    value: cause,
  });

/**
 * Admission and the fork are one uninterruptible step, so an interruption lands only on the join, and
 * the caller settles the transaction after it: a fiber interrupted before it ran never reached its own
 * `settleTransaction`, and must not leave the transaction open.
 */
const admitAndOpen = Effect.fnUntraced(function* admitAndOpen<
  Services,
  Calls extends DeclaredCalls,
  Requirements,
  A,
  E,
  R,
>(
  state: SessionState<Services, Calls, Requirements>,
  body: (services: Services, facts: TransactionFacts) => Effect.Effect<A, E, R>,
  restore: <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) => Effect.Effect<X, Y, Z>,
): Effect.fn.Return<A, E | TransactionAborted, R> {
  const now = yield* Clock.currentTimeMillis;
  const admitted = yield* Effect.sync(() => admitTransaction(state, now));
  if ('refusal' in admitted) {
    return yield* die(admitted.refusal, `A transaction was refused: ${admitted.refusal}`);
  }
  if ('aborted' in admitted) {
    return yield* new TransactionAborted({ reason: admitted.aborted });
  }
  const { captured, ledger } = state;
  let deniedHere = false;
  const owner = observingDenial(state.owner, () => {
    deniedHere = true;
    ledger.ownerDenied = true;
  });
  const opened = state.ports
    .open({ execution: transactionExecution(state.execution), sequence: admitted.sequence }, owner, body)
    .pipe(
      // The factory's requirements come from the session; the fiber's own context wins where both hold
      // a service (its span, its references).
      Effect.updateContext((current: Context.Context<R>) => Context.merge(captured, current)),
      Effect.ensuring(settleTransaction(ledger, admitted.sequence)),
    );
  // Forked into the work scope, so settling the session interrupts (and so rolls back) a transaction
  // still open; interrupting the caller interrupts it as well.
  const fiber = yield* Effect.forkIn(opened, state.workScope);
  const exit = yield* Effect.exit(
    restore(Fiber.join(fiber)).pipe(
      Effect.onInterrupt(() => Fiber.interrupt(fiber)),
      Effect.ensuring(releaseAdmission(ledger, admitted.sequence)),
    ),
  );
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  // A decided denial is the typed answer of whatever settlement followed; an interruption stays one.
  return yield* deniedHere && !Cause.hasInterruptsOnly(exit.cause)
    ? exit.cause.pipe(ownerDeniedFrom, Effect.fail)
    : Effect.failCause(exit.cause);
});

const runTransaction = Effect.fn('KernelSession.transaction')(function* runTransaction<
  Services,
  Calls extends DeclaredCalls,
  Requirements,
  A,
  E,
  R,
>(
  state: SessionState<Services, Calls, Requirements>,
  body: (services: Services, facts: TransactionFacts) => Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | TransactionAborted, R> {
  return yield* Effect.uninterruptibleMask((restore) => admitAndOpen(state, body, restore));
});

/* Calls ------------------------------------------------------------------------------------------ */

type CallAdmission =
  | Refusal
  | Readonly<{ readonly answer: CallOutcome<never> }>
  | Readonly<{
      readonly declared: AnyDeclaredCall;
      readonly placement: CallRecord['placement'];
      readonly sequence: number;
    }>;

/** A call answered by the session itself, without leaving the process. */
const localRecord = (
  declared: AnyDeclaredCall,
  name: string,
  outcome: CallRecord['outcome'],
  placement: CallRecord['placement'],
  sequence: number,
): CallRecord =>
  Object.freeze({
    callerKind: 'refused',
    durationMillis: 0,
    name,
    outcome,
    placement,
    provider: declared.operation.provider,
    requirementKey: declared.requirementKey,
    route: declared.operation.route._tag,
    sequence,
  });

const declaredCallOf = (calls: DeclaredCalls, name: string): AnyDeclaredCall | undefined =>
  Object.hasOwn(calls, name) ? calls[name] : undefined;

const admitCall = <Services, Calls extends DeclaredCalls, Requirements>(
  state: SessionState<Services, Calls, Requirements>,
  name: string,
  now: number,
): CallAdmission => {
  const { ledger } = state;
  if (ledger.closed) {
    return refusal('capability_after_execution');
  }
  if (ledger.openTransaction !== null) {
    return refusal('call_inside_transaction');
  }
  const declared = declaredCallOf(state.execution.calls, name);
  if (declared === undefined) {
    return refusal('undeclared_call');
  }
  if (declared.operation.kind === 'write') {
    return refusal('write_call_reserved');
  }
  ledger.callsAttempted += 1;
  const sequence = ledger.callsAttempted;
  const placement = ledger.anyTransactionEnded ? 'after' : 'before';
  if (ledger.ownerDenied) {
    const answer = CallForbiddenSchema.make({ reason: 'The owner rule denied this execution; the call was not sent' });
    ledger.records.push(localRecord(declared, name, answer._tag, placement, sequence));
    return { answer };
  }
  if (ledger.callsSent >= state.execution.budget.maxCalls || durationSpent(state, now)) {
    const answer = CallUnavailableSchema.make({ reason: 'The execution has spent its call budget', retryable: false });
    ledger.records.push(localRecord(declared, name, answer._tag, placement, sequence));
    return { answer };
  }
  ledger.callsSent += 1;
  ledger.callsInFlight.set(
    sequence,
    Object.freeze({ ...localRecord(declared, name, 'Interrupted', placement, sequence), callerKind: 'unknown' }),
  );
  return { declared, placement, sequence };
};

/**
 * Accounts for one admitted call exactly once: its executor's record when it reported, otherwise the
 * record it was admitted with (`Interrupted`) or, for a defect, `Unavailable`. A call already accounted
 * for is left as it is.
 */
const settleCall = (ledger: Ledger, sequence: number, exit: Exit.Exit<CallExecution>) =>
  Effect.sync(() => {
    const pending = ledger.callsInFlight.get(sequence);
    if (pending === undefined) {
      return;
    }
    ledger.callsInFlight.delete(sequence);
    if (Exit.isSuccess(exit)) {
      ledger.records.push(exit.value.record);
    } else {
      ledger.records.push(
        Cause.hasInterruptsOnly(exit.cause) ? pending : Object.freeze({ ...pending, outcome: 'Unavailable' as const }),
      );
    }
  });

/**
 * Admission and the fork are one uninterruptible step, so an interruption lands only on the join, and
 * the caller settles the call after it: a fiber interrupted before it ran never reached its own
 * `settleCall`, and must not leave the call in flight.
 */
const admitAndSend = Effect.fnUntraced(function* admitAndSend<Services, Calls extends DeclaredCalls, Requirements>(
  state: SessionState<Services, Calls, Requirements>,
  name: string,
  input: CallExecutionRequest['input'],
  restore: <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) => Effect.Effect<X, Y, Z>,
): Effect.fn.Return<CallOutcome<unknown> | WriteCallOutcome<unknown>> {
  const now = yield* Clock.currentTimeMillis;
  const admitted = yield* Effect.sync(() => admitCall(state, name, now));
  if ('refusal' in admitted) {
    return yield* die(admitted.refusal, `The call '${name}' was refused: ${admitted.refusal}`);
  }
  if ('answer' in admitted) {
    return admitted.answer;
  }
  const { execution, ledger } = state;
  const { sequence } = admitted;
  const executing = state.ports
    .execute({
      declared: admitted.declared,
      execution: {
        callerSource: execution.callerSource,
        facts: execution.facts,
        scope: execution.scope,
      },
      input,
      name,
      placement: admitted.placement,
      sequence,
    })
    .pipe(Effect.onExit((exit) => settleCall(ledger, sequence, exit)));
  // Forked into the work scope, so settling the session interrupts a call still in flight and accounts for it.
  const fiber = yield* Effect.forkIn(executing, state.workScope);
  const executed = yield* restore(Fiber.join(fiber)).pipe(
    Effect.onInterrupt(() => Fiber.interrupt(fiber)),
    Effect.ensuring(settleCall(ledger, sequence, Exit.interrupt())),
  );
  return executed.outcome;
});

const runCall = Effect.fn('KernelSession.call')(function* runCall<Services, Calls extends DeclaredCalls, Requirements>(
  state: SessionState<Services, Calls, Requirements>,
  name: string,
  input: CallExecutionRequest['input'],
): Effect.fn.Return<CallOutcome<unknown> | WriteCallOutcome<unknown>> {
  return yield* Effect.uninterruptibleMask((restore) => admitAndSend(state, name, input, restore));
});

type UntypedCall = (
  name: string,
  ...args: readonly unknown[]
) => Effect.Effect<CallOutcome<unknown> | WriteCallOutcome<unknown>>;

/**
 * Where the untyped call meets its typed signature: `name` is checked against `execution.calls` before
 * anything runs, `KernelCalls` decodes an `Ok` value with that declared operation's own response schema,
 * and write calls die before they are sent, so the outcome is `CallOutcomeOf<Calls[Name]>` for the name
 * the module passed. The overload states that without an assertion.
 */
function asCallCapability<Calls extends DeclaredCalls>(call: UntypedCall): CallCapability<Calls>;
function asCallCapability(call: UntypedCall): UntypedCall {
  return call;
}

/* Session ---------------------------------------------------------------------------------------- */

/**
 * Authority before module code: no session exists for an execution its owner rule denies, whatever the rollback of the
 * check left behind. A rule that reads no owner state needs no transaction to be decided.
 */
const decideAtOpening = Effect.fnUntraced(function* decideAtOpening<
  Services,
  Calls extends DeclaredCalls,
  Requirements,
>(
  ports: KernelPorts,
  execution: KernelExecution<Calls>,
  owner: OwnerBinding<Services, Requirements>,
): Effect.fn.Return<void, TransactionAborted> {
  if (owner.decideWithoutState !== undefined) {
    const decision = owner.decideWithoutState();
    return yield* decision === 'allowed'
      ? Effect.void
      : new TransactionAborted({ reason: decision === 'denied' ? 'owner_denied' : 'owner_unavailable' });
  }
  let deniedAtOpen = false;
  const checkExit = yield* Effect.exit(
    ports.checkOwner(
      { execution: transactionExecution(execution), sequence: 0 },
      observingDenial(owner, () => {
        deniedAtOpen = true;
      }),
    ),
  );
  if (Exit.isFailure(checkExit)) {
    return yield* deniedAtOpen ? checkExit.cause.pipe(ownerDeniedFrom, Effect.fail) : Effect.failCause(checkExit.cause);
  }
  return yield* Effect.void;
});

const openSession = Effect.fn('KernelSessions.open')(function* openSession<
  Services,
  Calls extends DeclaredCalls,
  Requirements,
  Identity extends ExecutionIdentity,
>(
  ports: KernelPorts,
  execution: KernelExecution<Calls, Identity>,
  owner: OwnerBinding<Services, Requirements>,
): Effect.fn.Return<KernelSession<Services, Calls, Identity>, TransactionAborted, Requirements | Scope.Scope> {
  const captured = yield* Effect.context<Requirements>();
  const sessionScope = yield* Scope.Scope;
  const startedAt = yield* Clock.currentTimeMillis;
  yield* decideAtOpening(ports, execution, owner);

  const workScope = yield* Scope.fork(sessionScope, 'parallel');
  const ledger: Ledger = {
    anyTransactionEnded: false,
    callsAttempted: 0,
    callsInFlight: new Map(),
    callsSent: 0,
    closed: false,
    openTransaction: null,
    ownerDenied: false,
    records: [],
    transactions: 0,
  };
  yield* Scope.addFinalizer(
    sessionScope,
    Effect.sync(() => {
      ledger.closed = true;
    }),
  );
  const state: SessionState<Services, Calls, Requirements> = {
    captured,
    execution,
    ledger,
    owner,
    ports,
    startedAt,
    workScope,
  };
  const capabilities: ExecutionCapabilities<Services, Calls, Identity> = {
    call: asCallCapability<Calls>((name, ...args) => runCall(state, name, args[0])),
    execution: execution.facts,
    transaction: (body) => runTransaction(state, body),
  };
  return Object.freeze({
    callRecords: Effect.sync(() =>
      Object.freeze(ledger.records.toSorted((left, right) => left.sequence - right.sequence)),
    ),
    capabilities: Object.freeze(capabilities),
    ownerDenied: Effect.sync(() => ledger.ownerDenied),
    remainingMillis: Clock.currentTimeMillis.pipe(
      Effect.map((now) => Math.max(0, startedAt + execution.budget.maxDurationMillis - now)),
    ),
    settle: Effect.sync(() => {
      ledger.closed = true;
    }).pipe(
      Effect.andThen(Scope.close(workScope, Exit.void)),
      // A call admitted while the session settled, whose caller has not yet settled it, reports here.
      Effect.andThen(
        Effect.sync(() => {
          ledger.records.push(...ledger.callsInFlight.values());
          ledger.callsInFlight.clear();
        }),
      ),
    ),
    transactionCount: Effect.sync(() => ledger.transactions),
  });
});

export const KernelSessionsLive: Layer.Layer<KernelSessions, never, KernelTransactions | KernelCalls> = Layer.effect(
  KernelSessions,
  Effect.gen(function* makeKernelSessions() {
    const kernelTransactions = yield* KernelTransactions;
    const kernelCalls = yield* KernelCalls;
    const ports: KernelPorts = {
      checkOwner: kernelTransactions.checkOwner,
      execute: kernelCalls.execute,
      open: kernelTransactions.open,
    };
    return KernelSessions.of({ open: (execution, owner) => openSession(ports, execution, owner) });
  }),
);
