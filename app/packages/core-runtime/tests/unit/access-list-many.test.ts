import { Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '../../src/auth/system-principal-context-provenance.ts';
import type { VerifiedGatewayActor } from '../../src/auth/system-principal-context-provenance.ts';
import {
  AccessActorSchema,
  decodeAccessActor,
  decodeAccessDeclarationOrThrow,
  WorkloadKeySchema,
} from '../../src/authorization/access-declaration.ts';
import type { AccessActorInput, AccessDeclaration } from '../../src/authorization/access-declaration.ts';
import type { AccessDecision } from '../../src/access/decision/contract.ts';
import type { ListAccessResolution } from '../../src/access/decision/engine.ts';
import { accessDecisionUnavailable } from '../../src/access/decision/errors.ts';
import { evaluateListAccessPredicate } from '../../src/access/decision/list-access.ts';
import type { ListRowProjection } from '../../src/access/decision/list-access.ts';
import type { AccessPrincipalKinds, AccessPrincipalKind } from '../../src/access/enforcement/actor.ts';
import type { GateCarrier, ListGateInput } from '../../src/access/enforcement/contract.ts';
import type { AccessDecisionLogEntry } from '../../src/access/enforcement/decision-log.ts';
import {
  LIST_ACCESS_DIMENSIONS,
  listAccessDimensionsOf,
  unitListAccessOf,
} from '../../src/access/enforcement/list-many.ts';
import type { ListAccessDimension, ListManyInput, UnitListAccess } from '../../src/access/enforcement/list-many.ts';
import { makeAccessDecisionService } from '../../src/access/enforcement/service.ts';
import { LegalEntityIdSchema } from '../../src/access/ids.ts';
import type { LegalEntityId } from '../../src/access/ids.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { CORE_SEARCH_STAFF_VISIBILITY_DIMENSIONS } from '../../src/search/foundation/contracts.ts';
import { organizationGovernanceReadPrincipal } from '../support/organization-governance-read-principal.ts';
import {
  amount,
  at,
  cell,
  holderId,
  makeAuthority,
  makeCheck,
  person,
  principalHolder,
  record,
  row,
  team,
  tenant,
} from './access-decision-support.ts';
import type { AuthoritySpec, CheckSpec } from './access-decision-support.ts';

const now = at('2026-11-03T12:00:00Z');
const teamOne = team(1);
const companyId = LegalEntityIdSchema.make('00000000-0000-4000-8000-000000000031');
const governanceId = LegalEntityIdSchema.make('00000000-0000-4000-8000-000000000072');

const READ_OWNER = {
  access: 'read',
  authorization: { kind: 'protected' },
  moduleKey: 'finance',
  role: 'api',
} as const;

const readDeclaration = (key: string): AccessDeclaration =>
  decodeAccessDeclarationOrThrow(
    {
      key,
      kind: 'read',
      modes: ['run'],
      placement: { group: 'finance', level: 'basic' },
      risk: 'sensitive',
      selectors: ['all', 'assigned', 'entrusted', 'team'],
    },
    READ_OWNER,
  );

const INVOICES = 'finance.invoice.read';
const ORDERS = 'finance.order.read';
const PROJECTS = 'finance.project.read';
const CONTRACTS = 'finance.contract.read';
const NOTES = 'finance.note.read';
const RECEIPTS = 'finance.receipt.read';
const ALLOWED = 'ALLOWED';
const DENIED = 'DENIED';
const UNAVAILABLE = 'UNAVAILABLE';
const ORDER_CALLER = 'commerce-order';
const ACTOR_IDENTITY = 'allow.actor_identity';

const invoicesCell = cell({ capability: INVOICES, selector: { _tag: 'all' } });
const ordersCell = cell({ capability: ORDERS, selector: { _tag: 'assigned' } });
const projectsCell = cell({ capability: PROJECTS, selector: { _tag: 'team' } });
/** Explicit record keys: the one cell of this unit asks the engine more items than its neighbours do. */
const receiptsCell = cell({
  capability: RECEIPTS,
  selector: { _tag: 'targets', recordKeys: [record(1), record(2), record(3)] },
});

const teamMembers = new Map([[holderId(principalHolder()), [teamOne]]]);

/** One cell per unit, each reaching its rows through a different dimension; notes have no cell at all. */
const authoritySpec: AuthoritySpec = {
  cells: [
    invoicesCell,
    ordersCell,
    projectsCell,
    cell({
      amountCeiling: { currency: 'CZK', limitMinor: 50_000 },
      capability: CONTRACTS,
      selector: { _tag: 'entrusted' },
    }),
    receiptsCell,
  ],
  teamMembers,
};

const scopeOf = (legalEntityId?: LegalEntityId): OperationalScope => {
  const trusted = Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '00000000-0000-4000-8000-000000000070',
    authContextRef: 'session-list-many',
    authMethod: 'session',
    principalId: person,
    tenantId: tenant,
  });
  return legalEntityId === undefined
    ? { ...trusted, correlationId: 'access-list-many' }
    : { ...trusted, correlationId: 'access-list-many', legalEntityId };
};

const kindSource = (kind: Option.Option<AccessPrincipalKind>): AccessPrincipalKinds => ({
  readKind: () => Effect.succeed(kind),
});

interface HarnessOptions {
  readonly authority?: AuthoritySpec;
  readonly check?: Omit<CheckSpec, 'authority'>;
  readonly kinds?: AccessPrincipalKinds;
  readonly logFails?: boolean;
}

const harness = (options: HarnessOptions = {}) => {
  const spec = options.authority ?? authoritySpec;
  const authority = makeAuthority(spec);
  const check = makeCheck({ ...options.check, authority: spec });
  const entries: AccessDecisionLogEntry[] = [];
  /** Evidence writes: one per `record`, one per `recordAll` however many rows it carries. */
  const writes = { record: 0, recordAll: 0 };
  const gate = makeAccessDecisionService({
    authorityFor: () => authority.port,
    check: check.port,
    decisionLog: {
      record: (entry) => {
        writes.record += 1;
        if (options.logFails === true) {
          return Effect.fail(accessDecisionUnavailable('the evidence store is unavailable'));
        }
        entries.push(entry);
        return Effect.void;
      },
      recordAll: (batch) => {
        writes.recordAll += 1;
        if (options.logFails === true) {
          return Effect.fail(accessDecisionUnavailable('the evidence store is unavailable'));
        }
        entries.push(...batch);
        return Effect.void;
      },
    },
    legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [companyId] }) },
    principalKinds: options.kinds ?? kindSource(Option.some('human')),
  });
  return { authority, check, entries, gate, writes };
};

type Gate = ReturnType<typeof harness>['gate'];

const unitOf = (
  carrier: ListGateInput['carrier'],
  projectedDimensions: readonly ListAccessDimension[],
  overrides: Partial<ListGateInput> = {},
): ListManyInput => ({
  carrier,
  legalEntityScope: 'forbidden',
  now,
  projectedDimensions,
  scope: scopeOf(),
  ...overrides,
});

const declared = (key: string): ListGateInput['carrier'] => ({ accessDeclaration: readDeclaration(key) });

/** Every outcome the gate can give a list unit, each unit projecting the dimensions its owner fills. */
const units: readonly ListManyInput[] = [
  unitOf(declared(INVOICES), []),
  unitOf(declared(ORDERS), ['assigned', 'record-key']),
  // Team-scoped authority over a unit whose entries carry no team column: unsupported, never widened.
  unitOf(declared(PROJECTS), ['assigned']),
  // The entrustee is projected, the governed amount is not: the ceiling cannot be evaluated.
  unitOf(declared(CONTRACTS), ['entrusted']),
  unitOf(declared(NOTES), ['assigned', 'entrusted', 'record-key', 'team', 'amount']),
  // A human on a workload-only carrier is refused by the seam before the engine.
  unitOf({ accessWorkload: { reason: 'machine export', workloads: [WorkloadKeySchema.make('finance.exporter')] } }, []),
  // A company-scoped unit asked without a selected company is refused, not listed.
  unitOf(declared(ORDERS), ['assigned'], { legalEntityScope: 'required' }),
  // The same unit inside the selected company lists like any other.
  unitOf(declared(ORDERS), ['assigned'], { legalEntityScope: 'required', scope: scopeOf(companyId) }),
];

/** How a unit may be listed: through its row predicate, not at all, or not from its projection. */
const listingKindsOf = (answers: readonly UnitListAccess[]) =>
  answers.map(({ predicate, unsupportedDimensions }) => {
    if (Option.isSome(predicate)) {
      return 'rows';
    }
    return unsupportedDimensions.length === 0 ? 'none' : 'unsupported';
  });

/** Whether a unit's answer lets the caller see one projected row; a withheld predicate sees nothing. */
const admits = (answer: UnitListAccess | undefined, listRow: ListRowProjection): boolean =>
  answer !== undefined &&
  Option.match(answer.predicate, {
    onNone: () => false,
    onSome: (predicate) => evaluateListAccessPredicate(predicate, listRow),
  });

const dimensionsOf = (answer: UnitListAccess | undefined) =>
  (answer?.predicate ?? Option.none()).pipe(Option.map(listAccessDimensionsOf));

const listOneByOne = (gate: Gate, asked: readonly ListManyInput[] = units) =>
  Effect.forEach(asked, (unit) => gate.list(unit), { concurrency: 1 });

const expectSameDecisions = (
  answers: readonly UnitListAccess[],
  listings: readonly ListAccessResolution[],
  asked: readonly ListManyInput[] = units,
) => {
  expect(answers.map(({ decision }) => decision)).toEqual(listings.map(({ decision }) => decision));
  expect(answers).toEqual(
    listings.map((listing, index) => unitListAccessOf(listing, asked[index]?.projectedDimensions ?? [])),
  );
};

/** `listMany` over a fresh harness, beside `list` asked one unit at a time over another one of the same spec. */
const listManyBesideList = (asked: readonly ListManyInput[], options: HarnessOptions = {}) =>
  Effect.gen(function* listManyBesideListProgram() {
    const single = harness(options);
    const listings = yield* listOneByOne(single.gate, asked);
    const batched = harness(options);
    const answers = yield* batched.gate.listMany(asked);
    expectSameDecisions(answers, listings, asked);
    return { answers, batched, listings, single };
  });

const codesOf = (decision: AccessDecision | undefined) => (decision?.reasons ?? []).map(({ code }) => code);

const evidenceOf = (entries: readonly AccessDecisionLogEntry[]) =>
  entries.map(({ capability, delegation, outcome }) => [capability.capabilityKey, outcome, delegation]);

it.effect('answers every unit exactly as list answers it alone, over one engine snapshot', () =>
  Effect.gen(function* listManyEqualsList() {
    const { answers, batched, single } = yield* listManyBesideList(units);
    expect(answers.map(({ decision }) => decision.outcome)).toEqual([
      ALLOWED,
      ALLOWED,
      ALLOWED,
      ALLOWED,
      DENIED,
      DENIED,
      DENIED,
      ALLOWED,
    ]);
    // One engine call for the whole request, where list asked once per unit that reached the engine.
    expect(batched.check.calls.checkBulk).toBe(1);
    expect(single.check.calls.checkBulk).toBeGreaterThan(1);
    expect(batched.check.calls.items).toBe(single.check.calls.items);
    // The same evidence rows, in the same order, as the per-unit decisions leave behind.
    expect(batched.entries.map(({ capability, outcome }) => [capability.capabilityKey, outcome])).toEqual(
      single.entries.map(({ capability, outcome }) => [capability.capabilityKey, outcome]),
    );
  }),
);

/**
 * `count` units of ONE request scope, as Search admission asks them: one scope object for every unit, cycling
 * through allowed, team-scoped, amount-capped, explicit-record and cell-less authority.
 */
const searchUnits = (count: number): readonly ListManyInput[] => {
  const scope = scopeOf();
  const keys = [INVOICES, ORDERS, PROJECTS, CONTRACTS, RECEIPTS, NOTES];
  return Array.from({ length: count }, (_, index) =>
    unitOf(declared(keys[index % keys.length] ?? NOTES), ['assigned', 'record-key'], { scope }),
  );
};

/** Every intent read, engine call and evidence write one `listMany` (or `list` per unit) made. */
const costOf = (asked: ReturnType<typeof harness>) => ({
  checkBulk: asked.check.calls.checkBulk,
  readCells: asked.authority.calls.readCells,
  readCellsMany: asked.authority.calls.readCellsMany,
  readConnection: asked.authority.calls.readConnection,
  readScope: asked.authority.calls.readScope,
  readTeamIds: asked.authority.calls.readTeamIds,
  record: asked.writes.record,
  recordAll: asked.writes.recordAll,
});

it.effect('reads intent once and writes evidence once for one request scope, however many units it asks', () =>
  Effect.gen(function* listManyCostIsConstant() {
    const few = yield* listManyBesideList(searchUnits(6));
    const many = yield* listManyBesideList(searchUnits(60));
    // Two scope reads (the seam's company context and the engine's one actor), one cell read, one team read, one
    // engine call and one evidence write for the whole request, whether it asks 6 units or 60.
    const batched = { checkBulk: 1, readCells: 0, readCellsMany: 1, readConnection: 0, readScope: 2, readTeamIds: 1 };
    expect(costOf(few.batched)).toEqual({ ...batched, record: 0, recordAll: 1 });
    expect(costOf(many.batched)).toEqual(costOf(few.batched));
    // The per-unit path pays every read and every write once per unit.
    expect(costOf(many.single)).toEqual({
      checkBulk: 50,
      readCells: 60,
      readCellsMany: 0,
      readConnection: 0,
      readScope: 120,
      readTeamIds: 10,
      record: 60,
      recordAll: 0,
    });
    // The same rows, field for field and in the same order, as the per-unit decisions leave behind.
    expect(many.batched.entries).toEqual(many.single.entries);
    expect(many.batched.entries).toHaveLength(60);
  }),
);

it.effect('writes the same evidence rows as list, field for field, for every outcome', () =>
  Effect.gen(function* listManyEvidenceEqualsList() {
    const { batched, single } = yield* listManyBesideList(units);
    expect(batched.entries).toEqual(single.entries);
    expect(batched.writes.record).toBe(0);
  }),
);

it.effect('reports a dimension the unit does not project as unsupported and never widens it', () =>
  Effect.gen(function* reportsUnsupportedDimensions() {
    const answers = yield* harness().gate.listMany(units);
    expect(listingKindsOf(answers)).toEqual([
      'rows',
      'rows',
      'unsupported',
      'unsupported',
      'none',
      'none',
      'none',
      'rows',
    ]);
    const [, orders, projects, contracts] = answers;
    expect(projects?.unsupportedDimensions).toEqual(['team']);
    expect(contracts?.unsupportedDimensions).toEqual(['amount']);
    // Withheld, not widened: a row the actor's team does reach is still not listed through this unit.
    expect(admits(projects, row({ recordKey: 'p', teamIds: [teamOne] }))).toBe(false);
    // The predicate of a supported unit is the owner filter itself: it keeps the actor's rows only.
    expect(dimensionsOf(orders)).toEqual(Option.some(['assigned']));
    expect(orders?.unsupportedDimensions).toEqual([]);
    expect(admits(orders, row({ assigned: principalHolder(), recordKey: 'mine' }))).toBe(true);
    expect(admits(orders, row({ recordKey: 'unassigned' }))).toBe(false);
  }),
);

it.effect('projecting the missing dimension turns the same authority into a row predicate', () =>
  Effect.gen(function* projectedDimensionsAdmitPredicate() {
    const answers = yield* harness().gate.listMany([
      unitOf(declared(PROJECTS), ['team']),
      unitOf(declared(CONTRACTS), ['amount', 'entrusted']),
    ]);
    expect(listingKindsOf(answers)).toEqual(['rows', 'rows']);
    const [projects, contracts] = answers;
    expect(admits(projects, row({ recordKey: 'p', teamIds: [teamOne] }))).toBe(true);
    expect(admits(projects, row({ recordKey: 'q', teamIds: [team(2)] }))).toBe(false);
    const entrusted = { entrusted: principalHolder(), recordKey: 'c' };
    expect(admits(contracts, row({ ...entrusted, amount: amount(40_000) }))).toBe(true);
    expect(admits(contracts, row({ ...entrusted, amount: amount(60_000) }))).toBe(false);
  }),
);

it('evaluates exactly the staff visibility dimensions of Core Search, the company dimensions aside', () => {
  // `legal-entity` and `unrecorded-legal-entity` are decided by the company context, never by a row column.
  const companyDimensions: ReadonlySet<string> = new Set(['legal-entity', 'unrecorded-legal-entity']);
  expect(LIST_ACCESS_DIMENSIONS).toEqual(
    CORE_SEARCH_STAFF_VISIBILITY_DIMENSIONS.filter((dimension) => !companyDimensions.has(dimension)),
  );
});

it.effect('lists an explicit record key grant through the record-key dimension, and only when projected', () =>
  Effect.gen(function* recordKeyDimension() {
    const [projected, unprojected] = yield* harness().gate.listMany([
      unitOf(declared(RECEIPTS), ['record-key']),
      unitOf(declared(RECEIPTS), []),
    ]);
    expect(projected?.decision.outcome).toBe(ALLOWED);
    expect(dimensionsOf(projected)).toEqual(Option.some(['record-key']));
    expect(admits(projected, row({ recordKey: record(1) }))).toBe(true);
    expect(admits(projected, row({ recordKey: record(4) }))).toBe(false);
    expect(Option.isNone(unprojected?.predicate ?? Option.none())).toBe(true);
    expect(unprojected?.unsupportedDimensions).toEqual(['record-key']);
  }),
);

it('lists nothing for a decision that only admits an approval', () => {
  const pending: AccessDecision = {
    evidence: [],
    outcome: 'NEEDS_APPROVAL',
    reasons: [{ code: 'approval.required' }],
    selectors: [],
  };
  const answer = unitListAccessOf({ decision: pending, predicate: { groups: [] } }, LIST_ACCESS_DIMENSIONS);
  expect(Option.isNone(answer.predicate)).toBe(true);
  expect(answer.unsupportedDimensions).toEqual([]);
});

it('keeps the whole-scope predicate of a bound workload admission', () => {
  const workload: AccessDecision = {
    evidence: [],
    outcome: ALLOWED,
    reasons: [{ code: 'allow.workload' }],
    selectors: [],
  };
  const answer = unitListAccessOf({ decision: workload, predicate: { groups: [] } }, []);
  expect(answer.predicate).toEqual(Option.some({ groups: [] }));
  expect(answer.unsupportedDimensions).toEqual([]);
});

it.effect('asks the engine nothing when no unit holds a grant cell, and denies each unit as list does', () =>
  Effect.gen(function* noQuestionNoCall() {
    const asked = [unitOf(declared(NOTES), ['assigned']), unitOf(declared(INVOICES), [])];
    const { answers, batched } = yield* listManyBesideList(asked, { authority: { cells: [], teamMembers } });
    expect(answers.map(({ decision }) => [decision.outcome, codesOf(decision)])).toEqual([
      [DENIED, ['deny.insufficient_grant']],
      [DENIED, ['deny.insufficient_grant']],
    ]);
    expect(batched.check.calls.checkBulk).toBe(0);
  }),
);

/** Three units asking different item counts, so every unit's slice of the shared answer is observable. */
const slicedUnits: readonly ListManyInput[] = [
  unitOf(declared(RECEIPTS), ['record-key']),
  unitOf(declared(ORDERS), ['assigned']),
  unitOf(declared(PROJECTS), ['team']),
];

const expectNeighboursListed = (answers: readonly UnitListAccess[]) => {
  const [receipts, , projects] = answers;
  expect(dimensionsOf(receipts)).toEqual(Option.some(['record-key']));
  expect(admits(receipts, row({ recordKey: record(2) }))).toBe(true);
  expect(admits(receipts, row({ recordKey: record(9) }))).toBe(false);
  expect(dimensionsOf(projects)).toEqual(Option.some(['team']));
  expect(admits(projects, row({ recordKey: 'p', teamIds: [teamOne] }))).toBe(true);
  expect(admits(projects, row({ recordKey: 'q', teamIds: [team(2)] }))).toBe(false);
};

it.effect('gives each unit its own engine answers back from the shared snapshot', () =>
  Effect.gen(function* ownAnswers() {
    const revoked = yield* listManyBesideList(slicedUnits, {
      check: { liveGrants: [receiptsCell.grantIncarnationId, projectsCell.grantIncarnationId] },
    });
    expect(revoked.answers.map(({ decision }) => decision.outcome)).toEqual([ALLOWED, DENIED, ALLOWED]);
    expect(Option.isNone(revoked.answers[1]?.predicate ?? Option.none())).toBe(true);
    expectNeighboursListed(revoked.answers);
    expect(revoked.batched.check.calls.checkBulk).toBe(1);

    const indeterminate = yield* listManyBesideList(slicedUnits, {
      check: { indeterminateGrants: [ordersCell.grantIncarnationId] },
    });
    expect(
      indeterminate.answers.map(({ decision }) => codesOf(decision).includes('deny.caveat_indeterminate')),
    ).toEqual([false, true, false]);
    expect(indeterminate.answers.map(({ decision }) => decision.outcome)).toEqual([ALLOWED, DENIED, ALLOWED]);
    expectNeighboursListed(indeterminate.answers);
    expect(indeterminate.batched.check.calls.checkBulk).toBe(1);
  }),
);

it.effect('answers every asking unit UNAVAILABLE from a short or failed shared engine answer', () =>
  Effect.gen(function* unavailableSnapshot() {
    for (const check of [{ missingResults: 1 }, { engineError: true }]) {
      const { answers, batched } = yield* listManyBesideList(slicedUnits, { check });
      expect(answers.map(({ decision }) => decision.outcome)).toEqual([UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]);
      expect(listingKindsOf(answers)).toEqual(['none', 'none', 'none']);
      expect(batched.check.calls.checkBulk).toBe(1);
    }
  }),
);

it.effect('an unavailable engine lists no unit, exactly as list fails each one', () =>
  Effect.gen(function* unavailableEngine() {
    const { answers } = yield* listManyBesideList(units, { check: { failure: true } });
    expect(listingKindsOf(answers).every((kind) => kind === 'none')).toBe(true);
    expect(answers.filter(({ decision }) => decision.outcome === UNAVAILABLE).length).toBe(5);
  }),
);

it.effect('answers an empty request without asking the engine', () =>
  Effect.gen(function* emptyRequest() {
    const { check, gate } = harness();
    expect(yield* gate.listMany([])).toEqual([]);
    expect(check.calls.checkBulk).toBe(0);
  }),
);

const CALLER_PRINCIPAL = '00000000-0000-4000-8000-000000000090';
const OTHER_CALLER_PRINCIPAL = '00000000-0000-4000-8000-000000000091';

/** The verified calling module of a delegated call, as the Shell signs it (D4). */
const callerOf = (appId: string, principalId: string = CALLER_PRINCIPAL): VerifiedGatewayActor => ({
  appId,
  buildMarker: 'commerce-order-build',
  principalId,
});

/** The subject's own scope with the calling module sealed beside it, as in access-actor-gate.test.ts. */
const delegatedScopeOf = (actor: VerifiedGatewayActor): OperationalScope => {
  const context = Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '00000000-0000-4000-8000-000000000070',
    authContextRef: 'gateway-delegated-session',
    authMethod: 'session',
    principalId: person,
    tenantId: tenant,
  });
  const trusted = trustVerifiedGatewayPrincipalContext(context, 'c'.repeat(64), undefined, actor);
  return preserveSystemPrincipalContextTrust(trusted, Object.freeze({ ...trusted, correlationId: 'access-list-many' }));
};

const actorDeclaration = (overrides: Partial<AccessActorInput> = {}) =>
  Result.getOrThrow(
    decodeAccessActor(
      {
        callers: [ORDER_CALLER],
        reason: 'The order consumer lists for the buyer',
        subject: 'identity',
        ...overrides,
      },
      READ_OWNER,
    ),
  );

const identityCarrier: GateCarrier = { accessActor: actorDeclaration() };
const rightsCarrier: GateCarrier = {
  accessActor: actorDeclaration({ subject: 'rights' }),
  accessDeclaration: readDeclaration(ORDERS),
};

it.effect('withholds an identity admission as subject-filtered, with the same decision and row as list', () =>
  Effect.gen(function* identityAdmission() {
    const asked = [unitOf(identityCarrier, ['assigned'], { scope: delegatedScopeOf(callerOf(ORDER_CALLER)) })];
    const { answers, batched, single } = yield* listManyBesideList(asked);
    const [answer] = answers;
    expect(answer?.decision.outcome).toBe(ALLOWED);
    expect(codesOf(answer?.decision)).toEqual([ACTOR_IDENTITY]);
    expect(Option.isNone(answer?.predicate ?? Option.some({ groups: [] }))).toBe(true);
    expect(answer?.unsupportedDimensions).toEqual(['subject']);
    expect(single.entries).toHaveLength(1);
    expect(evidenceOf(batched.entries)).toEqual(evidenceOf(single.entries));
    expect(batched.entries[0]?.delegation?.appId).toBe(ORDER_CALLER);
  }),
);

/** The service principal each delegated evidence row names, in order. */
const callersOf = (entries: readonly AccessDecisionLogEntry[]) =>
  entries.map(({ delegation }) => delegation?.principalId);

it.effect('records each delegated unit against the service principal that actually called', () =>
  Effect.gen(function* callerPrincipalPerUnit() {
    const asked = [CALLER_PRINCIPAL, OTHER_CALLER_PRINCIPAL].map((principalId) =>
      unitOf(identityCarrier, ['assigned'], { scope: delegatedScopeOf(callerOf(ORDER_CALLER, principalId)) }),
    );
    const { answers, batched, single } = yield* listManyBesideList(asked);
    expect(answers.map(({ unsupportedDimensions }) => unsupportedDimensions)).toEqual([['subject'], ['subject']]);
    expect(callersOf(single.entries)).toEqual([CALLER_PRINCIPAL, OTHER_CALLER_PRINCIPAL]);
    expect(callersOf(batched.entries)).toEqual(callersOf(single.entries));
  }),
);

it.effect('records delegated subject and missing-company refusals exactly as list does', () =>
  Effect.gen(function* batchSeamRefusals() {
    const scope = delegatedScopeOf(callerOf(ORDER_CALLER));
    const agent = yield* listManyBesideList(
      [unitOf({ ...identityCarrier, accessDeclaration: readDeclaration(ORDERS) }, ['assigned'], { scope })],
      { kinds: kindSource(Option.some('agent')) },
    );
    expect(codesOf(agent.answers[0]?.decision)).toEqual(['deny.actor_subject_invalid']);
    expect(agent.single.entries).toHaveLength(1);
    expect(evidenceOf(agent.batched.entries)).toEqual(evidenceOf(agent.single.entries));

    const companyless = yield* listManyBesideList([
      unitOf(identityCarrier, ['assigned'], { legalEntityScope: 'required', scope }),
    ]);
    expect(codesOf(companyless.answers[0]?.decision)).toEqual(['deny.scope_mismatch']);
    expect(companyless.single.entries).toHaveLength(1);
    expect(evidenceOf(companyless.batched.entries)).toEqual(evidenceOf(companyless.single.entries));
  }),
);

it.effect('answers UNAVAILABLE when a delegated missing-company refusal cannot be recorded', () =>
  Effect.gen(function* unrecordableBatchSeamRefusal() {
    const asked = unitOf(identityCarrier, ['assigned'], {
      legalEntityScope: 'required',
      scope: delegatedScopeOf(callerOf(ORDER_CALLER)),
    });
    const single = harness({ logFails: true });
    const listing = yield* single.gate.list(asked);
    expect([listing.decision.outcome, codesOf(listing.decision)]).toEqual([UNAVAILABLE, ['unavailable.evidence']]);
    expect(listing.predicate).toBeUndefined();

    const batched = harness({ logFails: true });
    const [answer] = yield* batched.gate.listMany([asked]);
    expect([answer?.decision.outcome, codesOf(answer?.decision)]).toEqual([UNAVAILABLE, ['unavailable.evidence']]);
    expect(Option.isNone(answer?.predicate ?? Option.some({ groups: [] }))).toBe(true);
    expect(answer?.unsupportedDimensions).toEqual([]);
    expect(batched.entries).toHaveLength(0);
  }),
);

/** An unbound caller refused by the carrier, and a rights decision on the subject's own grant. */
const evidencedDelegatedUnits: readonly ListManyInput[] = [
  unitOf(identityCarrier, ['assigned'], { scope: delegatedScopeOf(callerOf('party-registry')) }),
  unitOf(rightsCarrier, ['assigned'], { scope: delegatedScopeOf(callerOf(ORDER_CALLER)) }),
];

it.effect('evidences every other delegated answer exactly as list does', () =>
  Effect.gen(function* delegatedEvidence() {
    const { answers, batched, single } = yield* listManyBesideList(evidencedDelegatedUnits);
    expect(answers.map(({ decision }) => decision.outcome)).toEqual([DENIED, ALLOWED]);
    expect(codesOf(answers[0]?.decision)).toEqual(['deny.actor_unbound']);
    expect(single.entries).toHaveLength(2);
    expect(evidenceOf(batched.entries)).toEqual(evidenceOf(single.entries));
  }),
);

it.effect('answers a delegated unit whose evidence cannot be recorded UNAVAILABLE, as list does', () =>
  Effect.gen(function* unrecordableEvidence() {
    const { answers } = yield* listManyBesideList(evidencedDelegatedUnits, { logFails: true });
    expect(answers.map(({ decision }) => [decision.outcome, codesOf(decision)])).toEqual([
      [UNAVAILABLE, ['unavailable.evidence']],
      [UNAVAILABLE, ['unavailable.evidence']],
    ]);
    expect(listingKindsOf(answers)).toEqual(['none', 'none']);
  }),
);

/** A verified organization-governance read: a finite gateway scope answered by `list` itself. */
const governanceUnit = Effect.gen(function* governanceUnitProgram() {
  const nativeHuman = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    ...scopeOf(governanceId),
    authenticationNamespaceId: 'core-identity',
  });
  const admitted = organizationGovernanceReadPrincipal(nativeHuman, 'e'.repeat(64));
  const scope = preserveSystemPrincipalContextTrust(admitted, { ...admitted, correlationId: 'org-human-read' });
  const accessActor = yield* Schema.decodeUnknownEffect(AccessActorSchema)({
    callers: ['privacy'],
    reason: 'Exact governed Organization source facts',
    subject: 'identity',
  });
  const declaration = decodeAccessDeclarationOrThrow(
    {
      key: 'integration.symmy.symmy-source-organization-facts.read',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'symmy', level: 'extended' },
      risk: 'routine',
      selectors: [],
    },
    { access: 'read', authorization: { kind: 'protected' }, moduleKey: 'integration.symmy', role: 'api' },
  );
  const carrier: GateCarrier = {
    accessActor,
    accessDeclaration: declaration,
    entrypoint: { entrypointKey: 'integration.symmy.api.symmy-source-organization-facts' },
    schemaVersion: '1',
  };
  return { declaration, unit: unitOf(carrier, [], { legalEntityScope: 'required', scope }) };
});

it.effect('answers a finite governance unit by list itself, while the ordinary units share one snapshot', () =>
  Effect.gen(function* finiteGovernanceUnit() {
    const governance = yield* governanceUnit;
    const asked = [unitOf(declared(INVOICES), []), governance.unit, unitOf(declared(ORDERS), ['assigned'])];
    for (const granted of [false, true]) {
      const options: HarnessOptions = {
        authority: {
          cells: granted
            ? [invoicesCell, ordersCell, cell({ capability: governance.declaration.key })]
            : [invoicesCell, ordersCell],
          legalEntityScope: { _tag: 'LegalEntity', legalEntityId: governanceId, tenantId: tenant },
          teamMembers,
        },
      };
      const { answers, batched } = yield* listManyBesideList(asked, options);
      expect(answers.map(({ decision }) => decision.outcome)).toEqual([ALLOWED, granted ? ALLOWED : DENIED, ALLOWED]);
      const alone = harness(options);
      yield* alone.gate.list(governance.unit);
      expect(batched.check.calls.checkBulk).toBe(1 + alone.check.calls.checkBulk);
    }
  }),
);

it.effect(
  "asks the engine at least as fresh as the tenant's token its own scope and company reads saw, with no read of its own",
  () =>
    Effect.gen(function* tokenFromTheRequestReads() {
      const authority = makeAuthority(authoritySpec);
      const check = makeCheck({ authority: authoritySpec });
      const asked: (string | undefined)[] = [];
      const gate = makeAccessDecisionService({
        authorityFor: () => ({
          ...authority.port,
          readScope: (query) =>
            authority.port
              .readScope(query)
              .pipe(Effect.map(Option.map((scope) => ({ ...scope, projectionToken: 'token-of-the-scope-read' })))),
        }),
        check: {
          checkBulk: (items, atLeastAsFresh) => {
            asked.push(atLeastAsFresh);
            return check.port.checkBulk(items, atLeastAsFresh);
          },
        },
        decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
        legalEntities: {
          listCandidateIds: () =>
            Effect.succeed({ legalEntityIds: [companyId], projectionToken: 'token-of-the-company-read' }),
        },
        principalKinds: kindSource(Option.some('human')),
      });
      yield* gate.listMany(units);
      yield* gate.selectableLegalEntities({ now, scope: scopeOf() });
      expect(asked).toEqual(['token-of-the-scope-read', 'token-of-the-company-read']);
    }),
);
