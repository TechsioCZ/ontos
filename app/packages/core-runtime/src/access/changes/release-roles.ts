import { Result, Schema } from 'effect';

import { FULL_ACCESS_ROLE_TEMPLATE_KEY, compileFullAccessRole } from '../bootstrap/full-access-role.ts';
import { stableUuid } from '../catalog/stable-id.ts';
import type { TenantProjectionIntent } from '../compiler/intent.ts';
import type { CatalogSnapshot } from '../model.ts';
import { retiredKeysOf } from '../model.ts';
import { RoleCellEditSchema, planRoleCellEdit } from './role-edits.ts';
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

/** Preflight and the release actor must agree on cells, revision identities and catalog pins. */
export const planReleaseRoles = (
  release: CatalogSnapshot,
  roles: readonly RoleWithRevision[],
  intent: TenantProjectionIntent,
): Result.Result<
  { readonly follows: readonly ReleaseRevision[]; readonly retirements: readonly ReleaseRevision[] },
  string
> => {
  const installed = new Set(
    intent.scopes.flatMap(({ installations }) => installations.map(({ moduleKey }) => moduleKey)),
  );
  const compiled = compileFullAccessRole({
    ...release,
    entries: release.entries.filter(({ moduleKey }) => installed.has(moduleKey)),
  });
  if (Result.isFailure(compiled)) {
    return Result.fail(compiled.failure.map(({ reason }) => reason).join('; '));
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
    const draft = planRoleCellEdit(role, followsTemplate ? compiled.success.cells : [], removed, target);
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
