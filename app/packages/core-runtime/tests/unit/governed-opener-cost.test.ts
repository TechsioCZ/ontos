import { Cause, Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { constVoid } from 'effect/Function';
import { expect, it } from 'effect-rstest';
import { AuthorizationError, SqlError } from 'effect/sql/SqlError';

import type { OwnerAuthorizationDecision } from '../../src/access/enforcement/owner-overlay.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  trustStorefrontSearchReadPrincipalContext,
  trustVerifiedGatewayPrincipalContext,
} from '../../src/auth/system-principal-context-provenance.ts';
import { validatePrincipal } from '../../src/actions/runtime.ts';
import { makeTestBoundAccessGate } from '../../src/testing/access-gate.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import type { ScopedTransactionExecutor } from '../../src/db/scoped-transaction.ts';
import type { OwnerBinding, TransactionRequest } from '../../src/execution/contract.ts';
import { KernelTransactions } from '../../src/execution/kernel-transactions.ts';
import { KernelTransactionsLive } from '../../src/execution/transaction.ts';
import {
  ApplicationCompositionAuthorityError,
  enterGovernedTransaction,
  lockApplicationCompositionAuthority,
  openGovernedTransaction,
} from '../../src/modules/application-composition-authority.ts';
import { defineOntosModuleManifest } from '../../src/modules/manifest.ts';
import { defineSystemModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineVerticalRuntimeRegistration } from '../../src/modules/runtime-registration.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { OperationContextUnavailable } from '../../src/operations/errors.ts';
import type { ContextAccessService } from '../../src/permissions/context-access.ts';
import { defineRead } from '../../src/reads/definition.ts';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '../../src/reads/errors.ts';
import { makeReadRuntime } from '../../src/reads/runtime.ts';
import { TransactionAborted } from '../../src/sdk/index.ts';
import { readAnswer } from '../../src/sdk/read.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { fixtureReadAccess } from '../support/access-declaration-fixtures.ts';
import { makeTestDatabase } from '../support/database.ts';
import { openModuleEntrypointGateway } from '../support/open-module-entrypoint-gateway.ts';

/**
 * Cost and authorization order of the governed transaction opener, on a recording executor that models
 * the composition fence, the scope settings, the gateway grant, the authority row and PostgreSQL's
 * statement clock.
 *
 * The ruled order (rulings-perf P-2 PF-OPENER with Astra's repair, rulings-foundation F-5): a fenced
 * governed transaction opens with four statements after BEGIN, in this order: fence, post-lock authority
 * snapshot, scope install, scope read-back carrying the trusted statement time. One without an admitted
 * revision opens with at most three (role, install, read-back with the time). The owner rule is decided
 * in every transaction, and no opener reads the Outbox subscription authority.
 */
const FENCED_OPENER_STATEMENTS = 4;
const UNFENCED_OPENER_STATEMENTS = 3;

const tenantId = '10000000-0000-4000-8000-00000000000a';
const activeRevision = 'a'.repeat(64);
const nextRevision = 'b'.repeat(64);
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '10000000-0000-4000-8000-00000000000b',
  authContextRef: 'better-auth-session:governed-opener-cost',
  authMethod: 'session',
  principalId: '10000000-0000-4000-8000-00000000000c',
  tenantId,
});
const sessionScope: OperationalScope = { ...principal, correlationId: 'governed-opener-cost' };
const sessionRole = 'ontos_runtime';
const gatewayAudience = 'party-registry';
const gatewayRole = 'party_registry_runtime';
const gatewayScope = trustVerifiedGatewayPrincipalContext(sessionScope, activeRevision, {
  assertion: Redacted.make('eyJhbGciOiJub25lIn0.eyJ0ZW5hbnRfaWQiOiJ0In0.c2lnbmF0dXJl'),
  audience: gatewayAudience,
});
/** Every scope authority the opener installs through: session settings and a gateway grant. */
const fencedRoles = [
  [sessionScope, sessionRole],
  [gatewayScope, gatewayRole],
] as const;
const clockOrigin = DateTime.toEpochMillis(DateTime.makeUnsafe('2026-12-08T09:00:00.000Z'));
/** How far the model clock moves while a publisher holds the fence. */
const publisherHoldMillis = 60_000;
const FENCE_LOCK = 'pg_advisory_xact_lock_shared';
const AUTHORITY_TABLE = 'application_composition_authority';
const STATEMENT_CLOCK = 'statement_timestamp()';
const SESSION_INSTALL = 'set_config';
const GATEWAY_INSTALL = 'establish_gateway_scope';
const BODY_MARKER = 'select body_marker';
const COMMIT = /^commit/iu;
const ROLLBACK = /^rollback/iu;

/** The authority row, as the publisher last committed it. */
interface AuthorityState {
  phase: 'active' | 'draining' | 'migrated' | 'sealed';
  revision: string;
  unexpired: boolean;
}

const isControl = (statement: string) =>
  /^(?:begin|commit|rollback|start transaction|set transaction)/iu.test(statement);

const isScopeInstall = (statement: string) =>
  statement.includes(SESSION_INSTALL) || statement.includes(GATEWAY_INSTALL);

const isScopeReadBack = (statement: string) =>
  statement.includes("current_setting('ontos.tenant_id'") || statement.includes('trust.current_tenant_id()');

interface ModelOptions {
  /** When true, the gateway grant of the scope assertion has expired: its establishment is refused. */
  readonly grantExpired?: boolean;
  /** When present, the fence statement waits for it: a publisher holds the key exclusively until then. */
  readonly publisher?: Readonly<{
    readonly committed: Deferred.Deferred<null>;
    readonly queued: Deferred.Deferred<null>;
  }>;
  /** The connected role every statement reports. */
  readonly role: string;
}

const expiredGrant = () => new SqlError({ reason: new AuthorizationError({ cause: { code: '42501' } }) });

/**
 * A scripted PostgreSQL: every statement starts one millisecond after the previous one; the fence statement
 * starts, then waits for the publisher, whose commit moves the clock by `publisherHoldMillis`.
 */
const makeModel = (options: ModelOptions) =>
  Effect.gen(function* makeOpenerModel() {
    const statements: string[] = [];
    const authority: AuthorityState = { phase: 'active', revision: activeRevision, unexpired: true };
    const settings = { legalEntityId: '', tenantId: '' };
    const clock = { lockGrantedAt: Number.NaN, millis: clockOrigin };
    const answer = (statement: string, params: readonly unknown[], startedAt: number): readonly object[] => {
      if (statement === 'select current_user::text as role') {
        return [{ role: options.role }];
      }
      if (statement.includes(SESSION_INSTALL)) {
        settings.tenantId = String(params[0]);
        settings.legalEntityId = String(params[1]);
        return [];
      }
      if (statement.includes(GATEWAY_INSTALL)) {
        settings.tenantId = tenantId;
        return [{ legal_entity_id: '', tenant_id: tenantId }];
      }
      if (isScopeReadBack(statement)) {
        const scope = { legal_entity_id: settings.legalEntityId, role: options.role, tenant_id: settings.tenantId };
        return [
          statement.includes(STATEMENT_CLOCK)
            ? { ...scope, operation_at: DateTime.toDateUtc(DateTime.makeUnsafe(startedAt)) }
            : scope,
        ];
      }
      if (statement.includes('transaction_isolation') && !statement.includes(FENCE_LOCK)) {
        return [{ isolation: 'read committed' }];
      }
      if (statement.includes(`from "core"."${AUTHORITY_TABLE}"`)) {
        // Matching selects through the query builder, which maps columns by position.
        return [
          statement.includes('subscriptions_json')
            ? {
                phase: authority.phase,
                revision: authority.revision,
                subscriptionsJson: [],
                unexpired: authority.unexpired,
              }
            : { ...authority },
        ];
      }
      return [];
    };
    const executor = yield* makeTestDatabase(
      (statement, params) =>
        Effect.gen(function* executeModelStatement() {
          statements.push(statement);
          clock.millis += 1;
          const startedAt = clock.millis;
          if (options.grantExpired === true && statement.includes(GATEWAY_INSTALL)) {
            return yield* expiredGrant();
          }
          if (!statement.includes(FENCE_LOCK)) {
            return answer(statement, params, startedAt);
          }
          if (options.publisher !== undefined) {
            yield* Deferred.succeed(options.publisher.queued, null);
            yield* Deferred.await(options.publisher.committed);
          }
          clock.lockGrantedAt = clock.millis;
          return statement.includes('transaction_isolation')
            ? [{ isolation: 'read committed', role: options.role }]
            : [];
        }),
      // The model answers the role itself, so the role statement is recorded too.
      { currentRole: null },
    );
    const transactions = Context.get(
      yield* Layer.build(KernelTransactionsLive.pipe(Layer.provide(Layer.succeed(CoreDatabase, { executor })))),
      KernelTransactions,
    );
    /** The publisher's commit: the new authority row becomes visible and the clock moves while it held the key. */
    const publish = (next: Partial<AuthorityState>) =>
      Effect.sync(() => {
        Object.assign(authority, next);
        clock.millis += publisherHoldMillis;
      });
    return { authority, clock, executor, publish, statements, transactions };
  });

const makePublisher = Effect.gen(function* makePublisher() {
  return { committed: yield* Deferred.make<null>(), queued: yield* Deferred.make<null>() };
});

const request = (scope: OperationalScope, compositionRevision?: string, sequence = 1): TransactionRequest => ({
  execution: { facts: { compositionRevision }, scope, transactionMode: 'session_default' },
  sequence,
});

interface RecordingOwner {
  readonly binding: OwnerBinding<ScopedTransactionExecutor, never>;
  readonly built: () => number;
  readonly decidedAt: DateTime.Utc[];
}

/** An owner whose rule answers the next scripted decision and records the instant it was asked at. */
const recordingOwner = (decisions: OwnerAuthorizationDecision[]): RecordingOwner => {
  const decidedAt: DateTime.Utc[] = [];
  let built = 0;
  return {
    binding: {
      build: (transaction) =>
        Effect.sync(() => {
          built += 1;
          return transaction;
        }),
      decide: (_transaction, operationAt) =>
        Effect.sync(() => {
          decidedAt.push(operationAt);
          return decisions.shift() ?? 'allowed';
        }),
      seal: (transaction) => ({ close: constVoid, transaction }),
    },
    built: () => built,
    decidedAt,
  };
};

const abortedReason = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? (exit.cause.reasons
        .filter(Cause.isFailReason)
        .map(({ error }) => (Schema.is(TransactionAborted)(error) ? error.reason : null))
        .find((reason) => reason !== null) ?? null)
    : null;

/** The statements between BEGIN and the first body statement (or the end), without transaction control. */
const openerStatements = (statements: readonly string[]) => {
  const body = statements.findIndex((statement) => statement.includes(BODY_MARKER));
  return (body === -1 ? statements : statements.slice(0, body)).filter((statement) => !isControl(statement));
};

it.effect('a fenced governed transaction opens in four ordered statements and reads no Outbox subscriptions', () =>
  Effect.scoped(
    Effect.forEach(
      fencedRoles,
      ([scope, role]) =>
        Effect.gen(function* fencedCost() {
          const model = yield* makeModel({ role });
          const owner = recordingOwner([]);
          yield* model.transactions.open(request(scope, activeRevision), owner.binding, () =>
            model.executor.execute(BODY_MARKER),
          );
          const opener = openerStatements(model.statements);
          expect(opener).toHaveLength(FENCED_OPENER_STATEMENTS);
          const [fence = '', authority = '', install = '', readBack = ''] = opener;
          expect(fence).toContain(FENCE_LOCK);
          expect(fence).toContain('transaction_isolation');
          // Neither the authority snapshot nor the trusted instant may come from the pre-wait statement.
          expect(fence).not.toContain(AUTHORITY_TABLE);
          expect(fence).not.toContain('statement_timestamp');
          expect(opener.filter((statement) => statement.includes(AUTHORITY_TABLE))).toEqual([authority]);
          expect(authority).not.toContain('subscriptions_json');
          expect(install).toContain(role === gatewayRole ? GATEWAY_INSTALL : SESSION_INSTALL);
          expect(isScopeReadBack(readBack)).toBe(true);
          expect(readBack).toContain(STATEMENT_CLOCK);
          expect(model.statements.some((statement) => statement.includes('subscriptions_json'))).toBe(false);
          expect(model.statements.at(-1)).toMatch(COMMIT);
          // The owner rule was decided in this transaction, once, before the services were built.
          expect(owner.decidedAt).toHaveLength(1);
          expect(owner.built()).toBe(1);
        }),
      { discard: true },
    ),
  ),
);

it.effect('an unfenced transaction opens in at most three statements, the trusted time in the read-back', () =>
  Effect.scoped(
    Effect.gen(function* unfencedCost() {
      const model = yield* makeModel({ role: sessionRole });
      const owner = recordingOwner([]);
      const operationAt = yield* model.transactions.open(request(sessionScope), owner.binding, (_services, facts) =>
        model.executor.execute(BODY_MARKER).pipe(Effect.as(facts.operationAt)),
      );
      const opener = openerStatements(model.statements);
      expect(opener.length).toBeLessThanOrEqual(UNFENCED_OPENER_STATEMENTS);
      expect(opener.some((statement) => statement.includes(FENCE_LOCK))).toBe(false);
      const install = opener.findIndex(isScopeInstall);
      const readBack = opener.findIndex(isScopeReadBack);
      expect(install).toBeGreaterThanOrEqual(0);
      expect(readBack).toBeGreaterThan(install);
      expect(readBack).toBe(opener.length - 1);
      expect(opener.at(-1)).toContain(STATEMENT_CLOCK);
      expect(model.statements).not.toContain('select statement_timestamp() as operation_at');
      // The owner rule is decided once, at the start of the read-back statement.
      const readBackStartedAt = clockOrigin + model.statements.indexOf(opener.at(-1) ?? '') + 1;
      expect(DateTime.toEpochMillis(operationAt)).toBe(readBackStartedAt);
      expect(owner.decidedAt.map(DateTime.toEpochMillis)).toEqual([readBackStartedAt]);
    }),
  ),
);

it.effect('the owner check and every body transaction pay the same opener and decide the owner rule', () =>
  Effect.scoped(
    Effect.gen(function* everyTransactionDecides() {
      const model = yield* makeModel({ role: sessionRole });
      // Admission allowed; the policy then changed before the body transaction opened.
      const owner = recordingOwner(['allowed', 'denied']);
      yield* model.transactions.checkOwner(request(sessionScope, activeRevision, 0), owner.binding);
      expect(model.statements.at(-1)).toMatch(ROLLBACK);
      const checkStatements = model.statements.length;
      let ran = false;
      const exit = yield* Effect.exit(
        model.transactions.open(request(sessionScope, activeRevision), owner.binding, () =>
          Effect.sync(() => {
            ran = true;
          }),
        ),
      );
      expect(abortedReason(exit)).toBe('owner_denied');
      expect(ran).toBe(false);
      expect(owner.built()).toBe(0);
      expect(owner.decidedAt).toHaveLength(2);
      const bodyTransaction = model.statements.slice(checkStatements);
      expect(openerStatements(bodyTransaction)).toHaveLength(FENCED_OPENER_STATEMENTS);
      expect(bodyTransaction.at(-1)).toMatch(ROLLBACK);
    }),
  ),
);

it.effect('a composition writer queued ahead of the opener is still refused after its commit', () =>
  Effect.scoped(
    Effect.forEach(
      fencedRoles,
      ([scope, role]) =>
        Effect.gen(function* queuedWriter() {
          const publisher = yield* makePublisher;
          const model = yield* makeModel({ publisher, role });
          const owner = recordingOwner([]);
          let ran = false;
          const opening = yield* Effect.forkChild(
            Effect.exit(
              model.transactions.open(request(scope, activeRevision), owner.binding, () =>
                Effect.sync(() => {
                  ran = true;
                }),
              ),
            ),
          );
          // The opener's fence statement started and waits; the publisher replaces the release and commits.
          yield* Deferred.await(publisher.queued);
          yield* model.publish({ revision: nextRevision });
          yield* Deferred.succeed(publisher.committed, null);
          const exit = yield* Fiber.join(opening);
          expect(abortedReason(exit)).toBe('composition_changed');
          expect(ran).toBe(false);
          expect(owner.decidedAt).toEqual([]);
          expect(model.statements.at(-1)).toMatch(ROLLBACK);
        }),
      { discard: true },
    ),
  ),
);

it.effect('a replaced composition is refused before any scope statement, even when the install would fail', () =>
  Effect.scoped(
    Effect.forEach(
      fencedRoles,
      ([scope, role]) =>
        Effect.gen(function* refusedBeforeInstall() {
          const publisher = yield* makePublisher;
          // The gateway grant has expired too: an install would fail, but admission is decided first.
          const model = yield* makeModel({ grantExpired: true, publisher, role });
          const owner = recordingOwner([]);
          const opening = yield* Effect.forkChild(
            Effect.exit(model.transactions.open(request(scope, activeRevision), owner.binding, () => Effect.void)),
          );
          yield* Deferred.await(publisher.queued);
          yield* model.publish({ revision: nextRevision });
          yield* Deferred.succeed(publisher.committed, null);
          expect(abortedReason(yield* Fiber.join(opening))).toBe('composition_changed');
          expect(
            model.statements.filter(
              (statement) =>
                statement.includes(GATEWAY_INSTALL) ||
                statement.includes(SESSION_INSTALL) ||
                isScopeReadBack(statement),
            ),
          ).toEqual([]);
          expect(owner.decidedAt).toEqual([]);
          expect(model.statements.at(-1)).toMatch(ROLLBACK);
        }),
      { discard: true },
    ),
  ),
);

it.effect('an admitted composition whose gateway grant expired fails at the install as database_unavailable', () =>
  Effect.scoped(
    Effect.gen(function* expiredGrantAtInstall() {
      const model = yield* makeModel({ grantExpired: true, role: gatewayRole });
      const owner = recordingOwner([]);
      const exit = yield* Effect.exit(
        model.transactions.open(request(gatewayScope, activeRevision), owner.binding, () => Effect.void),
      );
      expect(abortedReason(exit)).toBe('database_unavailable');
      expect(model.statements.some((statement) => statement.includes(GATEWAY_INSTALL))).toBe(true);
      expect(owner.decidedAt).toEqual([]);
      expect(model.statements.at(-1)).toMatch(ROLLBACK);
    }),
  ),
);

/** A worker transaction opened directly by the governed opener, fenced to the active revision. */
const openWorker = (
  model: Effect.Success<ReturnType<typeof makeModel>>,
  kind: 'read' | 'worker' | 'write' = 'worker',
) =>
  model.executor.transaction((transaction) =>
    openGovernedTransaction(transaction, sessionScope, { expectedRevision: activeRevision, kind }).pipe(
      Effect.map((opened) => ({ operationAt: opened.operationAt, scope: opened.executor.scope })),
    ),
  );

const ADMISSION_MARKER = 'select admission_marker';

/**
 * A governed transaction whose scope is resolved only after admission: the fenced entry, an admission
 * statement between the phases, then the opening completed with that entry on the same transaction.
 */
const enterThenOpen = (model: Effect.Success<ReturnType<typeof makeModel>>, scope: OperationalScope) =>
  model.executor.transaction((transaction) =>
    enterGovernedTransaction(transaction, { expectedRevision: activeRevision, kind: 'read' }, (entry) =>
      Effect.gen(function* enteredOpening() {
        yield* model.executor.execute(ADMISSION_MARKER);
        const opening = yield* entry.open(scope);
        yield* model.executor.execute(BODY_MARKER);
        const reopenedAfter = model.statements.length;
        const reopened = yield* Effect.flip(entry.open(scope));
        return { opening, reopened, reopenedStatements: model.statements.slice(reopenedAfter) };
      }),
    ),
  );

/** Transaction A admits the active revision and lets its entry escape unused; A then commits. */
const escapeUnusedEntry = (model: Effect.Success<ReturnType<typeof makeModel>>) =>
  model.executor.transaction((transaction) =>
    enterGovernedTransaction(transaction, { expectedRevision: activeRevision, kind: 'read' }, Effect.succeed),
  );

it.effect('a fenced entry completed after scope resolution opens in the same four statements', () =>
  Effect.scoped(
    Effect.forEach(
      fencedRoles,
      ([scope, role]) =>
        Effect.gen(function* phasedCost() {
          const model = yield* makeModel({ role });
          const { opening, reopened, reopenedStatements } = yield* enterThenOpen(model, scope);
          const opener = openerStatements(model.statements).filter((statement) => statement !== ADMISSION_MARKER);
          expect(opener).toHaveLength(FENCED_OPENER_STATEMENTS);
          const [fence = '', authority = '', install = '', readBack = ''] = opener;
          expect(fence).toContain(FENCE_LOCK);
          expect(fence).toContain('transaction_isolation');
          expect(fence).toContain('current_user');
          expect(authority).toContain(AUTHORITY_TABLE);
          expect(authority).not.toContain('subscriptions_json');
          expect(install).toContain(role === gatewayRole ? GATEWAY_INSTALL : SESSION_INSTALL);
          expect(isScopeReadBack(readBack)).toBe(true);
          expect(readBack).toContain(STATEMENT_CLOCK);
          // Admission stays between the post-lock authority and the scope install.
          const admission = model.statements.indexOf(ADMISSION_MARKER);
          expect(admission).toBeGreaterThan(model.statements.indexOf(authority));
          expect(admission).toBeLessThan(model.statements.indexOf(install));
          // No second role, isolation or clock statement: the install reuses the role of the fence.
          expect(model.statements).not.toContain('select current_user::text as role');
          expect(model.statements.filter((statement) => statement.includes('transaction_isolation'))).toEqual([fence]);
          expect(opening.executor.scope).toEqual({ tenantId });
          expect(DateTime.toEpochMillis(opening.operationAt)).toBe(
            clockOrigin + model.statements.indexOf(readBack) + 1,
          );
          // The entry opens once: a second opening is refused without a statement.
          expect(reopened).toBeInstanceOf(OperationContextUnavailable);
          expect(reopenedStatements).toEqual([]);
          expect(model.statements.at(-1)).toMatch(COMMIT);
        }),
      { discard: true },
    ),
  ),
);

it.effect('an unused entry that outlived its transaction never opens a later transaction or none', () =>
  Effect.scoped(
    Effect.forEach(
      fencedRoles,
      ([scope, role]) =>
        Effect.gen(function* escapedEntry() {
          const model = yield* makeModel({ role });
          const entry = yield* escapeUnusedEntry(model);
          expect(model.statements.at(-1)).toMatch(COMMIT);
          // A publisher replaces the release A admitted, after A committed and released the fence.
          yield* model.publish({ revision: nextRevision });
          const afterA = model.statements.length;
          // Transaction B on the same client, which never took the fence, tries A's first opening.
          const inB = yield* model.executor.transaction(() =>
            Effect.flip(entry.open(scope)).pipe(Effect.tap(() => model.executor.execute(BODY_MARKER))),
          );
          expect(inB).toBeInstanceOf(OperationContextUnavailable);
          // Outside any transaction it is refused the same way.
          expect(yield* Effect.flip(entry.open(scope))).toBeInstanceOf(OperationContextUnavailable);
          const later = model.statements.slice(afterA);
          // B issued no install, read-back, role, fence or authority statement: only its own body and control.
          expect(later.filter((statement) => !isControl(statement))).toEqual([BODY_MARKER]);
          expect(later.at(-1)).toMatch(COMMIT);
        }),
      { discard: true },
    ),
  ),
);

it.effect('an entry opened by a fiber that outlived the use of its transaction is refused', () =>
  Effect.scoped(
    Effect.gen(function* forkedPastUse() {
      const model = yield* makeModel({ role: sessionRole });
      const release = yield* Deferred.make<null>();
      const late = yield* model.executor.transaction((transaction) =>
        enterGovernedTransaction(transaction, { expectedRevision: activeRevision, kind: 'read' }, (entry) =>
          Effect.forkDetach(Deferred.await(release).pipe(Effect.andThen(Effect.flip(entry.open(sessionScope))))),
        ),
      );
      const afterCommit = model.statements.length;
      yield* Deferred.succeed(release, null);
      expect(yield* Fiber.join(late)).toBeInstanceOf(OperationContextUnavailable);
      expect(model.statements.slice(afterCommit)).toEqual([]);
    }),
  ),
);

it.effect('a fenced entry refuses a queued replacement before admission, and its time follows the wait', () =>
  Effect.scoped(
    Effect.forEach(
      fencedRoles,
      ([scope, role]) =>
        Effect.gen(function* phasedAfterWait() {
          const refusedPublisher = yield* makePublisher;
          const refusedModel = yield* makeModel({ publisher: refusedPublisher, role });
          const refusing = yield* Effect.forkChild(Effect.flip(enterThenOpen(refusedModel, scope)));
          yield* Deferred.await(refusedPublisher.queued);
          yield* refusedModel.publish({ revision: nextRevision });
          yield* Deferred.succeed(refusedPublisher.committed, null);
          expect(yield* Fiber.join(refusing)).toBeInstanceOf(ApplicationCompositionAuthorityError);
          expect(refusedModel.statements).not.toContain(ADMISSION_MARKER);
          expect(
            refusedModel.statements.some((statement) => isScopeInstall(statement) || isScopeReadBack(statement)),
          ).toBe(false);
          expect(refusedModel.statements.at(-1)).toMatch(ROLLBACK);

          const renewedPublisher = yield* makePublisher;
          const renewedModel = yield* makeModel({ publisher: renewedPublisher, role });
          const opening = yield* Effect.forkChild(enterThenOpen(renewedModel, scope));
          yield* Deferred.await(renewedPublisher.queued);
          const fenceStartedAt = renewedModel.clock.millis;
          yield* renewedModel.publish({});
          yield* Deferred.succeed(renewedPublisher.committed, null);
          const { operationAt } = (yield* Fiber.join(opening)).opening;
          expect(DateTime.toEpochMillis(operationAt)).toBeGreaterThan(renewedModel.clock.lockGrantedAt);
          expect(DateTime.toEpochMillis(operationAt)).toBeGreaterThanOrEqual(fenceStartedAt + publisherHoldMillis);
        }),
      { discard: true },
    ),
  ),
);

it.effect('a release that starts draining while the opener waits refuses reads and admits workers', () =>
  Effect.scoped(
    Effect.gen(function* drainingWhileWaiting() {
      const readPublisher = yield* makePublisher;
      const readModel = yield* makeModel({ publisher: readPublisher, role: sessionRole });
      const reading = yield* Effect.forkChild(
        Effect.exit(
          readModel.transactions.open(
            request(sessionScope, activeRevision),
            recordingOwner([]).binding,
            () => Effect.void,
          ),
        ),
      );
      yield* Deferred.await(readPublisher.queued);
      yield* readModel.publish({ phase: 'draining' });
      yield* Deferred.succeed(readPublisher.committed, null);
      expect(abortedReason(yield* Fiber.join(reading))).toBe('composition_changed');

      const workerPublisher = yield* makePublisher;
      const workerModel = yield* makeModel({ publisher: workerPublisher, role: sessionRole });
      const working = yield* Effect.forkChild(openWorker(workerModel));
      yield* Deferred.await(workerPublisher.queued);
      const fenceStartedAt = workerModel.clock.millis;
      yield* workerModel.publish({ phase: 'draining' });
      yield* Deferred.succeed(workerPublisher.committed, null);
      const worker = yield* Fiber.join(working);
      expect(worker.scope).toEqual({ tenantId });
      expect(DateTime.toEpochMillis(worker.operationAt)).toBeGreaterThan(workerModel.clock.lockGrantedAt);
      expect(DateTime.toEpochMillis(worker.operationAt)).toBeGreaterThanOrEqual(fenceStartedAt + publisherHoldMillis);
      expect(openerStatements(workerModel.statements).length).toBeLessThanOrEqual(FENCED_OPENER_STATEMENTS);
    }),
  ),
);

it.effect('a sealed or migrated release refuses workers, and a draining one reads and writes, before any install', () =>
  Effect.scoped(
    Effect.forEach(
      [
        ['sealed', 'worker'],
        ['migrated', 'worker'],
        ['draining', 'read'],
        ['draining', 'write'],
      ] as const,
      ([phase, kind]) =>
        Effect.gen(function* refusedPhase() {
          const model = yield* makeModel({ role: sessionRole });
          yield* model.publish({ phase });
          const failure = yield* Effect.flip(openWorker(model, kind));
          expect(failure).toBeInstanceOf(ApplicationCompositionAuthorityError);
          expect(model.statements.some(isScopeInstall)).toBe(false);
        }),
      { discard: true },
    ),
  ),
);

it.effect('the authorization instant is after the lock wait, never the start of the fence statement', () =>
  Effect.scoped(
    Effect.forEach(
      fencedRoles,
      ([scope, role]) =>
        Effect.gen(function* instantAfterWait() {
          const publisher = yield* makePublisher;
          const model = yield* makeModel({ publisher, role });
          const owner = recordingOwner([]);
          const opening = yield* Effect.forkChild(
            model.transactions.open(request(scope, activeRevision), owner.binding, (_services, facts) =>
              Effect.succeed(facts.operationAt),
            ),
          );
          yield* Deferred.await(publisher.queued);
          const fenceStartedAt = model.clock.millis;
          // The publisher renews the same release while the opener waits.
          yield* model.publish({});
          yield* Deferred.succeed(publisher.committed, null);
          const operationAt = yield* Fiber.join(opening);
          expect(DateTime.toEpochMillis(operationAt)).toBeGreaterThan(model.clock.lockGrantedAt);
          expect(DateTime.toEpochMillis(operationAt)).toBeGreaterThanOrEqual(fenceStartedAt + publisherHoldMillis);
          // The owner rule was asked at the same post-wait instant the body sees.
          expect(owner.decidedAt.map(DateTime.toEpochMillis)).toEqual([DateTime.toEpochMillis(operationAt)]);
        }),
      { discard: true },
    ),
  ),
);

it.effect('only Outbox matching reads the subscription authority', () =>
  Effect.scoped(
    Effect.gen(function* subscriptionsOnlyForMatching() {
      yield* Effect.forEach(
        ['read', 'worker', 'write'] as const,
        (operation) =>
          Effect.gen(function* nonMatchingLock() {
            const model = yield* makeModel({ role: sessionRole });
            expect(
              yield* model.executor.transaction((transaction) =>
                lockApplicationCompositionAuthority(transaction, activeRevision, operation),
              ),
            ).toEqual([]);
            expect(model.statements.some((statement) => statement.includes('subscriptions_json'))).toBe(false);
          }),
        { discard: true },
      );
      const matching = yield* makeModel({ role: sessionRole });
      expect(
        yield* matching.executor.transaction((transaction) =>
          lockApplicationCompositionAuthority(transaction, activeRevision, 'match'),
        ),
      ).toEqual([]);
      expect(matching.statements.some((statement) => statement.includes('subscriptions_json'))).toBe(true);
    }),
  ),
);

const readModuleKey = 'core.shell';

/** A classic module-permission read; `ran` records each handler run. */
const classicRead = (ran: { count: number }) =>
  defineRead(
    {
      accessDeclaration: fixtureReadAccess(readModuleKey),
      accessKind: 'list',
      entrypoint: defineSystemModuleEntrypoint({
        access: 'read',
        authorization: { kind: 'context_permission', permission: 'module.access' },
        entrypointKey: 'core.shell.items',
        moduleKey: readModuleKey,
        role: 'api',
      }),
      evidencePolicy: { captureMode: 'metadata_only', policyKey: 'core.shell.items.v1' },
      inputSchema: Schema.Struct({}),
      legalEntityScope: 'forbidden',
      owningModuleKey: readModuleKey,
      permissionTarget: 'module',
      policies: [],
      readKey: 'core.shell.items',
      resultSchema: Schema.Array(Schema.String),
      schemaVersion: '1',
    },
    () =>
      Effect.sync(() => {
        ran.count += 1;
        return { evidence: { resultCount: 1 }, result: ['owner-row'] };
      }),
    () => Effect.succeed({}),
    () => ({ kind: 'module', moduleId: readModuleKey }),
  );

const readOwner = (() => {
  const base = makeModuleContractFixture({ appId: 'core-shell', moduleId: readModuleKey }).manifest;
  const manifest = defineOntosModuleManifest({
    ...base,
    publicSurface: { ...base.publicSurface, actions: [], api: {}, components: {} },
  });
  return defineVerticalRuntimeRegistration({ actions: [], manifest, outboxWorkers: [] });
})();

const allowAllContextAccess: ContextAccessService = {
  contextPermissions: ({ targets }) =>
    Effect.succeed(
      targets.map(({ moduleId, permission }) => ({ decision: 'allowed', key: `${moduleId}:${permission}` })),
    ),
  legalEntities: ({ legalEntityIds }) => Effect.succeed(legalEntityIds.map((key) => ({ decision: 'allowed', key }))),
  modules: ({ moduleIds }) => Effect.succeed(moduleIds.map((key) => ({ decision: 'allowed', key }))),
  resources: ({ resources }) =>
    Effect.succeed(
      resources.map((resource) => ({
        decision: 'allowed',
        key: `${resource.moduleId}:${resource.resourceType}:${resource.resourceId}`,
      })),
    ),
  tenants: ({ tenantIds }) => Effect.succeed(tenantIds.map((key) => ({ decision: 'allowed', key }))),
};

/**
 * A classic governed read (inbound revision: the enclosing transaction takes the fence) whose owner grant
 * holds until `grantValidUntil`. The owner rule answers by the instant it is asked at.
 */
const runClassicRead = (model: Effect.Success<ReturnType<typeof makeModel>>, grantValidUntil: number) => {
  const decidedAt: DateTime.Utc[] = [];
  const ran = { count: 0 };
  const runtime = makeReadRuntime(
    { executor: model.executor },
    openModuleEntrypointGateway,
    { resolve: () => Effect.succeed(sessionScope) },
    allowAllContextAccess,
    {
      ownerAuthorizationOverlay: {
        authorize: (_transaction, input) =>
          Effect.sync(() => {
            decidedAt.push(input.operationAt);
            return DateTime.toEpochMillis(input.operationAt) < grantValidUntil ? 'allowed' : 'denied';
          }),
      },
      ownerRegistration: readOwner,
    },
  );
  const reading = runtime.runRead({
    input: {},
    principal: trustVerifiedGatewayPrincipalContext(sessionScope, activeRevision),
    registration: classicRead(ran),
    transport: { correlationId: sessionScope.correlationId },
  });
  return { decidedAt, ran, reading };
};

it.effect('a classic read decides its owner rule after the composition lock wait, not at BEGIN', () =>
  Effect.scoped(
    Effect.gen(function* classicReadAfterWait() {
      const publisher = yield* makePublisher;
      const model = yield* makeModel({ publisher, role: sessionRole });
      // The grant is valid when the transaction begins and expires while a publisher holds the fence.
      const grantValidUntil = clockOrigin + publisherHoldMillis / 2;
      const read = runClassicRead(model, grantValidUntil);
      const reading = yield* Effect.forkChild(Effect.exit(read.reading));
      yield* Deferred.await(publisher.queued);
      const fenceStartedAt = model.clock.millis;
      expect(fenceStartedAt).toBeLessThan(grantValidUntil);
      // The publisher renews the same release while the read waits.
      yield* model.publish({});
      yield* Deferred.succeed(publisher.committed, null);
      const exit = yield* Fiber.join(reading);
      expect(Exit.isFailure(exit) && Schema.is(ReadPermissionDenied)(Cause.squash(exit.cause))).toBe(true);
      expect(read.ran.count).toBe(0);
      const [decided] = read.decidedAt.map(DateTime.toEpochMillis);
      expect(read.decidedAt).toHaveLength(1);
      expect(decided).toBeGreaterThan(model.clock.lockGrantedAt);
      expect(decided).toBeGreaterThanOrEqual(fenceStartedAt + publisherHoldMillis);
      // The instant is the opener's scope read-back statement time, after the fence and the install.
      const readBack = model.statements.findIndex(
        (statement) => isScopeReadBack(statement) && statement.includes(STATEMENT_CLOCK),
      );
      expect(readBack).toBeGreaterThan(model.statements.findIndex((statement) => statement.includes(FENCE_LOCK)));
      expect(readBack).toBeGreaterThan(model.statements.findIndex(isScopeInstall));
      expect(model.statements).not.toContain('select transaction_timestamp() as operation_at');
    }),
  ),
);

it.effect('a classic read whose grant outlives the opener runs its handler once', () =>
  Effect.scoped(
    Effect.gen(function* classicReadWithoutWait() {
      const model = yield* makeModel({ role: sessionRole });
      const read = runClassicRead(model, clockOrigin + publisherHoldMillis / 2);
      expect(yield* read.reading).toEqual(['owner-row']);
      expect(read.ran.count).toBe(1);
      expect(read.decidedAt).toHaveLength(1);
      expect(model.statements.filter((statement) => statement.includes(FENCE_LOCK))).toHaveLength(1);
    }),
  ),
);

/** The same governed read in the `{ run }` form: its module code opens one transaction. */
const runFormRead = (ran: { count: number }) => {
  const classic = classicRead(ran);
  return defineRead(
    classic.descriptor,
    {
      run: (_input, context) =>
        context.transaction(() =>
          Effect.sync(() => {
            ran.count += 1;
            return readAnswer(['owner-row'], { resultCount: 1 });
          }),
        ),
    },
    () => Effect.succeed({}),
    () => ({ kind: 'module', moduleId: readModuleKey }),
  );
};

it.effect('a governed { run } read decides its owner rule in its admission transaction, with no owner check', () =>
  Effect.scoped(
    Effect.gen(function* runFormAdmissionDecides() {
      const model = yield* makeModel({ role: sessionRole });
      const decidedAt: DateTime.Utc[] = [];
      const ran = { count: 0 };
      const read = (grantValidUntil: number) =>
        makeReadRuntime(
          { executor: model.executor },
          openModuleEntrypointGateway,
          { resolve: () => Effect.succeed(sessionScope) },
          allowAllContextAccess,
          {
            ownerAuthorizationOverlay: {
              authorize: (_transaction, input) =>
                Effect.sync(() => {
                  decidedAt.push(input.operationAt);
                  return DateTime.toEpochMillis(input.operationAt) < grantValidUntil ? 'allowed' : 'denied';
                }),
            },
            ownerRegistration: readOwner,
          },
        ).runRead({
          input: {},
          principal: trustVerifiedGatewayPrincipalContext(sessionScope, activeRevision),
          registration: runFormRead(ran),
          transport: { correlationId: sessionScope.correlationId },
        });
      expect(yield* read(clockOrigin + publisherHoldMillis)).toEqual(['owner-row']);
      expect(ran.count).toBe(1);
      // Admission (decided at its read-back), the module's transaction (decided again), the evidence: no
      // transaction opens only to decide the owner rule and roll back.
      expect(decidedAt).toHaveLength(2);
      expect(model.statements.filter((statement) => ROLLBACK.test(statement))).toEqual([]);
      expect(model.statements.filter((statement) => COMMIT.test(statement))).toHaveLength(3);
      const firstReadBack = model.statements.findIndex(
        (statement) => isScopeReadBack(statement) && statement.includes(STATEMENT_CLOCK),
      );
      expect(firstReadBack).toBeLessThan(model.statements.findIndex((statement) => COMMIT.test(statement)));
      // Denied at admission: no module code and no body transaction, and the denial evidence is written.
      decidedAt.length = 0;
      const exit = yield* Effect.exit(read(clockOrigin));
      expect(Exit.isFailure(exit) && Schema.is(ReadPermissionDenied)(Cause.squash(exit.cause))).toBe(true);
      expect(ran.count).toBe(1);
      expect(decidedAt).toHaveLength(1);
      expect(model.statements.at(-1)).toMatch(COMMIT);
    }),
  ),
);

const EVIDENCE_INSERT = 'insert into "core"."data_access_events"';
const isSavepointControl = (statement: string) =>
  /^(?:savepoint|release savepoint|rollback to savepoint)/iu.test(statement);

it.effect(
  'an inbound classic read completes its admission opening with the entry: four statements, no second opener',
  () =>
    Effect.scoped(
      Effect.gen(function* inboundClassicOpener() {
        const model = yield* makeModel({ role: sessionRole });
        const read = runClassicRead(model, clockOrigin + publisherHoldMillis / 2);
        expect(yield* read.reading).toEqual(['owner-row']);
        const work = model.statements.filter((statement) => !isControl(statement) && !isSavepointControl(statement));
        const [fence = '', authority = '', install = '', readBack = '', evidence = ''] = work;
        expect(work).toHaveLength(FENCED_OPENER_STATEMENTS + 1);
        expect(fence).toContain(FENCE_LOCK);
        expect(fence).toContain('transaction_isolation');
        expect(authority).toContain(AUTHORITY_TABLE);
        expect(install).toContain(SESSION_INSTALL);
        expect(isScopeReadBack(readBack)).toBe(true);
        expect(readBack).toContain(STATEMENT_CLOCK);
        expect(evidence).toContain(EVIDENCE_INSERT);
        // The body reuses the role and isolation of the admission fence: no role, isolation or fence again.
        expect(model.statements).not.toContain('select current_user::text as role');
        expect(model.statements.filter((statement) => statement.includes('transaction_isolation'))).toEqual([fence]);
        expect(model.statements.filter((statement) => statement.includes(FENCE_LOCK))).toEqual([fence]);
        // The owner rule is decided at the read-back's post-wait statement time.
        expect(read.decidedAt.map(DateTime.toEpochMillis)).toEqual([
          clockOrigin + model.statements.indexOf(readBack) + 1,
        ]);
        expect(model.statements.at(-1)).toMatch(COMMIT);
      }),
    ),
);

it.effect('an inbound classic read denied after its opening rolls its body back and commits the denial evidence', () =>
  Effect.scoped(
    Effect.gen(function* inboundClassicDenial() {
      const model = yield* makeModel({ role: sessionRole });
      // The grant ended before the read began: the owner rule denies at the opener's instant.
      const read = runClassicRead(model, clockOrigin);
      const exit = yield* Effect.exit(read.reading);
      expect(Exit.isFailure(exit) && Schema.is(ReadPermissionDenied)(Cause.squash(exit.cause))).toBe(true);
      expect(read.ran.count).toBe(0);
      const rolledBack = model.statements.findIndex((statement) => /^rollback to savepoint/iu.test(statement));
      const readBack = model.statements.findIndex(
        (statement) => isScopeReadBack(statement) && statement.includes(STATEMENT_CLOCK),
      );
      const evidence = model.statements.findIndex((statement) => statement.includes(EVIDENCE_INSERT));
      expect(readBack).toBeGreaterThan(model.statements.findIndex((statement) => statement.includes(FENCE_LOCK)));
      expect(rolledBack).toBeGreaterThan(readBack);
      expect(evidence).toBeGreaterThan(rolledBack);
      expect(model.statements.filter((statement) => statement.includes(FENCE_LOCK))).toHaveLength(1);
      // Only the denial evidence's own scoped write asks for the role, after the body rolled back.
      expect(model.statements.indexOf('select current_user::text as role')).toBeGreaterThan(rolledBack);
      expect(model.statements.at(-1)).toMatch(COMMIT);
    }),
  ),
);

it.effect(
  'an inbound classic read whose composition changed while it waited is refused before any scope statement',
  () =>
    Effect.scoped(
      Effect.gen(function* inboundClassicChanged() {
        const publisher = yield* makePublisher;
        const model = yield* makeModel({ publisher, role: sessionRole });
        const read = runClassicRead(model, clockOrigin + publisherHoldMillis * 2);
        const reading = yield* Effect.forkChild(Effect.exit(read.reading));
        yield* Deferred.await(publisher.queued);
        yield* model.publish({ revision: nextRevision });
        yield* Deferred.succeed(publisher.committed, null);
        const exit = yield* Fiber.join(reading);
        expect(Exit.isFailure(exit) && Schema.is(ReadHandlerUnavailable)(Cause.squash(exit.cause))).toBe(true);
        expect(read.ran.count).toBe(0);
        expect(read.decidedAt).toEqual([]);
        expect(model.statements.some(isScopeInstall)).toBe(false);
        expect(model.statements.some((statement) => statement.includes(EVIDENCE_INSERT))).toBe(false);
        expect(model.statements.at(-1)).toMatch(ROLLBACK);
      }),
    ),
);

const fences = (statements: readonly string[]) =>
  statements.filter((statement) => statement.includes(FENCE_LOCK)).length;

/** A scope resolver that counts how often a read resolved its scope. */
const countingResolver = (resolved: { count: number }) => ({
  resolve: () =>
    Effect.sync(() => {
      resolved.count += 1;
      return sessionScope;
    }),
});

/** The storefront edge's search read of a Storefront Client: one assertion, presented again within its 5 s life. */
const storefrontSearchRead = trustStorefrontSearchReadPrincipalContext(
  trustVerifiedGatewayPrincipalContext(sessionScope, activeRevision, undefined, {
    appId: 'commerce-storefront-api',
    buildMarker: 'storefront-edge-release',
    principalId: '10000000-0000-4000-8000-00000000000d',
  }),
  { expiresAtEpochSeconds: 5, jti: '10000000-0000-4000-8000-00000000000e' },
);

/** A `{ run }` read the storefront edge makes for its Storefront Client, decided by the access gate. */
const storefrontRead = (ran: { count: number }) =>
  defineRead(
    {
      accessActor: {
        callers: ['commerce-storefront-api'],
        reason: 'The storefront edge relays an anonymous visitor of its Storefront Client.',
        subject: 'rights',
        subjectWorkloads: ['commerce.storefront-client'],
      },
      accessDeclaration: fixtureReadAccess(readModuleKey),
      accessKind: 'detail',
      entrypoint: defineSystemModuleEntrypoint({
        access: 'read',
        authorization: { kind: 'protected' },
        entrypointKey: 'core.shell.storefront-items',
        moduleKey: readModuleKey,
        role: 'api',
      }),
      evidencePolicy: { captureMode: 'metadata_only', policyKey: 'core.shell.storefront-items.v1' },
      inputSchema: Schema.Struct({}),
      legalEntityScope: 'forbidden',
      owningModuleKey: readModuleKey,
      policies: [],
      readKey: 'core.shell.storefront-items',
      resultSchema: Schema.Array(Schema.String),
      schemaVersion: '1',
    },
    {
      run: (_input, context) =>
        context.transaction(() =>
          Effect.sync(() => {
            ran.count += 1;
            return readAnswer(['owner-row'], { resultCount: 1 });
          }),
        ),
    },
    () => Effect.succeed({}),
  );

it.effect('a storefront search read is admitted once per process and reused until it expires', () =>
  Effect.scoped(
    Effect.gen(function* reuseStorefrontSearchReadAdmission() {
      const model = yield* makeModel({ role: sessionRole });
      const resolved = { count: 0 };
      const ran = { count: 0 };
      const registration = storefrontRead(ran);
      const runtime = makeReadRuntime(
        { executor: model.executor },
        openModuleEntrypointGateway,
        countingResolver(resolved),
        allowAllContextAccess,
        {
          accessDecision: makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } }).bound,
          ownerAuthorizationOverlay: { authorize: () => Effect.succeed('allowed') },
          ownerRegistration: readOwner,
        },
      );
      const read = runtime.runRead({
        input: {},
        principal: storefrontSearchRead,
        registration,
        transport: { correlationId: sessionScope.correlationId },
      });
      expect(yield* read).toEqual(['owner-row']);
      const admittedAfter = model.statements.length;
      expect(yield* read).toEqual(['owner-row']);
      expect(ran.count).toBe(2);
      // The second request resolved no scope, decided no gate and opened no admission transaction: only the module's
      // own transaction and its evidence remain.
      expect(resolved.count).toBe(1);
      expect(fences(model.statements.slice(admittedAfter))).toBe(fences(model.statements.slice(0, admittedAfter)) - 1);
      // Once the assertion expired its admission is never used again.
      yield* TestClock.adjust('5 seconds');
      expect(yield* read).toEqual(['owner-row']);
      expect(resolved.count).toBe(2);
    }),
  ),
);

it.effect('reads arriving with one storefront search read while it is admitted wait for that admission', () =>
  Effect.scoped(
    Effect.gen(function* admitStorefrontSearchReadOnce() {
      const model = yield* makeModel({ role: sessionRole });
      const resolved = { count: 0 };
      const ran = { count: 0 };
      const opened = yield* Deferred.make<null>();
      const runtime = makeReadRuntime(
        { executor: model.executor },
        openModuleEntrypointGateway,
        {
          resolve: () =>
            Deferred.await(opened).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  resolved.count += 1;
                  return sessionScope;
                }),
              ),
            ),
        },
        allowAllContextAccess,
        {
          accessDecision: makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } }).bound,
          ownerAuthorizationOverlay: { authorize: () => Effect.succeed('allowed') },
          ownerRegistration: readOwner,
        },
      );
      const read = runtime.runRead({
        input: {},
        principal: storefrontSearchRead,
        registration: storefrontRead(ran),
        transport: { correlationId: sessionScope.correlationId },
      });
      const burst = yield* Effect.forkChild(
        Effect.all(
          Array.from({ length: 10 }, () => read),
          { concurrency: 10 },
        ),
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(opened, null);
      expect(yield* Fiber.join(burst)).toEqual(Array.from({ length: 10 }, () => ['owner-row']));
      // One admission for the whole burst: every read ran its module code on it.
      expect(resolved.count).toBe(1);
      expect(ran.count).toBe(10);
    }),
  ),
);

it.effect('a storefront search read admits no other read and no Action', () =>
  Effect.scoped(
    Effect.gen(function* refuseStorefrontSearchReadElsewhere() {
      const model = yield* makeModel({ role: sessionRole });
      const resolved = { count: 0 };
      const ran = { count: 0 };
      const exit = yield* Effect.exit(
        makeReadRuntime(
          { executor: model.executor },
          openModuleEntrypointGateway,
          countingResolver(resolved),
          allowAllContextAccess,
          { ownerRegistration: readOwner },
        ).runRead({
          input: {},
          principal: storefrontSearchRead,
          registration: runFormRead(ran),
          transport: { correlationId: sessionScope.correlationId },
        }),
      );
      expect(Exit.isFailure(exit) && exit.cause.pipe(Cause.squash, Schema.is(ReadPermissionDenied))).toBe(true);
      expect([resolved.count, ran.count, model.statements]).toEqual([0, 0, []]);

      const action = yield* Effect.flip(validatePrincipal(storefrontSearchRead));
      expect(action.reason).toBe('The trusted principal context is incomplete or invalid');
    }),
  ),
);
