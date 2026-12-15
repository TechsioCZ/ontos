import { Context, Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { makeAccessChangesCommands } from '../../src/access/changes/commands.ts';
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
  changeItem,
  cell,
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
  readonly history?: readonly (typeof RELEASE)[];
  readonly items?: AccessChangesState['items'];
  readonly release?: typeof RELEASE;
  readonly roles?: AccessChangesState['roles'];
}

const memoryStore = (calls: string[], scenario: Scenario): AccessChangesStoreService => {
  const roles = scenario.roles ?? [roleState({})];
  let state: AccessChangesState = {
    decisions: [],
    items: scenario.items ?? [changeItem({ capabilityKey: KEY })],
    revisions: roles.map(({ revision }) => revision),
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
        receipts.set(batchId, {
          catalogSnapshotId,
          decisionIds: plan.decisions.map(({ id }) => id),
          skipped: plan.skipped ?? [],
        });
      }
      state = { ...applied(state, plan), acceptedSlots, receipts };
      calls.push('store:record');
    });
  return {
    loadPublishedCatalog: () => Effect.sync(() => Option.some(scenario.release ?? RELEASE)),
    loadReleaseHistory: () => Effect.succeed(scenario.history ?? [scenario.release ?? RELEASE]),
    loadTenantChanges: () => Effect.sync(() => state),
    publishCatalog: unused,
    recordAdoption: ({ catalogSnapshotId, plan }) => record(plan, catalogSnapshotId),
    recordChangeItems: unused,
    recordDecline: ({ catalogSnapshotId, plan }) => record({ ...plan, roleEdits: [] }, catalogSnapshotId),
    recordRole: unused,
    recordRoleRevision: unused,
    recordUndo: ({ catalogSnapshotId, plan }) => record(plan, catalogSnapshotId),
  };
};

/** A projection writer that fails its next reconciles on demand, as an unreachable engine would. */
const flakyProjection = (
  calls: string[],
  faults: { remaining: number; verified: boolean },
): AccessProjectionWriterService => ({
  reconcileTenant: () =>
    Effect.suspend(() => {
      calls.push('reconcile');
      if (faults.remaining > 0) {
        faults.remaining -= 1;
        return Effect.fail(projectionWriteRefusal('access_projection_write_unavailable', 'engine unreachable'));
      }
      return Effect.succeed({ ...projected, verified: faults.verified });
    }),
});

const harness = (scenario: Scenario = {}) => {
  const calls: string[] = [];
  const faults = { remaining: 0, verified: true };
  const memberships: AccessMembershipStoreService = {
    loadTenantMemberships: () => Effect.succeed([membership]),
    recordMembership: unused,
    recordMemberships: unused,
    setMembershipStatus: unused,
  };
  const loader: TenantIntentLoaderService = {
    loadAuthorityCells: unused,
    loadAuthorityCellsMany: unused,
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
    expect(failed.code).toBe('access_changes_command_unavailable');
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
    expect(failed.code).toBe('access_changes_command_unavailable');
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
    const decline = yield* commands.decline(scope, { idempotencyKey: 'decline', itemIds: [ITEM_ID] });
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
