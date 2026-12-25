import { governedFieldGroups } from '../../src/access/enforcement/released-field-group-paths.ts';
import { Cause, Effect, Exit, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type {
  AccessFieldGroup,
  AccessFieldGroupInput,
  AccessDeclarationInput,
} from '../../src/authorization/access-declaration.ts';
import {
  AccessFieldGroupSchema,
  decodeAccessActor,
  decodeAccessDeclaration,
  decodeAccessFieldGroups,
} from '../../src/authorization/access-declaration.ts';
import type { AccessAmount, AccessRecordTarget, DecisionCapabilityPolicy } from '../../src/access/decision/contract.ts';
import { withOptional } from '../../src/access/decision/optional.ts';
import { decideAccess } from '../../src/access/decision/engine.ts';
import { capabilityPolicyOf } from '../../src/access/enforcement/capability.ts';
import type { GateInput } from '../../src/access/enforcement/contract.ts';
import { makeTestAccessDecision } from '../../src/access/enforcement/testing.ts';
import { ModuleKeySchema, PrincipalIdSchema, RecordKeySchema, TenantIdSchema } from '../../src/access/ids.ts';
import { buildAccessCatalogRelease } from '../../src/access/catalog/release.ts';
import { defineAction } from '../../src/actions/definition.ts';
import { ActionPermissionDenied } from '../../src/actions/errors.ts';
import { authorizeDeclaredFieldWrites, writtenFieldPaths } from '../../src/actions/field-write-authorization.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { defineSystemModuleEntrypoint, defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { defineRead } from '../../src/reads/definition.ts';
import { StoredCatalogEntrySchema } from '../../src/access/model.ts';
import type { BoundAccessGate } from '../../src/operations/access-gate.ts';
import { makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import { makeActionTestHarness } from '../../src/testing/actions.ts';
import { makeTestOperationOwner } from '../support/action-runtime-options.ts';
import { amount, at, capability, cell, makeAuthority, makeCheck, person, tenant } from './access-decision-support.ts';

/*
 * O74: a field group on a scope-wide entrypoint needs no record target. Its parent read is the
 * containing declaration's own capability decided scope-wide in this same scope, in the same engine
 * snapshot. A record-scoped entrypoint keeps the parent read it had. Every claim carries a negative
 * control, and the record-scoped controls prove the O74 shape widened nothing.
 */

const now = at('2026-11-03T12:00:00Z');
const uuid = (value: number): string => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;

const readEntrypoint = defineSystemModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'core.shell.detail.staff-costs',
  moduleKey: 'core.shell',
  role: 'api',
});
const actionEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'protected' },
  entrypointKey: 'test.fields.action.price-change',
  moduleKey: 'test.fields',
  role: 'action',
});

const READ_KEY = 'core.shell.detail.read';
const SALARY_KEY = 'core.shell.detail.read-salaries';

/** The declaration of a governed read: scope-wide exactly when `selectors` is empty (Q2, O74). */
const readDeclaration = (selectors: readonly ('all' | 'assigned')[]): AccessDeclarationInput => ({
  key: READ_KEY,
  kind: 'read',
  modes: ['run'],
  placement: { group: 'shell', level: 'basic' },
  risk: 'routine',
  selectors,
});

const salariesGroup = (overrides: Partial<AccessFieldGroupInput> = {}): AccessFieldGroupInput => ({
  fieldClass: 'salaries',
  fields: ['people.cost.amount'],
  key: SALARY_KEY,
  kind: 'field_read',
  modes: ['run'],
  placement: { group: 'shell', level: 'extended' },
  risk: 'sensitive',
  selectors: [],
  ...overrides,
});

interface SalaryReadInput {
  readonly recordKey: string;
}

const groupedRead = (input: {
  readonly declaration: AccessDeclarationInput;
  readonly groups: readonly AccessFieldGroupInput[];
  readonly target?: (input: SalaryReadInput) => { readonly moduleKey: 'core.shell'; readonly recordKey: string };
}) =>
  defineRead(
    withOptional(
      {
        accessDeclaration: input.declaration,
        accessFieldGroups: input.groups,
        accessKind: 'detail',
        entrypoint: readEntrypoint,
        evidencePolicy: { captureMode: 'metadata_only', policyKey: 'core.shell.detail.staff-costs.v1' },
        inputSchema: Schema.Struct({ recordKey: RecordKeySchema }),
        legalEntityScope: 'forbidden',
        owningModuleKey: 'core.shell',
        policies: [],
        readKey: 'core.shell.detail.staff-costs',
        resultSchema: Schema.Struct({
          people: Schema.Array(Schema.Struct({ cost: Schema.Struct({ amount: Schema.optionalKey(Schema.Number) }) })),
        }),
        schemaVersion: '1',
      },
      'accessTarget',
      input.target,
    ),
    () => Effect.succeed({ evidence: { resultCount: 1 }, result: { people: [] } }),
    () => Effect.succeed({}),
  );

it('carries a field group on a scope-wide read without naming a record (O74)', () => {
  const registration = groupedRead({ declaration: readDeclaration([]), groups: [salariesGroup()] });
  expect(registration.descriptor.accessDeclaration?.key).toBe(READ_KEY);
  expect(registration.descriptor.accessFieldGroups?.map(({ key }) => key)).toEqual([SALARY_KEY]);
  expect(registration.descriptor.accessTarget).toBeUndefined();

  // The record-scoped control: the same group still demands the one record it is decided with.
  expect(() => groupedRead({ declaration: readDeclaration(['all']), groups: [salariesGroup()] })).toThrow(
    expect.objectContaining({ _tag: 'ReadDefinitionInvariantError' }),
  );
  // And with the record named it is accepted, exactly as before O74.
  expect(() =>
    groupedRead({
      declaration: readDeclaration(['all']),
      groups: [salariesGroup()],
      target: (input) => ({ moduleKey: 'core.shell', recordKey: input.recordKey }),
    }),
  ).not.toThrow();
});

const fieldPolicy = (): DecisionCapabilityPolicy => ({
  capabilityKey: capability(SALARY_KEY),
  fieldClass: 'salaries',
  kind: 'field_read',
  modes: ['run'],
  risk: 'sensitive',
  selectors: [],
});
const parentPolicy = (selectors: readonly ('all' | 'assigned')[] = []): DecisionCapabilityPolicy => ({
  capabilityKey: capability(READ_KEY),
  kind: 'read',
  modes: ['run'],
  risk: 'routine',
  selectors,
});

/** One decision of the real engine over exactly these cells. */
const decide = (cells: readonly ReturnType<typeof cell>[], parentSelectors: readonly ('all' | 'assigned')[] = []) => {
  const authority = makeAuthority({ cells });
  const check = makeCheck({ authority: { cells } });
  return Effect.map(
    decideAccess(authority.port, check.port, {
      actor: { actor: { _tag: 'Principal', principalId: person }, tenantId: tenant },
      now,
      request: {
        capability: fieldPolicy(),
        mode: 'run',
        parentRead: { capability: parentPolicy(parentSelectors) },
      },
    }),
    (decision) => ({ decision, snapshots: check.calls.checkBulk }),
  );
};

it.effect('decides a scope-wide field group with its own parent read in one snapshot (O74)', () =>
  Effect.gen(function* decidesScopeWideFieldGroupWithParent() {
    const fieldCell = cell({ capability: SALARY_KEY, selector: { _tag: 'all' } });
    const parentCell = cell({ capability: READ_KEY, selector: { _tag: 'all' } });

    const allowed = yield* decide([fieldCell, parentCell]);
    expect(allowed.decision.outcome).toBe('ALLOWED');
    // The field capability and its parent read travelled in the same bulk snapshot.
    expect(allowed.snapshots).toBe(1);
    expect(allowed.decision.evidence.some(({ witness }) => witness.purpose === 'parent_record_read')).toBe(true);

    // Negative control: without the parent read's own grant the field group proves nothing.
    const withoutParent = yield* decide([fieldCell]);
    expect(withoutParent.decision.outcome).toBe('DENIED');
    expect(withoutParent.decision.reasons.map(({ code }) => code)).toContain('deny.parent_read_required');

    // Negative control: without the field group's own grant the parent read alone grants nothing.
    const withoutField = yield* decide([parentCell]);
    expect(withoutField.decision.outcome).toBe('DENIED');
    expect(withoutField.decision.reasons.map(({ code }) => code)).not.toContain('deny.parent_read_required');
  }),
);

it.effect('refuses a parent read that is record-scoped and names no record (O74 keeps D14)', () =>
  Effect.gen(function* refusesRecordScopedParentWithoutRecord() {
    const decision = yield* decide([cell({ capability: SALARY_KEY }), cell({ capability: READ_KEY })], ['assigned']);
    expect(decision.decision.outcome).toBe('DENIED');
    expect(decision.decision.reasons.map(({ code }) => code)).toContain('deny.parent_read_required');
  }),
);

const ACTION_KEY = 'test.fields.action.price-change';
const WRITE_GROUP_KEY = 'test.fields.action.price-change.purchase-price';

const actionDeclaration = (selectors: readonly ('all' | 'assigned')[]): AccessDeclarationInput => ({
  key: ACTION_KEY,
  kind: 'action',
  modes: ['run'],
  placement: { group: 'fields', level: 'basic' },
  risk: 'routine',
  selectors,
});

const writeGroup = (overrides: Partial<AccessFieldGroupInput> = {}): AccessFieldGroupInput => ({
  fieldClass: 'purchase_prices',
  fields: ['derived.purchasePrice'],
  key: WRITE_GROUP_KEY,
  kind: 'field_write',
  modes: ['run'],
  placement: { group: 'fields', level: 'extended' },
  risk: 'sensitive',
  selectors: [],
  ...overrides,
});

const writeGroups = (groups: readonly AccessFieldGroupInput[]): readonly AccessFieldGroup[] =>
  Result.getOrThrow(decodeAccessFieldGroups(groups, actionEntrypoint, ACTION_KEY));

const decodedActionDeclaration = (selectors: readonly ('all' | 'assigned')[]) =>
  Result.getOrThrow(decodeAccessDeclaration(actionDeclaration(selectors), actionEntrypoint));

const scope: OperationalScope = Object.freeze({
  authBindingId: 'binding-1',
  authContextRef: 'session-1',
  authMethod: 'session' as const,
  correlationId: 'c25-field-writes',
  principalId: PrincipalIdSchema.make(uuid(2)),
  tenantId: TenantIdSchema.make(uuid(1)),
});

/** The governed paths one gate question names; none for the Action's own question. */
const isFieldGroup = Schema.is(AccessFieldGroupSchema);
const askedFields = ({ carrier }: GateInput): readonly string[] =>
  isFieldGroup(carrier.accessDeclaration) ? carrier.accessDeclaration.fields : [];

const authorize = (input: {
  readonly answers: Readonly<Record<string, 'ALLOWED' | 'DENIED' | 'NEEDS_APPROVAL' | 'UNAVAILABLE'>>;
  readonly fields?: readonly string[];
  readonly payload: unknown;
  readonly target?: AccessRecordTarget;
}) => {
  const gate = makeTestAccessDecision({
    answers: Object.fromEntries(
      Object.entries(input.answers).map(([key, outcome]) => [
        key,
        outcome === 'DENIED' ? { outcome, reasons: ['deny.insufficient_grant'] } : { outcome },
      ]),
    ),
    defaultAnswer: { outcome: 'ALLOWED' },
  });
  return Effect.map(
    authorizeDeclaredFieldWrites(
      withOptional(
        {
          accessDecision: gate,
          declaration: decodedActionDeclaration(input.target === undefined ? [] : ['assigned']),
          groups: writeGroups([writeGroup(input.fields === undefined ? {} : { fields: input.fields })]),
          legalEntityScope: 'optional',
          now,
          payload: input.payload,
          scope,
        },
        'target',
        input.target,
      ),
    ),
    (authorization) => ({ asked: gate.askedDecisions, authorization }),
  );
};

it.effect('requires a separate field grant even for an Action admitting identity or workload subjects', () =>
  Effect.gen(function* delegatedFields() {
    const accessActor = Result.getOrThrow(
      decodeAccessActor(
        {
          callers: ['commerce-order'],
          reason: 'Order submission',
          subject: 'identity',
          subjectWorkloads: ['commerce.order.worker'],
        },
        actionEntrypoint,
      ),
    );
    const gate = makeTestAccessDecision({ answers: {}, defaultAnswer: { outcome: 'DENIED' } });
    const authorization = yield* authorizeDeclaredFieldWrites({
      accessActor,
      accessDecision: gate,
      declaration: decodedActionDeclaration([]),
      groups: writeGroups([writeGroup()]),
      legalEntityScope: 'optional',
      now,
      payload: { derived: { purchasePrice: 1 } },
      scope,
    });
    expect(authorization.outcome).toBe('denied');
    expect(gate.askedDecisions[0]?.carrier.accessActor).toEqual({
      callers: accessActor.callers,
      reason: accessActor.reason,
      subject: 'rights',
    });
  }),
);

it.effect('refuses pending writes even if the actor holds the group key', () =>
  Effect.gen(function* pendingFieldWrite() {
    const accessDecision = makeTestAccessDecision({ answers: {}, defaultAnswer: { outcome: 'ALLOWED' } });
    const authorization = yield* authorizeDeclaredFieldWrites({
      accessDecision,
      declaration: decodedActionDeclaration([]),
      groups: governedFieldGroups(ACTION_KEY, writeGroups([writeGroup()]), []),
      legalEntityScope: 'optional',
      now,
      payload: { derived: { purchasePrice: 1 } },
      scope,
    });
    expect(authorization.outcome).toBe('denied');
    expect(accessDecision.askedDecisions).toHaveLength(0);
  }),
);

it.effect('refuses a payload that writes a governed field the caller may not write (R5a-3, O74)', () =>
  Effect.gen(function* refusesGovernedWrite() {
    const purchasePrice = { currency: 'CZK', minor: 1200 };

    const denied = yield* authorize({
      answers: { [WRITE_GROUP_KEY]: 'DENIED' },
      payload: { derived: { purchasePrice }, sellingPriceMinor: 2000 },
    });
    expect(denied.authorization.outcome).toBe('denied');
    expect(denied.authorization.failure?.code).toBe('action_permission_denied');
    expect(denied.authorization.failure?.reasons).toContain('deny.insufficient_grant');
    // The group is decided against the Action's own capability, scope-wide and with no record (O74).
    expect(denied.asked).toHaveLength(1);
    expect(denied.asked[0]?.parentRead?.capability.capabilityKey).toBe(capability(ACTION_KEY));
    expect(denied.asked[0]?.parentRead?.target).toBeUndefined();
    expect(denied.asked[0]?.target).toBeUndefined();

    // Negative control: the same refusal is absent when the payload leaves the governed field out, so
    // every other field of the Action stays writable for the same caller.
    const otherField = yield* authorize({
      answers: { [WRITE_GROUP_KEY]: 'DENIED' },
      payload: { sellingPriceMinor: 2000 },
    });
    expect(otherField.authorization.outcome).toBe('allowed');
    expect(otherField.authorization.failure).toBeUndefined();
    expect(otherField.asked).toHaveLength(0);

    // Negative control: a caller holding the group writes it.
    const granted = yield* authorize({
      answers: { [WRITE_GROUP_KEY]: 'ALLOWED' },
      payload: { derived: { purchasePrice } },
    });
    expect(granted.authorization.outcome).toBe('allowed');

    // A sensitive field that may only be proposed asks for an approval, never a silent run.
    const approvable = yield* authorize({
      answers: { [WRITE_GROUP_KEY]: 'NEEDS_APPROVAL' },
      payload: { derived: { purchasePrice } },
    });
    expect(approvable.authorization.outcome).toBe('denied');
    expect(approvable.authorization.failure?.code).toBe('action_approval_required');

    // And an unreadable field decision is a refusal to decide, never an allow (O48b).
    const unreadable = yield* authorize({
      answers: { [WRITE_GROUP_KEY]: 'UNAVAILABLE' },
      payload: { derived: { purchasePrice } },
    });
    expect(unreadable.authorization.outcome).toBe('unavailable');
  }),
);

it.effect('carries the record target of a record-scoped Action into its field parent read (O74)', () =>
  Effect.gen(function* carriesRecordScopedParent() {
    const target = { moduleKey: ModuleKeySchema.make('test.fields'), recordKey: RecordKeySchema.make('price-list-1') };
    const allowed = yield* authorize({ answers: {}, payload: { derived: { purchasePrice: 1 } }, target });
    expect(allowed.authorization.outcome).toBe('allowed');
    expect(allowed.asked[0]?.parentRead?.target).toStrictEqual(target);
    expect(allowed.asked[0]?.target).toStrictEqual(target);
  }),
);

interface PricedPayload {
  readonly lines?: readonly { readonly derived: { readonly purchasePrice?: number; readonly sellingPrice?: number } }[];
  readonly owner?: Option.Option<string>;
  readonly purchasePrice?: number | null;
}

it.effect('asks about exactly the governed paths a payload writes, and about all of them when it cannot tell', () =>
  Effect.gen(function* asksWrittenPathsOnly() {
    const fields = ['purchasePrice', 'lines.derived.purchasePrice'];
    const run = (outcome: 'DENIED' | 'UNAVAILABLE', payload: PricedPayload) =>
      authorize({ answers: { [WRITE_GROUP_KEY]: outcome }, fields, payload }).pipe(
        Effect.map(({ asked, authorization }) => ({
          asked: asked.flatMap(askedFields),
          outcome: authorization.outcome,
        })),
      );

    // A denied group refuses its field wherever the payload names it: at the root, or in any row of an array.
    expect(yield* run('DENIED', { purchasePrice: null })).toEqual({ asked: ['purchasePrice'], outcome: 'denied' });
    expect(yield* run('DENIED', { lines: [{ derived: {} }, { derived: { purchasePrice: 1 } }] })).toEqual({
      asked: ['lines.derived.purchasePrice'],
      outcome: 'denied',
    });
    // An authority nobody can read matters only for a field the payload writes.
    expect(yield* run('UNAVAILABLE', { purchasePrice: 1 })).toEqual({
      asked: ['purchasePrice'],
      outcome: 'unavailable',
    });
    expect(yield* run('UNAVAILABLE', { lines: [{ derived: { sellingPrice: 1 } }] })).toEqual({
      asked: [],
      outcome: 'allowed',
    });
    // A decoded payload that is not JSON data cannot be shown to leave a field out.
    expect(yield* run('DENIED', { owner: Option.none() })).toEqual({ asked: fields, outcome: 'denied' });
  }),
);

const defaultedAction = defineAction(
  {
    accessDeclaration: actionDeclaration([]),
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: 'test.fields.action.price-change.v1' },
    accessFieldGroups: [writeGroup({ fields: ['purchasePrice', 'margin'] })],
    actionKey: ACTION_KEY,
    auditProfile: 'standard',
    domainErrorSchema: Schema.Never,
    domainEvents: {},
    entrypoint: actionEntrypoint,
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleKey: 'test.fields',
    payloadSchema: Schema.Struct({
      margin: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(5))),
      purchasePrice: Schema.optionalKey(Schema.Finite),
    }),
    policies: [],
    resultSchema: Schema.Void,
    schemaVersion: '1',
  },
  () => Effect.void,
  () => Effect.succeed(Object.freeze({})),
);

/** Runs the defaulted Action with an empty payload, the field right optionally gone once its transaction is open. */
const runDefaultedAction = (revokedInTransaction: boolean) =>
  Effect.gen(function* runWithEmptyPayload() {
    const granted = makeScriptedBoundAccessGate({ [ACTION_KEY]: 'allowed', [WRITE_GROUP_KEY]: 'allowed' }).bound;
    const revoked = makeScriptedBoundAccessGate({ [ACTION_KEY]: 'allowed', [WRITE_GROUP_KEY]: 'denied' }).bound;
    const asked: { readonly fields: readonly string[]; readonly inTransaction: boolean }[] = [];
    const accessDecision: BoundAccessGate = {
      ...granted,
      decide: (question, transaction) => {
        const inTransaction = transaction !== undefined;
        const fields = askedFields(question);
        if (fields.length > 0) {
          asked.push({ fields, inTransaction });
        }
        return (inTransaction && revokedInTransaction ? revoked : granted).decide(question, transaction);
      },
    };
    const owner = makeTestOperationOwner({ actions: [defaultedAction], moduleId: 'test.fields' });
    const harness = yield* makeActionTestHarness({
      accessDecision,
      applicationComposition: owner.applicationComposition,
      expectedDeployment: owner.expectedDeployment,
      ownerRegistration: owner.ownerRegistration,
    });
    const exit = yield* Effect.exit(
      harness.runtime.runAction({
        payload: {},
        principal: yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
          authBindingId: uuid(4),
          authContextRef: 'session:defaulted-field',
          authMethod: 'session',
          principalId: uuid(2),
          tenantId: uuid(1),
        }),
        registration: defaultedAction,
        transport: { correlationId: 'defaulted-field', idempotencyKey: 'defaulted-field' },
      }),
    );
    return { asked, committed: harness.snapshot().committed.length, exit };
  });

it.effect('asks for a defaulted field and again in the write transaction, where a revoked right stops the write', () =>
  Effect.gen(function* recheckedDefaultedField() {
    // The caller sent neither field; decoding filled in `margin`, so that one alone is asked, twice.
    const asked = [
      { fields: ['margin'], inTransaction: false },
      { fields: ['margin'], inTransaction: true },
    ];

    const kept = yield* runDefaultedAction(false);
    expect(Exit.isSuccess(kept.exit)).toBe(true);
    expect(kept.asked).toEqual(asked);
    expect(kept.committed).toBe(1);

    const revoked = yield* runDefaultedAction(true);
    const failure = Exit.isFailure(revoked.exit)
      ? revoked.exit.cause.reasons.find(Cause.isFailReason)?.error
      : undefined;
    expect(Schema.is(ActionPermissionDenied)(failure)).toBe(true);
    expect(revoked.asked).toEqual(asked);
    expect(revoked.committed).toBe(0);
  }),
);

/**
 * The field groups of an Action decided by the real engine over exactly these cells: each group is
 * asked with the parent read `authorizeDeclaredFieldWrites` built, the way the gate hands it on.
 */
const authorizeWithEngine = (input: {
  readonly amount?: AccessAmount;
  readonly cells: readonly ReturnType<typeof cell>[];
  readonly fields?: readonly string[];
  readonly payload?: unknown;
}) => {
  const authority = makeAuthority({ cells: input.cells });
  const check = makeCheck({ authority: { cells: input.cells } });
  return authorizeDeclaredFieldWrites(
    withOptional(
      {
        accessDecision: {
          decide: (gate: GateInput) =>
            gate.carrier.accessDeclaration === undefined
              ? Effect.die('A field group is always asked with its declaration')
              : decideAccess(authority.port, check.port, {
                  actor: { actor: { _tag: 'Principal', principalId: person }, tenantId: tenant },
                  now: gate.now,
                  request: withOptional(
                    { capability: capabilityPolicyOf(gate.carrier.accessDeclaration), mode: 'run' },
                    'parentRead',
                    gate.parentRead,
                  ),
                }),
        },
        declaration: decodedActionDeclaration([]),
        groups: writeGroups([writeGroup(input.fields === undefined ? {} : { fields: input.fields })]),
        legalEntityScope: 'optional',
        now,
        payload: input.payload ?? { derived: { purchasePrice: { currency: 'CZK', minor: 1200 } } },
        scope,
      },
      'amount',
      input.amount,
    ),
  );
};

it.effect('holds field writes to the reviewed paths, including a historical release without path evidence', () =>
  Effect.gen(function* reviewedWritePaths() {
    const { fields: _fields, ...group } = writeGroup();
    const decode = Schema.decodeUnknownEffect(StoredCatalogEntrySchema);
    const legacy = yield* decode({ ...group, moduleKey: 'test.fields', parentKey: ACTION_KEY });
    const fields = ['description', 'price'];
    const current = yield* decode({ ...legacy, fields });
    const old = yield* decode({ ...legacy, fields: ['description'] });
    const write = (pinned: typeof current, payload: { readonly description?: string; readonly price?: number }) =>
      authorizeWithEngine({
        cells: [
          cell({ capability: ACTION_KEY }),
          { ...cell({ capability: WRITE_GROUP_KEY }), meaning: { current, pinned } },
        ],
        fields,
        payload,
      });
    expect((yield* write(legacy, { price: 5 })).outcome).toBe('denied');
    expect((yield* write(old, { description: 'narrow' })).outcome).toBe('allowed');
    expect((yield* write(old, { description: 'narrow', price: 5 })).outcome).toBe('denied');
    expect((yield* write(current, { price: 5 })).outcome).toBe('allowed');
  }),
);

it.effect('holds an amount-capped Action grant to the Action amount when it writes a governed field', () =>
  Effect.gen(function* holdsCappedParentToActionAmount() {
    const cappedRun = cell({ amountCeiling: { currency: 'CZK', limitMinor: 10_000 }, capability: ACTION_KEY });
    const fieldWrite = cell({ capability: WRITE_GROUP_KEY });

    // Below the ceiling, the capped Action grant justifies the field write it is the parent read of.
    const below = yield* authorizeWithEngine({ amount: amount(9999), cells: [cappedRun, fieldWrite] });
    expect(below.outcome).toBe('allowed');

    // Above the ceiling, the same grants refuse the governed field.
    const above = yield* authorizeWithEngine({ amount: amount(10_001), cells: [cappedRun, fieldWrite] });
    expect(above.outcome).toBe('denied');
    expect(above.failure?.reasons).toContain('deny.amount_exceeds_ceiling');

    // No amount is never read as within the ceiling.
    const missing = yield* authorizeWithEngine({ cells: [cappedRun, fieldWrite] });
    expect(missing.outcome).toBe('denied');
    expect(missing.failure?.reasons).toContain('deny.amount_required');

    // Without the field-write grant, the capped Action grant alone writes no governed field.
    const withoutField = yield* authorizeWithEngine({ amount: amount(9999), cells: [cappedRun] });
    expect(withoutField.outcome).toBe('denied');
    expect(withoutField.failure?.code).toBe('action_permission_denied');
    expect(withoutField.failure?.reasons).not.toContain('deny.parent_read_required');
  }),
);

it('names only the declared paths a payload really writes', () => {
  const [group] = writeGroups([writeGroup()]);
  expect(group).toBeDefined();
  if (group === undefined) {
    return;
  }
  expect(writtenFieldPaths(group, { derived: { purchasePrice: 10 } })).toEqual([['derived', 'purchasePrice']]);
  expect(writtenFieldPaths(group, { derived: { sellingPrice: 10 } })).toEqual([]);
  expect(writtenFieldPaths(group, { sellingPriceMinor: 10 })).toEqual([]);
  // A path addresses the payload root, so an array at any position applies the path to each row,
  // exactly as the read-side projection does.
  expect(writtenFieldPaths(group, [{ derived: { purchasePrice: 1 } }, {}])).toEqual([['derived', 'purchasePrice']]);
  const [rowGroup] = writeGroups([writeGroup({ fields: ['lines.derived.purchasePrice'] })]);
  expect(rowGroup).toBeDefined();
  if (rowGroup === undefined) {
    return;
  }
  expect(writtenFieldPaths(rowGroup, { lines: [{ derived: { purchasePrice: 1 } }, { derived: {} }] })).toEqual([
    ['lines', 'derived', 'purchasePrice'],
  ]);
  // Negative control: rows that write some other field are not governed by this path.
  expect(writtenFieldPaths(rowGroup, { lines: [{ derived: { sellingPrice: 1 } }] })).toEqual([]);
});

it('accepts a field group on a scope-wide Action at definition time (O74 needed no Action shift)', () => {
  expect(() =>
    defineAction(
      {
        accessDeclaration: actionDeclaration([]),
        accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: 'test.fields.action.price-change.v1' },
        accessFieldGroups: [writeGroup()],
        actionKey: ACTION_KEY,
        auditProfile: 'standard',
        domainErrorSchema: Schema.Never,
        domainEvents: {},
        entrypoint: actionEntrypoint,
        idempotency: 'required',
        legalEntityScope: 'optional',
        owningModuleKey: 'test.fields',
        payloadSchema: Schema.Struct({ derived: Schema.optionalKey(Schema.Struct({ purchasePrice: Schema.Number })) }),
        policies: [],
        resultSchema: Schema.Void,
        schemaVersion: '1',
      },
      () => Effect.void,
    ),
  ).not.toThrow();
});

/**
 * The parent read "Proč?" builds from the released catalog (O87): the field entry names its parent, the
 * release contains that parent, and the parent's own `selectors` decide whether a record target is named.
 * Nothing here reads the browser, and a scope-wide parent names no record at all (O74).
 */
it.effect('decides a released field group from the parent capability the release names (O87)', () =>
  Effect.gen(function* decidesFromReleasedParent() {
    const release = Result.getOrThrow(
      buildAccessCatalogRelease({
        installedModuleKeys: [ModuleKeySchema.make('core.shell')],
        modules: [
          {
            descriptors: [
              {
                accessDeclaration: readDeclaration([]),
                accessFieldGroups: [salariesGroup()],
                entrypoint: readEntrypoint,
              },
            ],
            moduleId: 'core.shell',
          },
        ],
        publishedAt: now,
      }),
    );
    const field = release.entries.find(({ key }) => key === SALARY_KEY);
    const parent = release.entries.find(({ key }) => key === field?.parentKey);
    // The field entry names its parent, and that parent is an entry of the same release.
    expect(field?.parentKey).toBe(READ_KEY);
    expect(parent?.key).toBe(READ_KEY);
    if (parent === undefined) {
      return;
    }
    // A scope-wide parent has no selectors, so the parent read names no record at all (O74).
    expect(parent.selectors).toEqual([]);
    const parentCapability: DecisionCapabilityPolicy = {
      capabilityKey: capability(parent.key),
      kind: parent.kind,
      modes: [...parent.modes],
      risk: parent.risk,
      selectors: [...parent.selectors],
    };

    const fieldCell = cell({ capability: SALARY_KEY, selector: { _tag: 'all' } });
    const parentCell = cell({ capability: READ_KEY, selector: { _tag: 'all' } });
    const decisionOf = (cells: readonly ReturnType<typeof cell>[]) => {
      const authority = makeAuthority({ cells });
      const check = makeCheck({ authority: { cells } });
      return decideAccess(authority.port, check.port, {
        actor: { actor: { _tag: 'Principal', principalId: person }, tenantId: tenant },
        now,
        request: {
          capability: fieldPolicy(),
          mode: 'run',
          parentRead: { capability: parentCapability },
        },
      });
    };

    const allowed = yield* decisionOf([fieldCell, parentCell]);
    expect(allowed.outcome).toBe('ALLOWED');
    expect(allowed.evidence.some(({ witness }) => witness.purpose === 'parent_record_read')).toBe(true);

    // Negative control: the same released parent read grants nothing without the field group's own grant.
    const withoutField = yield* decisionOf([parentCell]);
    expect(withoutField.outcome).toBe('DENIED');
    expect(withoutField.reasons.map(({ code }) => code)).not.toContain('deny.parent_read_required');
  }),
);
