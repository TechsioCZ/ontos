import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Context, DateTime, Effect, Layer } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { compileFullAccessRole } from '../../../../../packages/core-runtime/src/access/bootstrap/full-access-role.ts';
import { AccessChangesCommands } from '../../../../../packages/core-runtime/src/access/changes/commands.ts';
import { AccessChangesStore } from '../../../../../packages/core-runtime/src/access/changes/persistence/store.ts';
import { findRole, planRoleCellEdit } from '../../../../../packages/core-runtime/src/access/changes/role-edits.ts';
import { writeRoleCreation } from '../../../../../packages/core-runtime/src/access/changes/role-revision.ts';
import {
  AssignmentIncarnationIdSchema,
  PrincipalIdSchema,
  RoleIdSchema,
  RoleRevisionIdSchema,
} from '../../../../../packages/core-runtime/src/access/ids.ts';
import { AccessPeopleCommands } from '../../../../../packages/core-runtime/src/access/lifecycle/people-service.ts';
import { followReleaseFullAccess } from '../../../../../packages/core-runtime/src/install/release-full-access.ts';
import type { OperationalScope } from '../../../../../packages/core-runtime/src/operations/context.ts';
import type { Caller } from '../../support/operator-http.fixture.ts';
import { seedTargets, storedState } from '../../support/operator-targets.fixture.ts';
import {
  LIST_TARGETS,
  REFUSED,
  askedBy,
  endTenantAssignment,
  existingTenants,
  fullAccessOf,
  itemsOf,
  newId,
  listed,
  updateInterval,
  revisionsOf,
  scopeOf,
} from '../../support/existing-tenant.spec.ts';
import type { Core } from '../../support/existing-tenant.spec.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * #1746, #2388: a Role a person changed, through the mounted routes of one D27 Read and one D27 change. It holds D27
 * only between an adoption and its undo, both Core's own commands, the ones the Novinky screen calls. The unchanged
 * template takes the other way of ADR-0030, in `existing-tenant-full-access.test.ts`.
 */

/**
 * Makes the Tenant's full-access Role an ordinary one. ADR-0030 (accepted 19 December 2026, #2249): the unchanged
 * template follows releases by itself and is never adopted into. The owner takes one approval cell out of it before the
 * release. This leaves a run cell for every original capability, so Core can suggest the role for Adoption.
 */
const customiseFullAccess = Effect.fnUntraced(function* customiseFullAccess(core: Core, scope: OperationalScope) {
  const store = Context.get(core, AccessChangesStore);
  const full = yield* fullAccessOf(core, scope);
  const { cells } = full.revision;
  const approval = cells.find(
    (cell) =>
      cell.mode === 'approve' &&
      cells.some((other) => other.capabilityKey === cell.capabilityKey && other.mode === 'run'),
  );
  const edit =
    approval === undefined
      ? undefined
      : planRoleCellEdit(full, [], [approval], RoleRevisionIdSchema.make(yield* newId));
  if (edit === undefined) {
    return yield* Effect.die(new Error('The tenant has no unchanged full-access Role with an approval cell'));
  }
  yield* store.recordRoleRevision({
    catalogSnapshotId: full.revision.catalogSnapshotId,
    decidedAt: yield* DateTime.nowAsDate,
    edit: { ...edit, targetRevisionId: RoleRevisionIdSchema.make(edit.targetRevisionId) },
    scope,
  });
  expect(edit.cells).not.toContainEqual(approval);
  return { editedCells: edit.cells, full };
}, Effect.orDie);

/** Leaves one person a new Role of the published release that holds the listing of targets alone, by the owner. */
const leaveListing = Effect.fnUntraced(function* leaveListing(core: Core, scope: OperationalScope, person: Caller) {
  const release = yield* Context.get(core, AccessChangesStore)
    .loadPublishedCatalog()
    .pipe(Effect.flatMap(Effect.fromOption));
  const { cells } = yield* Effect.fromResult(compileFullAccessRole(release));
  const created = yield* writeRoleCreation({
    catalogSnapshotId: release.id,
    cells: cells.filter(({ capabilityKey }) => capabilityKey === LIST_TARGETS),
    decidedAt: yield* DateTime.nowAsDate,
    name: 'Publication reader',
    scope,
    targetRevisionId: RoleRevisionIdSchema.make(yield* newId),
    targetRoleId: RoleIdSchema.make(yield* newId),
  }).pipe(Effect.provide(core));
  const people = Context.get(core, AccessPeopleCommands);
  const { tenantScopeId } = yield* people.read(scope);
  yield* people.assignRole(scope, {
    holder: { _tag: 'Principal', principalId: PrincipalIdSchema.make(person.principalId) },
    incarnationId: AssignmentIncarnationIdSchema.make(yield* newId),
    roleId: created.roleId,
    roleRevisionId: created.roleRevisionId,
    scopeId: tenantScopeId,
  });
}, Effect.orDie);

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

// The published composition and the gateway assertion are read against the real clock.
it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })(
  'a tenant that existed before D27 (#1746, #2388)',
  (suite) => {
    suite.effect(
      'is refused on the mounted D27 routes until its changed Role adopts them, and refused again after the undo',
      () =>
        Effect.scoped(
          Effect.gen(function* changedRoleAdopts() {
            const { core, mounted, other, publish, tenant } = yield* existingTenants();
            const scope = yield* scopeOf(tenant.owner);
            const { feed } = yield* seedTargets(mounted, tenant.owner);
            const seeded = yield* storedState(mounted, tenant.tenantId);
            const first = { expectedScheduleVersion: 1, intervalSeconds: 3600, targetId: feed };
            expect(yield* askedBy(mounted, tenant.owner, first)).toMatchObject(REFUSED);

            const { editedCells, full } = yield* customiseFullAccess(core, scope);
            yield* endTenantAssignment(core, scope, tenant.former, full);
            const catalogSnapshotId = yield* publish;
            expect(yield* askedBy(mounted, tenant.owner, first)).toMatchObject(REFUSED);
            expect(
              (yield* followReleaseFullAccess(catalogSnapshotId, [tenant.tenantId]).pipe(Effect.provide(core))).report,
            ).toEqual([{ followed: 0, retired: 0, tenantId: tenant.tenantId }]);
            expect(yield* askedBy(mounted, tenant.owner, first)).toMatchObject(REFUSED);

            yield* endTenantAssignment(core, scope, tenant.reader, full);
            yield* leaveListing(core, scope, tenant.reader);
            const readOnly = { change: REFUSED.change, list: listed(feed) };
            expect(yield* askedBy(mounted, tenant.reader, first)).toMatchObject(readOnly);
            expect(yield* storedState(mounted, tenant.tenantId)).toEqual(seeded);

            const roleId = full.role.id;
            const people = Context.get(core, AccessPeopleCommands);
            const edited = yield* people.read(scope);
            expect(findRole(edited.roles, roleId)?.revision.cells).toEqual(editedCells);
            const holders = edited.assignments.filter((entry) => entry.roleId === roleId && entry.status === 'active');
            const changes = Context.get(core, AccessChangesCommands);
            const { change, list } = yield* itemsOf(core, scope);
            expect([change.suggestedRoleIds, list.suggestedRoleIds]).toEqual([[roleId], [roleId]]);
            const decide = Effect.fnUntraced(function* decide(mode: 'adopt' | 'undo', id: string) {
              const itemIds = [id];
              const preview = yield* changes.preview(scope, { itemIds, mode });
              const receipt = yield* changes[mode](scope, {
                catalogSnapshotId,
                idempotencyKey: `${mode}-${id}`,
                itemIds,
                previewToken: preview.token,
              });
              expect(receipt.decisionIds).toHaveLength(1);
              return receipt.decisionIds[0];
            });

            const adoptedList = yield* decide('adopt', list.id);
            expect(yield* askedBy(mounted, tenant.owner, first)).toMatchObject(readOnly);
            expect(yield* storedState(mounted, tenant.tenantId)).toEqual(seeded);

            const adoptedChange = yield* decide('adopt', change.id);
            const ownerUpdate = yield* updateInterval(mounted, tenant.owner, first, seeded);
            const second = {
              expectedScheduleVersion: ownerUpdate.scheduleVersion,
              intervalSeconds: 7200,
              targetId: feed,
            };
            const colleagueUpdate = yield* updateInterval(mounted, tenant.colleague, second, ownerUpdate.stored);
            const next = { ...first, expectedScheduleVersion: colleagueUpdate.scheduleVersion };
            expect(yield* askedBy(mounted, tenant.reader, next)).toMatchObject(readOnly);
            for (const caller of [tenant.former, other.owner]) {
              expect(yield* askedBy(mounted, caller, next)).toMatchObject(REFUSED);
            }
            expect(yield* storedState(mounted, tenant.tenantId)).toEqual(colleagueUpdate.stored);

            yield* decide('undo', change.id);
            for (const caller of [tenant.owner, tenant.colleague]) {
              expect(yield* askedBy(mounted, caller, next)).toMatchObject(readOnly);
            }
            yield* decide('undo', list.id);
            for (const caller of [tenant.owner, tenant.colleague]) {
              expect(yield* askedBy(mounted, caller, next)).toMatchObject(REFUSED);
            }
            expect(yield* askedBy(mounted, tenant.reader, next)).toMatchObject(readOnly);
            expect(yield* storedState(mounted, tenant.tenantId)).toEqual(colleagueUpdate.stored);

            // Undo advances the same role and holders, preserving the customer's removal of an approval.
            const undone = yield* people.read(scope);
            const head = findRole(undone.roles, roleId)?.revision;
            expect(head?.cells).toEqual(editedCells);
            for (const holder of holders) {
              expect(undone.assignments).toContainEqual({ ...holder, roleRevisionId: head?.id });
            }
            const original = {
              author: tenant.owner.principalId,
              catalog: full.revision.catalogSnapshotId,
              provenance: 'template',
              revision: 1,
              template_key: 'full_access',
            };
            const custom = { ...original, provenance: 'customer_changed', revision: 2 };
            expect(yield* revisionsOf(mounted, full)).toEqual([
              original,
              custom,
              ...[3, 4, 5, 6].map((revision) => ({ ...custom, catalog: catalogSnapshotId, revision })),
            ]);
            const { decisions } = yield* itemsOf(core, scope);
            expect(decisions).toHaveLength(4);
            for (const [itemId, undoesDecisionId] of [
              [list.id, adoptedList],
              [change.id, adoptedChange],
            ]) {
              expect(decisions).toContainEqual(expect.objectContaining({ decision: 'undo', itemId, undoesDecisionId }));
            }
          }),
        ),
      { timeout: 180_000 },
    );
  },
);
