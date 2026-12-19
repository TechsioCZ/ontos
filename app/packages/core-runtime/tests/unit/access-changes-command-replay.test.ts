import { Context, Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { FULL_ACCESS_ROLE_TEMPLATE_KEY } from '../../src/access/bootstrap/full-access-role.ts';
import type { AdoptionPlan } from '../../src/access/changes/adoption.ts';
import { makeAccessChangesCommands } from '../../src/access/changes/commands.ts';
import { stableUuid } from '../../src/access/catalog/stable-id.ts';
import type { AccessChangesState, AccessChangesStoreService } from '../../src/access/changes/persistence/store.ts';
import { AccessChangesStore } from '../../src/access/changes/persistence/store.ts';
import type { RoleCellEdit, RoleWithRevision } from '../../src/access/changes/role-edits.ts';
import type { TenantProjectionIntent } from '../../src/access/compiler/intent.ts';
import {
  AccessOperationIdSchema,
  AccessScopeIdSchema,
  CommandDigestSchema,
  PrincipalIdSchema,
  TenantIdSchema,
} from '../../src/access/ids.ts';
import { AccessMembershipSchema, AccessMembershipStore } from '../../src/access/intent/memberships.ts';
import type { AccessMembershipStoreService } from '../../src/access/intent/memberships.ts';
import { projectionWriteRefusal } from '../../src/access/intent/projection-write-error.ts';
import { AccessProjectionWriter } from '../../src/access/intent/projection-writer.ts';
import type {
  AccessProjectionWriterService,
  TenantProjectionWrite,
} from '../../src/access/intent/projection-writer.ts';
import { TenantIntentLoader } from '../../src/access/intent/tenant-intent-loader.ts';
import type { TenantIntentLoaderService } from '../../src/access/intent/tenant-intent-loader.ts';
import { cellSlotKey } from '../../src/access/model.ts';
import type { UndoSkip } from '../../src/access/changes/undo.ts';
import type { AccessChangeItem } from '../../src/access/model.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import {
  PERSON,
  ROLE,
  OTHER_ROLE,
  LEGAL_ENTITY,
  SCOPE,
  TENANT,
  CATALOG,
  changeItem,
  cell,
  decision as decisionFixture,
  decodeWith,
  entry,
  fixedId,
  instant,
  principalHolder,
  roleRevision,
  roleState,
  snapshot,
  tenantScopeRecord,
} from './access-changes-fixtures.ts';

/*
 * A decision is recorded before the tenant is reconciled, so a projection failure leaves a recorded
 * batch whose grants are not projected yet. Retrying the same request must repair that projection:
 * the replay of a recorded batch reconciles before it answers, and a replay of a healthy batch does
 * the same harmless, idempotent reconcile.
 */

const KEY = 'test.party.add-note';
const RELEASE = { ...snapshot([entry({ key: KEY })]), id: changeItem({ capabilityKey: KEY }).catalogSnapshotId };

const scope: OperationalScope = Object.freeze({
  authBindingId: 'binding-1',
  authContextRef: 'session-1',
  authMethod: 'session' as const,
  correlationId: 'command-replay',
  principalId: PrincipalIdSchema.make(PERSON),
  tenantId: TenantIdSchema.make(TENANT),
});

const intent: TenantProjectionIntent = {
  catalogEntries: [],
  coverage: 'complete',
  legalEntities: [],
  members: [],
  owners: [PrincipalIdSchema.make(PERSON)],
  principals: [],
  scopes: [
    {
      assignments: [],
      connections: [],
      delegations: [],
      installations: [],
      roleRevisions: [],
      scope: tenantScopeRecord(),
    },
  ],
  suspended: [],
  tenantId: TenantIdSchema.make(TENANT),
};

const membership = decodeWith('membership', AccessMembershipSchema, {
  createdAt: instant(0),
  holder: principalHolder(),
  id: fixedId(95),
  kind: 'member',
  recordedBy: PERSON,
  scopeId: SCOPE,
  status: 'active',
  tenantId: TENANT,
  validFrom: instant(0),
});

const projected: TenantProjectionWrite = {
  deletions: 0,
  digest: CommandDigestSchema.make('b'.repeat(64)),
  operationId: AccessOperationIdSchema.make(fixedId(90)),
  projectionToken: 'projected:1',
  resumed: false,
  scopeId: AccessScopeIdSchema.make(SCOPE),
  touches: 1,
  units: ['tenant'],
  verified: true,
};

const unused = () => Effect.die('the commands never call this method');

interface RecordedPlan {
  readonly decisions: AccessChangesState['decisions'];
  readonly items: readonly AccessChangeItem[];
  readonly roleEdits: readonly RoleCellEdit[];
  readonly selections?: AdoptionPlan['selections'];
  readonly skipped?: readonly UndoSkip[];
}

/** The state after one plan is written: its decisions appended, its items moved, its revisions current. */
const applied = (state: AccessChangesState, plan: RecordedPlan): AccessChangesState => {
  const items = new Map(plan.items.map((item) => [item.id, item]));
  const edits = new Map(plan.roleEdits.map((edit) => [edit.roleId, edit]));
  const revisions = [...state.revisions];
  const roles: RoleWithRevision[] = [];
  for (const current of state.roles) {
    const edit = edits.get(current.role.id);
    if (edit === undefined) {
      roles.push(current);
    } else {
      const next = roleRevision({
        cells: edit.cells,
        createdAt: instant(6),
        id: edit.targetRevisionId,
        revision: current.revision.revision + 1,
        roleId: current.role.id,
      });
      revisions.push(next);
      roles.push({ revision: next, role: current.role });
    }
  }
  return {
    decisions: [...state.decisions, ...plan.decisions],
    items: state.items.map((item) => items.get(item.id) ?? item),
    revisions,
    roles,
  };
};

/** An in-memory store that records exactly what a plan writes, as the Drizzle store would. */
interface Scenario {
  readonly decisions?: AccessChangesState['decisions'];
  readonly history?: readonly (typeof RELEASE)[];
  readonly items?: AccessChangesState['items'];
  readonly release?: typeof RELEASE;
  readonly revisions?: AccessChangesState['revisions'];
  readonly roles?: AccessChangesState['roles'];
}

const memoryStore = (calls: string[], scenario: Scenario): AccessChangesStoreService => {
  const roles = scenario.roles ?? [roleState({})];
  let state: AccessChangesState = {
    decisions: scenario.decisions ?? [],
    items: scenario.items ?? [changeItem({ capabilityKey: KEY })],
    revisions: scenario.revisions ?? roles.map(({ revision }) => revision),
    roles,
  };
  const record = (plan: RecordedPlan, catalogSnapshotId: typeof RELEASE.id) =>
    Effect.sync(() => {
      const receipts = new Map(state.receipts);
      const acceptedSlots = new Map(state.acceptedSlots);
      for (const edit of plan.roleEdits) {
        acceptedSlots.set(edit.targetRevisionId, new Set(edit.addedCells.map(cellSlotKey)));
      }
      for (const { batchId } of plan.decisions) {
        const receipt = {
          catalogSnapshotId,
          decisionIds: plan.decisions.map(({ id }) => id),
          skipped: plan.skipped ?? [],
        };
        receipts.set(batchId, plan.selections === undefined ? receipt : { ...receipt, selections: plan.selections });
      }
      state = { ...applied(state, plan), acceptedSlots, receipts };
      calls.push('store:record');
    });
  return {
    loadPublishedCatalog: () => Effect.sync(() => Option.some(scenario.release ?? RELEASE)),
    loadReleaseHistory: () => Effect.succeed(scenario.history ?? [scenario.release ?? RELEASE]),
    loadTenantChanges: () => Effect.sync(() => state),
    publishCatalog: unused,
    publishSuccessor: unused,
    recordAdoption: ({ catalogSnapshotId, plan }) => record(plan, catalogSnapshotId),
    recordChangeItems: unused,
    recordDecline: ({ catalogSnapshotId, plan }) => record({ ...plan, roleEdits: [] }, catalogSnapshotId),
    recordRole: unused,
    recordRoleRevision: unused,
    recordUndo: ({ catalogSnapshotId, plan }) => record(plan, catalogSnapshotId),
  };
};

interface Faults {
  code?: Parameters<typeof projectionWriteRefusal>[0];
  remaining: number;
  verified: boolean;
}

/** A projection writer that fails its next reconciles on demand, as an unreachable engine would. */
const flakyProjection = (calls: string[], faults: Faults): AccessProjectionWriterService => ({
  reconcileTenant: () =>
    Effect.suspend(() => {
      calls.push('reconcile');
      if (faults.remaining > 0) {
        faults.remaining -= 1;
        return Effect.fail(projectionWriteRefusal(faults.code ?? 'access_projection_write_unavailable', 'injected'));
      }
      return Effect.succeed({ ...projected, verified: faults.verified });
    }),
});

const harness = (scenario: Scenario = {}) => {
  const calls: string[] = [];
  const faults: Faults = { remaining: 0, verified: true };
  const memberships: AccessMembershipStoreService = {
    loadTenantMemberships: () => Effect.succeed([membership]),
    recordMembership: unused,
    recordMemberships: unused,
    setMembershipStatus: unused,
  };
  const loader: TenantIntentLoaderService = {
    loadAuthorityCells: unused,
    loadAuthorityCellsMany: unused,
    loadCompanyOwnership: unused,
    loadConfigureBases: unused,
    loadConnection: unused,
    loadProjection: () => Effect.succeed(intent),
    loadScope: unused,
    loadTeamIds: unused,
    loadTenantContextScopeId: unused,
  };
  const commands = makeAccessChangesCommands(
    Context.make(AccessChangesStore, memoryStore(calls, scenario)).pipe(
      Context.add(AccessMembershipStore, memberships),
      Context.add(AccessProjectionWriter, flakyProjection(calls, faults)),
      Context.add(TenantIntentLoader, loader),
    ),
  );
  return { calls, commands, faults };
};

const ITEM_ID = changeItem({ capabilityKey: KEY }).id;

const adoptInput = (previewToken: string) => ({
  catalogSnapshotId: RELEASE.id,
  idempotencyKey: 'adopt-1',
  itemIds: [ITEM_ID],
  previewToken,
});

it.effect('a retried adoption reconciles the projection its first attempt failed to write', () =>
  Effect.gen(function* adoptionRetryReconciles() {
    yield* TestClock.setTime(instant(6).getTime());
    const { calls, commands, faults } = harness();
    const { token } = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
    faults.remaining = 1;
    const failed = yield* Effect.flip(commands.adopt(scope, adoptInput(token)));
    // The decision is recorded; only its projection is pending, and the caller is told so.
    expect(failed.code).toBe('access_changes_command_saved_projection_pending');
    const retried = yield* commands.adopt(scope, adoptInput(token));
    expect(retried.decisionIds).toHaveLength(1);
    expect(calls).toEqual(['store:record', 'reconcile', 'reconcile']);
  }),
);

it.effect('a retried undo reconciles the projection its first attempt failed to write', () =>
  Effect.gen(function* undoRetryReconciles() {
    yield* TestClock.setTime(instant(6).getTime());
    const { calls, commands, faults } = harness();
    const adoptPreview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
    yield* commands.adopt(scope, adoptInput(adoptPreview.token));
    const undoPreview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'undo' });
    expect(undoPreview.removedCells).toHaveLength(1);
    const input = {
      catalogSnapshotId: RELEASE.id,
      idempotencyKey: 'undo-1',
      itemIds: [ITEM_ID],
      previewToken: undoPreview.token,
    };
    calls.length = 0;
    faults.remaining = 1;
    const failed = yield* Effect.flip(commands.undo(scope, input));
    // The decision is recorded; only its projection is pending, and the caller is told so.
    expect(failed.code).toBe('access_changes_command_saved_projection_pending');
    const retried = yield* commands.undo(scope, input);
    expect(retried.decisionIds).toHaveLength(1);
    expect(calls).toEqual(['store:record', 'reconcile', 'reconcile']);
  }),
);

it.effect('a replay of a healthy adoption reconciles again and records nothing new', () =>
  Effect.gen(function* healthyReplayReconciles() {
    yield* TestClock.setTime(instant(6).getTime());
    const scenario = { release: RELEASE };
    const { calls, commands } = harness(scenario);
    const { token } = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
    const first = yield* commands.adopt(scope, adoptInput(token));
    scenario.release = snapshot([], 9);
    const replayed = yield* commands.adopt(scope, adoptInput(token));
    expect(replayed).toEqual(first);
    expect(calls).toEqual(['store:record', 'reconcile', 'reconcile']);
  }),
);

it.effect('previews and grants the selected company Role and record scope without a suggestion', () =>
  Effect.gen(function* chooseCompany() {
    yield* TestClock.setTime(instant(6).getTime());
    const { commands } = harness({
      items: [changeItem({ capabilityKey: KEY, suggestedRoleIds: [] })],
      release: { ...RELEASE, entries: [entry({ key: KEY, selectors: ['all', 'assigned'] })] },
      roles: [roleState({ legalEntityId: LEGAL_ENTITY })],
    });
    const roleChoices = [{ itemId: ITEM_ID, modes: ['run'] as const, roleIds: [ROLE], selector: 'assigned' as const }];
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices });
    expect(preview.addedCells).toEqual([{ cell: cell(KEY, 'run', 'assigned'), roleId: ROLE }]);
    const input = { ...adoptInput(preview.token), roleChoices };
    const changed = [{ itemId: ITEM_ID, modes: ['run'] as const, roleIds: [ROLE], selector: 'all' as const }];
    expect((yield* Effect.flip(commands.adopt(scope, { ...input, roleChoices: changed }))).code).toBe(
      'access_changes_preview_stale',
    );
    yield* commands.adopt(scope, input);
    const view = yield* commands.read(scope);
    expect(view.roles[0]?.cells).toEqual([cell(KEY, 'run', 'assigned')]);
    expect(view.items[0]?.status).toBe('adopted');
    expect((yield* Effect.flip(commands.adopt(scope, { ...input, roleChoices: changed }))).code).toBe(
      'access_changes_command_conflict',
    );
  }),
);

it.effect('reconsiders a tenant decline only with an explicit reference and fresh preview', () =>
  Effect.gen(function* reconsider() {
    yield* TestClock.setTime(instant(6).getTime());
    const { commands } = harness();
    const decline = yield* commands.decline(scope, {
      catalogSnapshotId: RELEASE.id,
      idempotencyKey: 'decline',
      itemIds: [ITEM_ID],
    });
    expect((yield* commands.read(scope)).roles[0]?.cells).toEqual([]);
    const [prior] = decline.decisionIds;
    const roleChoices = [{ itemId: ITEM_ID, reconsiderDeclineId: prior ?? '', roleIds: [ROLE] }];
    expect((yield* Effect.flip(commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' }))).code).toBe(
      'access_changes_item_unavailable',
    );
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices });
    yield* commands.adopt(scope, { ...adoptInput(preview.token), roleChoices });
    const view = yield* commands.read(scope);
    expect(view.decisions.map(({ decision }) => decision)).toEqual(['decline', 'adopt']);
    expect(view.items[0]?.status).toBe('adopted');
    expect(view.roles[0]?.cells).toEqual([cell(KEY)]);
  }),
);

it.effect('resolves one item tenant-wide with only the explicitly selected Role revised', () =>
  Effect.gen(function* chooseSubset() {
    yield* TestClock.setTime(instant(6).getTime());
    const { commands } = harness({
      items: [changeItem({ capabilityKey: KEY, suggestedRoleIds: [ROLE, OTHER_ROLE] })],
      roles: [roleState({}), roleState({ revisionId: fixedId(71), roleId: OTHER_ROLE })],
    });
    const roleChoices = [{ itemId: ITEM_ID, roleIds: [ROLE] }];
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices });
    yield* commands.adopt(scope, { ...adoptInput(preview.token), roleChoices });
    const result = yield* commands.read(scope);
    expect(result.items.map(({ status }) => status)).toEqual(['adopted']);
    expect(result.roles.map(({ cells }) => cells)).toEqual([[cell(KEY)], []]);
    expect(
      result.decisions.flatMap(({ roleRevisionIds }) => roleRevisionIds.map((id) => result.roleIdsByRevision?.get(id))),
    ).toEqual([ROLE]);
  }),
);

it.effect('allows equivalent backlog but refuses a changed or removed intermediate meaning', () =>
  Effect.gen(function* staleBacklog() {
    yield* TestClock.setTime(instant(6).getTime());
    const release = snapshot([entry({ group: 'elsewhere', key: KEY })], 5);
    const input = { itemIds: [ITEM_ID], mode: 'adopt' as const };
    const compatible = harness({ history: [RELEASE, release], release });
    expect((yield* compatible.commands.preview(scope, input)).addedCells).toHaveLength(1);
    for (const changed of [snapshot([], 4), snapshot([entry({ key: KEY, modes: ['run', 'approve'] })], 4)]) {
      const stale = harness({ history: [RELEASE, changed, release], release });
      expect((yield* Effect.flip(stale.commands.preview(scope, input))).code).toBe('access_changes_item_unavailable');
    }
  }),
);

it.effect('confirms the changed meaning by renewing the same held cell, then undoes just that meaning', () =>
  Effect.gen(function* confirmSameCell() {
    yield* TestClock.setTime(instant(6).getTime());
    const { commands } = harness({
      items: [changeItem({ capabilityKey: KEY, kind: 'declaration_changed' })],
      roles: [roleState({ cells: [cell(KEY)] })],
    });
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
    expect(preview.individualItemIds).toEqual([ITEM_ID]);
    expect(preview.roleChanges[0]?.before).toEqual([cell(KEY)]);
    expect(preview.roleChanges[0]?.after).toEqual([cell(KEY)]);
    expect((yield* Effect.flip(commands.adopt(scope, adoptInput(preview.token)))).code).toBe(
      'access_changes_named_effect_mismatch',
    );
    yield* commands.adopt(scope, { ...adoptInput(preview.token), namedEffect: preview.items[0]?.namedEffect ?? '' });
    const undo = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'undo' });
    yield* commands.undo(scope, { ...adoptInput(undo.token), idempotencyKey: 'undo-meaning' });
    const result = yield* commands.read(scope);
    expect(result.roles[0]?.cells).toEqual([cell(KEY)]);
    expect(result.roles[0]?.headRevision.revision).toBe(3);
    expect(result.decisions.map(({ decision }) => decision)).toEqual(['adopt', 'undo']);
  }),
);

it.effect('renews only the reviewed slot, including when a previously removed key returns', () =>
  Effect.gen(function* exactRenewal() {
    yield* TestClock.setTime(instant(6).getTime());
    const release = { ...RELEASE, entries: [entry({ key: KEY, modes: ['run', 'approve'] })] };
    const roleChoices = [{ itemId: ITEM_ID, modes: ['run'] as const, roleIds: [ROLE], selector: 'all' as const }];
    for (const kind of ['new', 'declaration_changed'] as const) {
      const { commands } = harness({
        history: kind === 'new' ? [snapshot(release.entries, 2), snapshot([], 3), release] : [release],
        items: [changeItem({ capabilityKey: KEY, kind })],
        release,
        roles: [roleState({ cells: [cell(KEY), cell(KEY, 'approve')] })],
      });
      const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices });
      expect(preview.addedCells.map(({ cell: added }) => added.mode)).toEqual(['run']);
      expect(preview.removedCells).toEqual(preview.addedCells);
      yield* commands.adopt(scope, {
        ...adoptInput(preview.token),
        namedEffect: preview.items[0]?.namedEffect ?? '',
        roleChoices,
      });
      const undo = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'undo' });
      expect(undo.removedCells).toEqual(preview.addedCells);
      expect(undo.addedCells).toEqual(preview.addedCells);
    }
  }),
);

it.effect('replays the exact unavailable cells of a partial undo across a later release', () =>
  Effect.gen(function* partialUndoReceipt() {
    yield* TestClock.setTime(instant(6).getTime());
    const context = {
      items: [changeItem({ capabilityKey: KEY, kind: 'removed' })],
      release: { ...snapshot([]), id: RELEASE.id },
      roles: [roleState({ cells: [cell(KEY)] })],
    };
    const { commands } = harness(context);
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
    yield* commands.adopt(scope, adoptInput(preview.token));
    const undo = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'undo' });
    const request = { ...adoptInput(undo.token), idempotencyKey: 'partial-undo' };
    const receipt = yield* commands.undo(scope, request);
    expect(receipt.skipped.map(({ reason }) => reason)).toEqual(['capability_not_published']);
    context.release = snapshot([entry({ key: KEY })], 8);
    expect(yield* commands.undo(scope, request)).toEqual(receipt);
  }),
);

it.effect('withholds success until the projection is verified, including on replay', () =>
  Effect.gen(function* verifyReconciliation() {
    yield* TestClock.setTime(instant(6).getTime());
    const { commands, faults } = harness();
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
    const request = adoptInput(preview.token);
    faults.verified = false;
    expect((yield* Effect.flip(commands.adopt(scope, request))).code).toBe('access_changes_command_unavailable');
    expect((yield* Effect.flip(commands.adopt(scope, request))).code).toBe('access_changes_command_unavailable');
    faults.verified = true;
    expect((yield* commands.adopt(scope, request)).decisionIds).toHaveLength(1);
  }),
);

it.effect('never restores a retired grant by undoing cleanup after the key returns at higher risk', () =>
  Effect.gen(function* reintroducedAfterCleanup() {
    yield* TestClock.setTime(instant(6).getTime());
    const removed = { ...snapshot([]), id: RELEASE.id };
    const context = {
      history: [snapshot([entry({ key: KEY })], 2), removed],
      items: [changeItem({ capabilityKey: KEY, kind: 'removed' })],
      release: removed,
      roles: [roleState({ cells: [cell(KEY)] })],
    };
    const { commands } = harness(context);
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
    yield* commands.adopt(scope, adoptInput(preview.token));
    context.release = snapshot([entry({ key: KEY, risk: 'critical' })], 8);
    context.history.push(context.release);
    const undo = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'undo' });
    expect(undo.addedCells).toEqual([]);
    const receipt = yield* commands.undo(scope, {
      ...adoptInput(undo.token),
      catalogSnapshotId: context.release.id,
      idempotencyKey: 'cleanup-undo',
    });
    expect(receipt.skipped.map(({ reason }) => reason)).toEqual(['declaration_unsupported']);
    expect((yield* commands.read(scope)).roles[0]?.cells).toEqual([]);
  }),
);

/*
 * F2 of the #2249 audit: a selected Role that holds nothing for a changed capability needs an explicit
 * effect, and the receipt records the selection separately from the revisions that changed.
 */
const changedItem = (suggestedRoleIds: readonly string[]) =>
  changeItem({ capabilityKey: KEY, kind: 'declaration_changed', suggestedRoleIds });

it.effect('refuses a selected Role with nothing to preserve until its effect is explicit', () =>
  Effect.gen(function* nothingToPreserve() {
    yield* TestClock.setTime(instant(6).getTime());
    const { calls, commands } = harness({ items: [changedItem([])], roles: [roleState({})] });
    const blank = [{ itemId: ITEM_ID, roleIds: [ROLE] }];
    const refused = yield* Effect.flip(
      commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices: blank }),
    );
    expect(refused.code).toBe('access_changes_target_invalid');
    const forged = yield* Effect.flip(commands.adopt(scope, { ...adoptInput('f'.repeat(64)), roleChoices: blank }));
    expect(forged.code).toBe('access_changes_target_invalid');
    expect(calls).toEqual([]);
  }),
);

it.effect('refuses a mixed selection that would leave one selected Role with nothing', () =>
  Effect.gen(function* mixedSelection() {
    yield* TestClock.setTime(instant(6).getTime());
    const { commands } = harness({
      items: [changedItem([ROLE])],
      roles: [roleState({ cells: [cell(KEY)] }), roleState({ revisionId: fixedId(71), roleId: OTHER_ROLE })],
    });
    const blank = [{ itemId: ITEM_ID, roleIds: [ROLE, OTHER_ROLE] }];
    expect(
      (yield* Effect.flip(commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices: blank }))).code,
    ).toBe('access_changes_target_invalid');
    const roleChoices = [
      { itemId: ITEM_ID, modes: ['run'] as const, roleIds: [ROLE, OTHER_ROLE], selector: 'all' as const },
    ];
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices });
    const receipt = yield* commands.adopt(scope, {
      ...adoptInput(preview.token),
      namedEffect: preview.items[0]?.namedEffect ?? '',
      roleChoices,
    });
    expect(receipt.selections).toEqual([{ acknowledgedRoleIds: [], itemId: ITEM_ID, roleIds: [ROLE, OTHER_ROLE] }]);
  }),
);

it.effect('records an acknowledgement-only Role apart from changed revisions through reload and Undo', () =>
  Effect.gen(function* acknowledged() {
    yield* TestClock.setTime(instant(6).getTime());
    const { commands } = harness({
      items: [changeItem({ capabilityKey: KEY, suggestedRoleIds: [ROLE, OTHER_ROLE] })],
      roles: [roleState({}), roleState({ cells: [cell(KEY)], revisionId: fixedId(71), roleId: OTHER_ROLE })],
    });
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
    const selections = [{ acknowledgedRoleIds: [OTHER_ROLE], itemId: ITEM_ID, roleIds: [ROLE, OTHER_ROLE] }];
    expect(preview.selections).toEqual(selections);
    const receipt = yield* commands.adopt(scope, adoptInput(preview.token));
    expect(receipt.selections).toEqual(selections);
    expect(yield* commands.adopt(scope, adoptInput(preview.token))).toEqual(receipt);
    const reloaded = yield* commands.read(scope);
    expect(reloaded.selectionsByDecision?.get(receipt.decisionIds[0] ?? '')).toEqual({
      acknowledgedRoleIds: [OTHER_ROLE],
      roleIds: [ROLE, OTHER_ROLE],
    });
    const undo = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'undo' });
    expect(undo.removedCells).toEqual([{ cell: cell(KEY), roleId: ROLE }]);
    yield* commands.undo(scope, { ...adoptInput(undo.token), idempotencyKey: 'undo-acknowledged' });
    const undone = yield* commands.read(scope);
    expect(undone.roles.map(({ cells }) => cells)).toEqual([[], [cell(KEY)]]);
    expect(undone.selectionsByDecision?.get(receipt.decisionIds[0] ?? '')?.roleIds).toEqual([ROLE, OTHER_ROLE]);
  }),
);

it.effect('keeps a removal from a Role that already lost the capability as an acknowledgement', () =>
  Effect.gen(function* removalAcknowledged() {
    yield* TestClock.setTime(instant(6).getTime());
    const release = { ...snapshot([]), id: RELEASE.id };
    const { commands } = harness({ items: [changeItem({ capabilityKey: KEY, kind: 'removed' })], release });
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
    const receipt = yield* commands.adopt(scope, adoptInput(preview.token));
    expect(receipt.selections).toEqual([{ acknowledgedRoleIds: [ROLE], itemId: ITEM_ID, roleIds: [ROLE] }]);
    const undo = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'undo' });
    expect(undo.addedCells).toEqual([]);
    yield* commands.undo(scope, { ...adoptInput(undo.token), idempotencyKey: 'undo-empty' });
    expect((yield* commands.read(scope)).items[0]?.status).toBe('undone');
  }),
);

it.effect('acknowledges a raised risk for a Role whose cell was revoked, without granting it again', () =>
  Effect.gen(function* revokedRiskChange() {
    yield* TestClock.setTime(instant(6).getTime());
    const { commands } = harness({
      items: [changeItem({ capabilityKey: KEY, kind: 'risk_changed' })],
      // The Role is suggested because it held the cell; a person has revoked it since.
      revisions: [roleState({ cells: [cell(KEY)] }).revision],
      roles: [roleState({})],
    });
    const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
    expect(preview.addedCells).toEqual([]);
    const receipt = yield* commands.adopt(scope, {
      ...adoptInput(preview.token),
      namedEffect: preview.items[0]?.namedEffect ?? '',
    });
    expect(receipt.selections).toEqual([{ acknowledgedRoleIds: [ROLE], itemId: ITEM_ID, roleIds: [ROLE] }]);
    expect((yield* commands.read(scope)).roles[0]?.cells).toEqual([]);
  }),
);

const chosenModes = (modes: readonly ('approve' | 'run')[]) => [
  { itemId: ITEM_ID, modes, roleIds: [ROLE], selector: 'all' as const },
];

it.effect('refuses a choice for a new capability that adoption would silently drop', () =>
  Effect.gen(function* droppedChoice() {
    yield* TestClock.setTime(instant(6).getTime());
    const release = { ...snapshot([entry({ key: KEY, modes: ['run', 'approve'] })]), id: RELEASE.id };
    for (const held of [[cell(KEY)], []]) {
      const { calls, commands } = harness({
        release,
        revisions: [roleState({ cells: [cell(KEY)] }).revision],
        roles: [roleState({ cells: held })],
      });
      const refused = yield* Effect.flip(
        commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices: chosenModes(['run', 'approve']) }),
      );
      expect([refused.code, refused.reason]).toEqual([
        'access_changes_target_invalid',
        expect.stringContaining('Role editor'),
      ]);
      expect(calls).toEqual([]);
    }
  }),
);

const PARENT = 'test.party.note';

/* A split or risk change no Role holds has no suggestion; the person states the Role's first grant. */
for (const kind of ['split', 'risk_changed'] as const) {
  const offered = () => ({
    items: [
      changeItem({
        capabilityKey: KEY,
        kind,
        lineageFrom: kind === 'split' ? [PARENT] : [],
        risk: 'sensitive',
        suggestedRoleIds: [],
      }),
    ],
    release: { ...snapshot([entry({ key: KEY, risk: 'sensitive' })]), id: RELEASE.id },
  });

  it.effect(`grants a ${kind} offer without a suggestion to the chosen Role, and undo takes it back`, () =>
    Effect.gen(function* firstGrant() {
      yield* TestClock.setTime(instant(6).getTime());
      const { commands } = harness(offered());
      const preview = yield* commands.preview(scope, {
        itemIds: [ITEM_ID],
        mode: 'adopt',
        roleChoices: chosenModes(['run']),
      });
      expect(preview.addedCells.map(({ cell: added }) => added)).toEqual([cell(KEY)]);
      yield* commands.adopt(scope, {
        ...adoptInput(preview.token),
        namedEffect: preview.items[0]?.namedEffect ?? '',
        roleChoices: chosenModes(['run']),
      });
      expect((yield* commands.read(scope)).roles[0]?.cells).toEqual([cell(KEY)]);
      const undo = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'undo' });
      expect(undo.removedCells.map(({ cell: removed }) => removed)).toEqual([cell(KEY)]);
    }),
  );

  it.effect(`refuses a ${kind} choice that states no effect, or a Role that once held the capability`, () =>
    Effect.gen(function* refusedFirstGrant() {
      yield* TestClock.setTime(instant(6).getTime());
      const { calls, commands } = harness(offered());
      const unstated = yield* Effect.flip(
        commands.preview(scope, {
          itemIds: [ITEM_ID],
          mode: 'adopt',
          roleChoices: [{ itemId: ITEM_ID, roleIds: [ROLE] }],
        }),
      );
      expect(unstated.code).toBe('access_changes_target_invalid');
      const revoked = harness({
        ...offered(),
        revisions: [roleState({ cells: [cell(KEY)] }).revision],
        roles: [roleState({})],
      });
      expect((yield* revoked.commands.read(scope)).items[0]?.unchangeableRoleIds).toEqual([ROLE]);
      const held = yield* Effect.flip(
        revoked.commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices: chosenModes(['run']) }),
      );
      expect(held.code).toBe('access_changes_target_invalid');
      expect([...calls, ...revoked.calls]).toEqual([]);
    }),
  );
}

const GRAND = 'test.party.record';

/** A split offer of KEY whose parent was itself split from GRAND, with nothing suggested. */
const splitOfASplit = (
  roleCells: readonly ReturnType<typeof cell>[],
  earlierCells: readonly ReturnType<typeof cell>[] = [],
) => {
  const release = {
    ...snapshot([entry({ key: KEY, lineage: { splitFrom: PARENT }, risk: 'sensitive' })]),
    id: RELEASE.id,
  };
  const earlier = { ...snapshot([entry({ key: PARENT, lineage: { splitFrom: GRAND } })], 2), publishedAt: instant(1) };
  return {
    history: [earlier, release],
    items: [
      changeItem({
        capabilityKey: KEY,
        kind: 'split',
        lineageFrom: [PARENT],
        risk: 'sensitive',
        suggestedRoleIds: [],
      }),
    ],
    release,
    revisions: earlierCells.length === 0 ? [] : [roleState({ cells: earlierCells }).revision],
    roles: [roleState({ cells: roleCells })],
  };
};
const unstatedChoice = [{ itemId: ITEM_ID, roleIds: [ROLE] }];

it.effect('refuses to close a suggestion-less offer by adopting it into a Role that receives nothing', () =>
  Effect.gen(function* emptyFirstGrant() {
    yield* TestClock.setTime(instant(6).getTime());
    for (const lost of [cell(PARENT), cell(KEY)]) {
      const { calls, commands } = harness(splitOfASplit([], [lost]));
      const refused = yield* Effect.flip(
        commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices: unstatedChoice }),
      );
      expect(refused.code).toBe('access_changes_target_invalid');
      expect(calls).toEqual([]);
    }
  }),
);

it.effect('gives no first grant to a Role that held, or lost, anything the capability descends from', () =>
  Effect.gen(function* ancestorGrant() {
    yield* TestClock.setTime(instant(6).getTime());
    for (const scenario of [splitOfASplit([cell(GRAND)]), splitOfASplit([], [cell(GRAND)])]) {
      const { calls, commands } = harness(scenario);
      expect((yield* commands.read(scope)).items[0]?.unchangeableRoleIds).toEqual([ROLE]);
      const refused = yield* Effect.flip(
        commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices: chosenModes(['run']) }),
      );
      expect(refused.code).toBe('access_changes_target_invalid');
      expect(calls).toEqual([]);
    }
  }),
);

it.effect('carries the parent grant of a Role that holds it now, and takes no stated modes for it', () =>
  Effect.gen(function* carriedSplit() {
    yield* TestClock.setTime(instant(6).getTime());
    const { commands } = harness(splitOfASplit([cell(PARENT)]));
    expect((yield* commands.read(scope)).items[0]?.unchangeableRoleIds).toEqual([]);
    const preview = yield* commands.preview(scope, {
      itemIds: [ITEM_ID],
      mode: 'adopt',
      roleChoices: unstatedChoice,
    });
    expect(preview.addedCells.map(({ cell: added }) => added)).toEqual([cell(KEY)]);
    const stated = yield* Effect.flip(
      commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt', roleChoices: chosenModes(['run']) }),
    );
    expect(stated.reason).toContain('carries its own grant');
  }),
);

/* The decision is recorded before reconciliation, so a refused projection is never "nothing was saved". */
it.effect('reports a projection refused after the write as saved-pending or conflict, so the request is resent', () =>
  Effect.gen(function* refusedProjection() {
    yield* TestClock.setTime(instant(6).getTime());
    for (const [code, expected] of [
      ['access_projection_write_fence_refused', 'access_changes_command_saved_projection_pending'],
      ['access_projection_write_plan_refused', 'access_changes_command_conflict'],
    ] as const) {
      const { calls, commands, faults } = harness();
      const preview = yield* commands.preview(scope, { itemIds: [ITEM_ID], mode: 'adopt' });
      faults.code = code;
      faults.remaining = 1;
      const refused = yield* Effect.flip(commands.adopt(scope, adoptInput(preview.token)));
      expect(refused.code).toBe(expected);
      expect(calls).toContain('store:record');
      expect((yield* commands.adopt(scope, adoptInput(preview.token))).decisionIds).toHaveLength(1);
    }
  }),
);

/* F7: Decline is bound to the release the administrator reviewed. */
const declineInput = (catalogSnapshotId: typeof RELEASE.id) => ({
  catalogSnapshotId,
  idempotencyKey: 'decline-1',
  itemIds: [ITEM_ID],
});

it.effect('refuses a stale Decline, and lets the current screen dismiss a superseded offer', () =>
  Effect.gen(function* staleDecline() {
    yield* TestClock.setTime(instant(6).getTime());
    const release = snapshot([entry({ key: KEY, modes: ['run', 'approve'] })], 4);
    const { calls, commands } = harness({ history: [RELEASE, release], release });
    expect((yield* Effect.flip(commands.decline(scope, declineInput(RELEASE.id)))).code).toBe(
      'access_changes_command_conflict',
    );
    expect(calls).toEqual([]);
    expect((yield* commands.read(scope)).items[0]?.supersededByCatalogSnapshotId).toBe(release.id);
    const receipt = yield* commands.decline(scope, declineInput(release.id));
    expect(receipt.catalogSnapshotId).toBe(release.id);
    const after = yield* commands.read(scope);
    expect([after.items[0]?.status, after.roles[0]?.cells]).toEqual(['declined', []]);
  }),
);

it.effect('refuses a Decline while the tenant release handoff cannot be proven complete', () =>
  Effect.gen(function* incompleteDecline() {
    yield* TestClock.setTime(instant(6).getTime());
    // The Role pins a release the history no longer holds, so nothing proves what the tenant is owed.
    const release = snapshot([entry({ key: KEY })], 5);
    const { calls, commands } = harness({ history: [release], release });
    expect((yield* Effect.flip(commands.decline(scope, declineInput(release.id)))).code).toBe(
      'access_changes_command_unavailable',
    );
    expect(calls).toEqual([]);
  }),
);

it.effect(
  'keeps an item only the unchanged Full access role held out of every batch and names it unchangeable nowhere',
  () =>
    Effect.gen(function* followedOnly() {
      yield* TestClock.setTime(instant(6).getTime());
      const base = roleState({ cells: [cell(KEY)] });
      const following = {
        ...base,
        revision: { ...base.revision, provenance: 'template' as const, templateKey: FULL_ACCESS_ROLE_TEMPLATE_KEY },
      };
      const { commands } = harness({ roles: [following] });
      const [listed] = (yield* commands.read(scope)).items;
      expect([listed?.suggestedRoleIds, listed?.batchEligible, listed?.unchangeableRoleIds]).toEqual([[], false, []]);
      // The harness Tenant installs no module, so the view claims no automatic effect.
      expect([listed?.automaticRoleIds, listed?.automaticPendingRoleIds]).toEqual([[], []]);
    }),
);

it.effect('names the Roles a new capability cannot change and keeps the item out of a batch', () =>
  Effect.gen(function* unchangeableRoles() {
    yield* TestClock.setTime(instant(6).getTime());
    const { commands } = harness({
      items: [changeItem({ capabilityKey: KEY, suggestedRoleIds: [ROLE, OTHER_ROLE] })],
      revisions: [roleState({ cells: [cell(KEY)] }).revision],
      roles: [roleState({}), roleState({ revisionId: fixedId(71), roleId: OTHER_ROLE })],
    });
    const [listed] = (yield* commands.read(scope)).items;
    expect([listed?.unchangeableRoleIds, listed?.batchEligible]).toEqual([[ROLE], false]);
  }),
);

it.effect('declines an equivalent backlog item and binds its replay to the reviewed release', () =>
  Effect.gen(function* equivalentDecline() {
    yield* TestClock.setTime(instant(6).getTime());
    const release = snapshot([entry({ group: 'elsewhere', key: KEY })], 5);
    const { commands } = harness({ history: [RELEASE, release], release });
    const receipt = yield* commands.decline(scope, declineInput(release.id));
    expect(receipt.catalogSnapshotId).toBe(release.id);
    expect(yield* commands.decline(scope, declineInput(release.id))).toEqual(receipt);
    expect((yield* Effect.flip(commands.decline(scope, declineInput(RELEASE.id)))).code).toBe(
      'access_changes_command_conflict',
    );
  }),
);

/* F10: an offer a later release superseded is listed as it was offered, and says so. */
it.effect('lists the original offer of an addition that a later release removed', () =>
  Effect.gen(function* supersededOffer() {
    yield* TestClock.setTime(instant(6).getTime());
    const offered = { ...snapshot([entry({ key: KEY })]), id: RELEASE.id };
    const removed = snapshot([], 3);
    for (const held of [[], [cell(KEY)]]) {
      const { commands } = harness({
        history: [snapshot([], 2), offered, removed],
        release: removed,
        roles: [roleState({ cells: held })],
      });
      const [listed] = (yield* commands.read(scope)).items;
      expect(listed?.removedCells).toEqual([]);
      expect(listed?.addedCells).toEqual(held.length === 0 ? [{ cell: cell(KEY), roleId: ROLE }] : []);
      expect(listed?.entry?.key).toBe(KEY);
      expect(listed?.declaration.after?.key).toBe(KEY);
      expect(listed?.batchEligible).toBe(false);
      expect(listed?.supersededByCatalogSnapshotId).toBe(removed.id);
    }
  }),
);

it.effect('keeps an unchanged older offer usable and unmarked', () =>
  Effect.gen(function* equivalentOffer() {
    yield* TestClock.setTime(instant(6).getTime());
    const release = snapshot([entry({ group: 'elsewhere', key: KEY })], 5);
    const { commands } = harness({ history: [RELEASE, release], release });
    const [listed] = (yield* commands.read(scope)).items;
    expect(listed?.supersededByCatalogSnapshotId).toBeUndefined();
    expect(listed?.addedCells).toHaveLength(1);
  }),
);

/*
 * F3: a decision the previous release committed carries colon-joined identities and no receipt. These
 * two constants are that release's persisted format, so they are spelled out rather than imported.
 */
const previousBatchId = (command: 'adopt' | 'decline', key: string): string =>
  stableUuid(['ontos.access.changes.batch', TENANT, command, key].join(':'));

const previousDecision = (command: 'adopt' | 'decline', key: string, roleRevisionIds: readonly string[] = []) => {
  const batchId = previousBatchId(command, key);
  return decisionFixture({
    batchId,
    decision: command,
    id: stableUuid(['ontos.access.changes.decision', batchId, ITEM_ID].join(':')),
    itemId: ITEM_ID,
    roleRevisionIds,
  });
};

const previousAdoption = () => {
  const written = roleRevision({ cells: [cell(KEY)], id: fixedId(41), revision: 2, roleId: ROLE });
  return {
    decisions: [previousDecision('adopt', 'adopt-1', [written.id])],
    items: [changeItem({ capabilityKey: KEY, status: 'adopted' })],
    revisions: [roleState({}).revision, written],
    roles: [{ revision: written, role: roleState({}).role }],
  };
};

it.effect('reconciles a previous release adoption after upgrade without writing again', () =>
  Effect.gen(function* previousReleaseAdoption() {
    yield* TestClock.setTime(instant(6).getTime());
    const { calls, commands, faults } = harness(previousAdoption());
    faults.remaining = 1;
    const request = adoptInput('a'.repeat(64));
    expect((yield* Effect.flip(commands.adopt(scope, request))).code).toBe(
      'access_changes_command_saved_projection_pending',
    );
    const recovered = yield* commands.adopt(scope, request);
    expect(recovered.decisionIds).toEqual([previousDecision('adopt', 'adopt-1').id]);
    expect(recovered.catalogSnapshotId).toBe(CATALOG);
    expect(recovered.recovery).toEqual({ recordedBy: 'previous_release', unproven: ['request_payload'] });
    expect(calls).toEqual(['reconcile', 'reconcile']);
  }),
);

it.effect('refuses a previous release replay that the recorded facts disprove', () =>
  Effect.gen(function* disprovedReplay() {
    yield* TestClock.setTime(instant(6).getTime());
    const { calls, commands } = harness(previousAdoption());
    const request = adoptInput('a'.repeat(64));
    const disproved = [
      { ...request, catalogSnapshotId: snapshot([], 8).id },
      { ...request, roleChoices: [{ itemId: ITEM_ID, roleIds: [OTHER_ROLE] }] },
      {
        ...request,
        roleChoices: [{ itemId: ITEM_ID, modes: ['approve'] as const, roleIds: [ROLE], selector: 'all' as const }],
      },
      { ...request, itemIds: [fixedId(71)] },
    ];
    for (const input of disproved) {
      expect((yield* Effect.flip(commands.adopt(scope, input))).code).toBe('access_changes_command_conflict');
    }
    expect(calls).toEqual([]);
  }),
);

it.effect('reports that a previous release Decline cannot prove its release', () =>
  Effect.gen(function* previousReleaseDecline() {
    yield* TestClock.setTime(instant(6).getTime());
    const { calls, commands } = harness({
      decisions: [previousDecision('decline', 'decline-1')],
      items: [changeItem({ capabilityKey: KEY, status: 'declined' })],
    });
    const recovered = yield* commands.decline(scope, declineInput(RELEASE.id));
    expect(recovered.recovery).toEqual({
      recordedBy: 'previous_release',
      unproven: ['request_payload', 'catalog_release'],
    });
    expect(calls).toEqual(['reconcile']);
  }),
);
