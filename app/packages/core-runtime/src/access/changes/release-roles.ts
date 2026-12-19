import { Result, Schema } from 'effect';

import { FULL_ACCESS_ROLE_TEMPLATE_KEY, compileFullAccessRole } from '../bootstrap/full-access-role.ts';
import { stableUuid } from '../catalog/stable-id.ts';
import type { TenantProjectionIntent } from '../compiler/intent.ts';
import type { RoleId } from '../ids.ts';
import type { AccessChangeItem, CatalogSnapshot, Cell } from '../model.ts';
import { retiredKeysOf } from '../model.ts';
import { RoleCellEditSchema, cellContentKey, planRoleCellEdit } from './role-edits.ts';
import type { RoleCellEdit, RoleWithRevision } from './role-edits.ts';

/**
 * Whether a role still is the Tenant-wide full-access template, unchanged by any person. The database holds the release
 * actor to the same rule (`core.require_role_revision_author`).
 */
export const followsFullAccess = (role: RoleWithRevision): boolean =>
  role.role.legalEntityId === undefined &&
  role.revision.provenance === 'template' &&
  role.revision.templateKey === FULL_ACCESS_ROLE_TEMPLATE_KEY;

interface ReleaseRevision {
  readonly catalogSnapshotId: CatalogSnapshot['id'];
  readonly edit: RoleCellEdit;
}

/** The cells an unchanged Full access role holds once the release step followed `release`: the template over the Tenant's installed modules. */
export const followedFullAccessCells = (
  release: CatalogSnapshot,
  intent: TenantProjectionIntent,
): Result.Result<readonly Cell[], string> => {
  const installed = new Set(
    intent.scopes.flatMap(({ installations }) => installations.map(({ moduleKey }) => moduleKey)),
  );
  const compiled = compileFullAccessRole({
    ...release,
    entries: release.entries.filter(({ moduleKey }) => installed.has(moduleKey)),
  });
  return Result.isFailure(compiled)
    ? Result.fail(compiled.failure.map(({ reason }) => reason).join('; '))
    : Result.succeed(compiled.success.cells);
};

/** Which unchanged Full access roles a Novinky item's change reaches through the release step, split by whether it already applied it. */
export interface ReleaseFollowOfItem {
  readonly automaticPendingRoleIds: readonly RoleId[];
  readonly automaticRoleIds: readonly RoleId[];
}

/**
 * Read from the role's cells, never from its pin: a follow that adds nothing writes no revision, and a module activated
 * after the follow is missing until the next access release step. A removal is never claimed: the release step drops only retired keys,
 * and a retired key never becomes a removed item. A module the Tenant has not installed is never claimed.
 */
export const releaseFollowOf = (
  item: Pick<AccessChangeItem, 'capabilityKey' | 'kind'>,
  followedCells: readonly Cell[],
  roles: readonly RoleWithRevision[],
): ReleaseFollowOfItem => {
  if (item.kind === 'removed') {
    return { automaticPendingRoleIds: [], automaticRoleIds: [] };
  }
  const template = followedCells.filter(({ capabilityKey }) => capabilityKey === item.capabilityKey);
  const reached = roles.filter((role) => followsFullAccess(role) && template.length > 0);
  const applied = (role: RoleWithRevision): boolean => {
    const held = new Set(role.revision.cells.map(cellContentKey));
    return template.every((cell) => held.has(cellContentKey(cell)));
  };
  return {
    automaticPendingRoleIds: reached.flatMap((role) => (applied(role) ? [] : [role.role.id])),
    automaticRoleIds: reached.flatMap((role) => (applied(role) ? [role.role.id] : [])),
  };
};

/** Preflight and the release actor must agree on cells, revision identities and catalog pins. */
export const planReleaseRoles = (
  release: CatalogSnapshot,
  roles: readonly RoleWithRevision[],
  intent: TenantProjectionIntent,
): Result.Result<
  { readonly follows: readonly ReleaseRevision[]; readonly retirements: readonly ReleaseRevision[] },
  string
> => {
  const compiled = followedFullAccessCells(release, intent);
  if (Result.isFailure(compiled)) {
    return Result.fail(compiled.failure);
  }
  const retired = retiredKeysOf(release);
  const follows: ReleaseRevision[] = [];
  const retirements: ReleaseRevision[] = [];
  for (const role of roles) {
    const followsTemplate = followsFullAccess(role);
    const kind = followsTemplate ? 'full-access' : 'retirement';
    const target = stableUuid(
      `ontos.access.release.${kind}:${intent.tenantId}:${role.role.id}:${role.revision.id}:${release.id}`,
    );
    const removed = role.revision.cells.filter(({ capabilityKey }) => retired.has(capabilityKey));
    const draft = planRoleCellEdit(role, followsTemplate ? compiled.success : [], removed, target);
    if (draft === undefined) {
      continue;
    }
    const decoded = Schema.decodeUnknownResult(RoleCellEditSchema)(draft);
    if (Result.isFailure(decoded)) {
      return Result.fail(decoded.failure.message);
    }
    if (followsTemplate) {
      follows.push({ catalogSnapshotId: release.id, edit: decoded.success });
    } else {
      retirements.push({ catalogSnapshotId: role.revision.catalogSnapshotId, edit: decoded.success });
    }
  }
  return Result.succeed({ follows, retirements });
};
