import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import type { AccessDecisionLogEntry } from '../../src/access/enforcement/decision-log.ts';
import { makeDrizzleAccessDecisionLog } from '../../src/access/enforcement/decision-log.ts';
import { makeDrizzleAccessPrincipalKinds } from '../../src/access/enforcement/actor.ts';
import { capabilityPolicyOf } from '../../src/access/enforcement/capability.ts';
import type { AccessDecisionPorts, GateInput, ListGateInput } from '../../src/access/enforcement/contract.ts';
import type { ListManyInput } from '../../src/access/enforcement/list-many.ts';
import type { AccessDecision } from '../../src/access/decision/contract.ts';
import { decisionAuthorityOf } from '../../src/access/enforcement/intent-reader.ts';
import type { AccessIntentSource, AuthorityCell, AuthorityCellQuery } from '../../src/access/decision/authority.ts';
import { makeDrizzleLegalEntityCandidates } from '../../src/access/enforcement/legal-entities.ts';
import { makeAccessDecisionService } from '../../src/access/enforcement/service.ts';
import { makeJoinedTenantIntentLoader, makeTenantIntentLoader } from '../../src/access/intent/tenant-intent-loader.ts';
import { makeDrizzleAccessWorkloadBindings } from '../../src/access/workloads/bindings.ts';
import { AccessScopeIdSchema, CapabilityKeySchema } from '../../src/access/ids.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { decodeAccessDeclarationOrThrow } from '../../src/authorization/access-declaration.ts';
import { bindAccessGate, joinAccessEnforcementPorts } from '../../src/operations/access-gate.ts';
import type { AccessEnforcementPorts, BoundAccessGate } from '../../src/operations/access-gate.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { bindShellSystemReadAccess } from '../../src/reads/runtime.ts';
import { makeTestDatabase } from '../support/database.ts';
import { at, cell, makeAuthority, makeCheck, person, principalHolder, tenant } from './access-decision-support.ts';

/**
 * O75: the canonical gate must join the owner Action's transaction instead of opening a second
 * connection. These proofs run the shipped adapters — the Drizzle actor, evidence, company and
 * workload readers, and the intent loader's own `joined` factory — so a regression in the transaction
 * routing is visible as a real nested transaction (a `BEGIN`/`SAVEPOINT`/`SET TRANSACTION`) rather
 * than as a source-text assertion. The defect this proves fixed opened
 * `set transaction isolation level repeatable read` inside the owner transaction, which PostgreSQL
 * refuses once a query has run.
 */

/** An intent that holds no cell for any query. */
const noCellsOf = (queries: readonly AuthorityCellQuery[]) =>
  Effect.succeed(queries.map((): readonly AuthorityCell[] => []));

const ACTION_OWNER = {
  access: 'write',
  authorization: { kind: 'protected' },
  moduleKey: 'finance',
  role: 'action',
} as const;

const CAPABILITY = 'finance.invoice.void';
const scope: OperationalScope = Object.freeze({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '00000000-0000-4000-8000-000000000005',
    authContextRef: 'better-auth-session:access-gate-transaction-binding',
    authMethod: 'session',
    principalId: person,
    tenantId: tenant,
  }),
  correlationId: 'access-gate-transaction-binding',
});
const now = at('2026-11-03T12:00:00Z');

const declaration = decodeAccessDeclarationOrThrow(
  {
    key: CAPABILITY,
    kind: 'action',
    modes: ['run', 'propose', 'approve'],
    placement: { group: 'finance', level: 'extended' },
    risk: 'sensitive',
    selectors: [],
  },
  ACTION_OWNER,
);

const gateInput: GateInput = {
  carrier: { accessDeclaration: declaration },
  legalEntityScope: 'forbidden',
  now,
  scope,
};

const decisionEntry: AccessDecisionLogEntry = {
  actor: { _tag: 'Principal', principalId: person },
  capability: capabilityPolicyOf(declaration),
  decidedAt: now,
  mode: 'run',
  outcome: 'DENIED',
  reasons: [{ code: 'deny.insufficient_grant' }],
  scope,
  scopeId: AccessScopeIdSchema.make('00000000-0000-4000-8000-000000000003'),
};

const SCOPE_INSTALL = 'current_user';

/** A scripted connection: the scope install verifies, every other statement answers no rows. */
const scripted =
  (statements: string[]) =>
  (statement: string): Effect.Effect<readonly object[]> => {
    statements.push(statement);
    return statement.includes(SCOPE_INSTALL)
      ? Effect.succeed([
          { legal_entity_id: scope.legalEntityId ?? '', role: 'ontos_runtime', tenant_id: scope.tenantId },
        ])
      : Effect.succeed([]);
  };

const opensOwnTransaction = (statement: string): boolean =>
  /(?:^|\s)(?:begin|savepoint|set transaction)(?:\s|$)/iu.test(statement);

it.effect('a bound decision reads the request authority until a transaction is named, then the joined one', () =>
  Effect.gen(function* explicitJoin() {
    const spec = { cells: [cell({ capability: CAPABILITY })] };
    const request = makeAuthority(spec);
    const joined = makeAuthority(spec);
    const check = makeCheck({ authority: spec });
    const decisionLog = { record: () => Effect.void, recordAll: () => Effect.void };
    const legalEntities = { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) };
    const principalKinds = { readKind: () => Effect.succeed(Option.some('human' as const)) };
    const intent: AccessIntentSource = {
      authorityFor: () => request.port,
      joined: () => ({ authorityFor: () => joined.port }),
    };
    const ports: AccessDecisionPorts = {
      authorityFor: intent.authorityFor,
      check: check.port,
      decisionLog,
      legalEntities,
      principalKinds,
    };
    const bound = bindAccessGate(makeAccessDecisionService(ports), {
      candidates: legalEntities,
      check: check.port,
      decisionLog,
      intent,
      principalKinds,
    });

    // Preflight: no transaction is named, so the request authority answers.
    expect((yield* bound.decide(gateInput)).outcome).toBe('ALLOWED');
    const requestReads = request.calls.readScope;
    const requestCellReads = request.calls.readCells;
    expect(requestReads).toBeGreaterThan(0);
    expect(requestCellReads).toBeGreaterThan(0);
    expect(joined.calls.readScope).toBe(0);

    // Owner phase: the named transaction rebinds the gate to the joined authority.
    const executor = yield* makeTestDatabase(scripted([]));
    const ownerDecision = yield* executor.transaction((transaction) => bound.decide(gateInput, transaction));
    expect(ownerDecision.outcome).toBe('ALLOWED');
    expect(joined.calls.readScope).toBeGreaterThan(0);
    expect(joined.calls.readCells).toBeGreaterThan(0);
    const joinedReads = joined.calls.readScope;
    const ownerBatch = yield* executor.transaction((transaction) =>
      bound.decideMany([gateInput, gateInput], transaction),
    );
    expect(ownerBatch.map(({ outcome }) => outcome)).toEqual(['ALLOWED', 'ALLOWED']);
    expect(joined.calls.readScope).toBeGreaterThan(joinedReads);
    expect(request.calls.readScope).toBe(requestReads);
    expect(request.calls.readCells).toBe(requestCellReads);
  }),
);

it.effect('a joined intent read opens no transaction of its own, while the request read does', () =>
  Effect.gen(function* joinedIntentReads() {
    const statements: string[] = [];
    const executor = yield* makeTestDatabase(scripted(statements));
    const query = { holders: [principalHolder()], tenantId: tenant };

    const requestBefore = statements.length;
    yield* decisionAuthorityOf(makeTenantIntentLoader({ executor }), scope).readScope(query);
    const requestReads = statements.slice(requestBefore);
    expect(
      requestReads.some((statement) => statement.includes('set transaction isolation level repeatable read')),
    ).toBe(true);

    const ownerReads = yield* executor.transaction((transaction) =>
      Effect.gen(function* readInsideOwner() {
        const before = statements.length;
        yield* decisionAuthorityOf(makeJoinedTenantIntentLoader(transaction), scope).readScope(query);
        return statements.slice(before);
      }),
    );
    // The joined read runs on the caller's snapshot: it neither opens a transaction nor claims an
    // isolation level, which is exactly the statement PostgreSQL refused after the owner fence query.
    expect(ownerReads.some((statement) => statement.includes('set transaction isolation level'))).toBe(false);
    expect(ownerReads.some(opensOwnTransaction)).toBe(false);
  }),
);

it.layer(NodeCrypto.layer)(
  'live actor, evidence, company and workload adapters join the caller transaction',
  (suite) => {
    suite.effect('routes every adapter through the named transaction and opens none', () =>
      Effect.gen(function* joinedAdapters() {
        const crypto = yield* SecureRandom.SecureRandom;
        const statements: string[] = [];
        const executor = yield* makeTestDatabase(scripted(statements));
        const principalKinds = makeDrizzleAccessPrincipalKinds({ executor });
        const decisionLog = makeDrizzleAccessDecisionLog({ executor }, crypto);
        const candidates = makeDrizzleLegalEntityCandidates({ executor });
        const workloadBindings = makeDrizzleAccessWorkloadBindings({ executor });
        const ports: AccessEnforcementPorts = {
          candidates,
          check: { checkBulk: () => Effect.succeed([]) },
          decisionLog,
          intent: {
            authorityFor: () => ({
              readCells: () => Effect.succeed([]),
              readCellsMany: noCellsOf,
              readConfigureBases: () => Effect.succeed([]),
              readConnection: () => Effect.succeed(Option.none()),
              readScope: () => Effect.succeed(Option.none()),
              readTeamIds: () => Effect.succeed([]),
            }),
          },
          principalKinds,
          workloadBindings,
        };

        const joinedReads = yield* executor.transaction((transaction) =>
          Effect.gen(function* readInsideOwner() {
            const joined = joinAccessEnforcementPorts(ports, transaction);
            const before = statements.length;
            yield* joined.principalKinds.readKind({ principalId: person, scope, tenantId: tenant });
            yield* joined.decisionLog.record(decisionEntry);
            yield* joined.candidates.listCandidateIds(scope);
            const joinedWorkloads = joined.workloadBindings;
            expect(joinedWorkloads).toBeDefined();
            if (joinedWorkloads !== undefined) {
              yield* joinedWorkloads.readActiveWorkloadKeys({ principalId: person, scope, tenantId: tenant });
            }
            return statements.slice(before);
          }),
        );

        expect(joinedReads.some((statement) => statement.includes('principals'))).toBe(true);
        expect(joinedReads.some((statement) => statement.includes('access_decision_logs'))).toBe(true);
        expect(joinedReads.some((statement) => statement.includes('legal_entities'))).toBe(true);
        expect(joinedReads.some((statement) => statement.includes('access_workload_bindings'))).toBe(true);
        expect(joinedReads.some(opensOwnTransaction)).toBe(false);

        // Negative control: the same actor adapter with no transaction named opens one of its own.
        const before = statements.length;
        yield* principalKinds.readKind({ principalId: person, scope, tenantId: tenant });
        expect(statements.slice(before).some(opensOwnTransaction)).toBe(true);
      }),
    );
  },
);

/** The opener's trusted instant, and an application clock two seconds ahead of it. */
const trustedAt = DateTime.makeUnsafe('2026-11-03T12:00:00.000Z');
const trustedMillis = DateTime.toEpochMillis(trustedAt);
const applicationClockAhead = trustedMillis + 2000;

const DENIED_DECISION: AccessDecision = {
  evidence: [],
  outcome: 'DENIED',
  reasons: [{ code: 'deny.insufficient_grant' }],
  selectors: [],
};

/** A gate recording every question, its joined transaction and its trusted instant. */
const recordingGate = () => {
  const asked: { readonly instant: DateTime.Utc | undefined; readonly now: Date; readonly scope: OperationalScope }[] =
    [];
  const record = (
    question: { readonly now: Date; readonly scope: OperationalScope },
    instant: DateTime.Utc | undefined,
  ) => {
    asked.push({ instant, now: question.now, scope: question.scope });
  };
  const gate: BoundAccessGate = {
    decide: (question: GateInput, _transaction, instant) =>
      Effect.sync(() => {
        record(question, instant);
        return DENIED_DECISION;
      }),
    decideMany: (questions: readonly GateInput[], _transaction, instant) =>
      Effect.sync(() =>
        questions.map((question) => {
          record(question, instant);
          return DENIED_DECISION;
        }),
      ),
    list: (question: ListGateInput, _transaction, instant) =>
      Effect.sync(() => {
        record(question, instant);
        return { decision: DENIED_DECISION };
      }),
    listMany: (questions: readonly ListManyInput[], _transaction, instant) =>
      Effect.sync(() =>
        questions.map((question) => {
          record(question, instant);
          return { decision: DENIED_DECISION, predicate: Option.none(), unsupportedDimensions: [] };
        }),
      ),
    selectableLegalEntities: () => Effect.succeed([]),
  };
  return { asked, gate };
};

it.effect('a Shell system read gate stamps every question with the opener instant and trusted scope', () =>
  Effect.gen(function* shellGateTrustedInstant() {
    yield* TestClock.setTime(applicationClockAhead);
    const executor = yield* makeTestDatabase(scripted([]));
    const { asked, gate } = recordingGate();
    const forgedScope: OperationalScope = {
      ...scope,
      correlationId: 'forged',
      tenantId: '00000000-0000-4000-8000-0000000000ff',
    };
    const applicationNow = DateTime.toDateUtc(DateTime.makeUnsafe(applicationClockAhead));
    const listQuestion: ListGateInput = {
      carrier: gateInput.carrier,
      legalEntityScope: 'forbidden',
      now: applicationNow,
      scope: forgedScope,
    };
    yield* executor.transaction((transaction) =>
      Effect.gen(function* askEveryMethod() {
        const access = bindShellSystemReadAccess(gate, transaction, scope, trustedAt);
        expect(access).toBeDefined();
        if (access === undefined) {
          return;
        }
        // A caller that mutates the instant it was handed cannot move the next answer's.
        const handed = access.now;
        handed.setTime(0);
        expect(access.now.getTime()).toBe(trustedMillis);
        yield* access.decide({ ...gateInput, now: applicationNow, scope: forgedScope });
        yield* access.decideMany([
          { ...gateInput, now: applicationNow, scope: forgedScope },
          { ...gateInput, now: handed, scope: forgedScope },
        ]);
        yield* access.list(listQuestion);
        yield* access.listMany([
          { ...listQuestion, projectedDimensions: [] },
          { ...listQuestion, projectedDimensions: [] },
        ]);
      }),
    );
    expect(asked).toHaveLength(6);
    expect(asked.map(({ now: questionNow }) => questionNow.getTime())).toEqual(asked.map(() => trustedMillis));
    expect(asked.every((question) => question.scope === scope)).toBe(true);
    expect(asked.map(({ instant }) => (instant === undefined ? Number.NaN : DateTime.toEpochMillis(instant)))).toEqual(
      asked.map(() => trustedMillis),
    );
    // Every question got its own Date: mutating one never reaches another.
    expect(new Set(asked.map(({ now: questionNow }) => questionNow)).size).toBe(asked.length);
    const [first] = asked;
    first?.now.setTime(0);
    expect(asked[1]?.now.getTime()).toBe(trustedMillis);
  }),
);

const decodeBoundInstant = Schema.decodeUnknownOption(Schema.DateTimeUtcFromString);

/** Every timestamp a statement bound (a driver `Date` or its ISO text), as epoch milliseconds. */
const boundInstants = (params: readonly (readonly unknown[])[]) =>
  params.flat().flatMap((value) =>
    Predicate.isDate(value)
      ? [value.getTime()]
      : Option.match(decodeBoundInstant(value), {
          onNone: () => [],
          onSome: (instant) => [DateTime.toEpochMillis(instant)],
        }),
  );

it.effect(
  'a joined intent reader evaluates every deadline at the trusted instant, whatever the application clock',
  () =>
    Effect.gen(function* joinedReaderTrustedInstant() {
      const params: (readonly unknown[])[] = [];
      const executor = yield* makeTestDatabase((statement, values) => {
        params.push(values);
        return scripted([])(statement);
      });
      const query = {
        capabilityKey: CapabilityKeySchema.make(CAPABILITY),
        holder: principalHolder(),
        mode: 'run' as const,
        scopeId: AccessScopeIdSchema.make('00000000-0000-4000-8000-000000000003'),
        tenantId: tenant,
      };
      yield* TestClock.setTime(trustedMillis - 1000);
      yield* executor.transaction((transaction) =>
        Effect.gen(function* twoUnitsStraddlingAnExpiry() {
          const reader = makeTenantIntentLoader({ executor }).joined?.(transaction, trustedAt);
          expect(reader).toBeDefined();
          if (reader === undefined) {
            return;
          }
          // The first unit is evaluated before an assignment's expiry on the application clock, the second
          // after it: both are asked at the one trusted instant.
          yield* reader.loadAuthorityCells(scope, query);
          yield* TestClock.setTime(applicationClockAhead);
          yield* reader.loadAuthorityCells(scope, query);
          yield* reader.loadScope(scope, { holders: [principalHolder()], tenantId: tenant });
        }),
      );
      const instants = boundInstants(params);
      expect(instants.length).toBeGreaterThanOrEqual(2);
      expect(new Set(instants)).toEqual(new Set([trustedMillis]));

      // Negative control: a joined reader without a trusted instant reads the application clock.
      params.length = 0;
      yield* executor.transaction((transaction) =>
        Effect.gen(function* untrustedReader() {
          const reader = makeTenantIntentLoader({ executor }).joined?.(transaction);
          if (reader !== undefined) {
            yield* reader.loadAuthorityCells(scope, query);
          }
        }),
      );
      expect(new Set(boundInstants(params))).toEqual(new Set([applicationClockAhead]));
    }),
);
