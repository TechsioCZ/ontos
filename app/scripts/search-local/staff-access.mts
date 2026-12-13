import { Effect } from 'effect';

import {
  AccessPageSchema,
  AssignAccessRolePayloadSchema,
  AccessRoleEditPayloadSchema,
  CreateAccessRolePayloadSchema,
  RevokeAccessAssignmentPayloadSchema,
} from '../../apps/shell-super-app/shared/access-admin-api.ts';
import { describeFailure, ownerRefused, stepFailed } from './outcomes.mts';
import { decodePayload } from './session.mts';
import type { StaffSession } from './session.mts';

/*
 * The run role of a capacity or harness run, through the Shell's access administration: one role over exactly the
 * reads a predicate admits, assigned to one person, and revoked again to clean up. (The local harness's own staff
 * provisioning lives with the Local Tenant on main; the demo trunk keeps only what the DEV capacity seeding uses.)
 */

const PHASE = 'access';
const SHELL = 'shell-super-app';

const idempotency = (runId: string, step: string) => ({
  'idempotency-key': `search-local:${runId}:${step}`.slice(0, 200),
});

const shellFailure =
  (step: string) =>
  <Failure,>(failure: Failure) =>
    ownerRefused(PHASE, step, SHELL, describeFailure(failure));

const peopleRevision = (owner: StaffSession, step: string) =>
  Effect.gen(function* revision() {
    const page = yield* decodePayload(PHASE, step, SHELL, AccessPageSchema, { limit: 100 });
    return yield* owner.client.accessAdminPeople
      .listAccessPeopleOptions({ payload: page })
      .pipe(Effect.mapError(shellFailure(step)));
  });

/**
 * Creates a tenant-wide run role over every governed read of the current catalog snapshot that `admits` keeps (all of
 * them by default) and assigns it to one person through access administration; answers the assignment incarnation for
 * its revocation.
 */
export const grantRunRole = (
  owner: StaffSession,
  runId: string,
  step: string,
  principalId: string,
  admits: (capabilityKey: string) => boolean = () => true,
) =>
  Effect.gen(function* grant() {
    const page = yield* decodePayload(PHASE, step, SHELL, AccessPageSchema, { limit: 100 });
    const templates = yield* owner.client.accessAdminRoles
      .listAccessRoleTemplates({ payload: page })
      .pipe(Effect.mapError(shellFailure(step)));
    const cells = templates.entries.flatMap(({ capabilityKey, kind, modes, selectors }) =>
      kind === 'read' && modes.includes('run') && selectors.includes('all') && admits(capabilityKey)
        ? [{ capabilityKey, mode: 'run', selector: { _tag: 'all' } }]
        : [],
    );
    const template = templates.templates.find(({ source }) => source === 'blank') ?? templates.templates.at(0);
    if (cells.length === 0 || template === undefined) {
      return yield* stepFailed(PHASE, step, 'governed reads and a role template', 'none in the catalog');
    }
    // A role is created empty; its cells arrive through the editor's preview and save, which confirms each
    // dangerous effect the preview names.
    const rolePayload = yield* decodePayload(PHASE, step, SHELL, CreateAccessRolePayloadSchema, {
      catalogSnapshotId: templates.catalogSnapshotId,
      cells: [],
      name: `Vyhledávání ${runId.slice(0, 8)}`,
      scope: { kind: 'tenant' },
      templateKey: template.templateKey,
    });
    const empty = yield* owner.client.accessAdminRoles
      .createAccessRole({ headers: idempotency(runId, `${step} role`), payload: rolePayload })
      .pipe(Effect.mapError(shellFailure(step)));
    const edit = yield* decodePayload(PHASE, step, SHELL, AccessRoleEditPayloadSchema, {
      catalogSnapshotId: templates.catalogSnapshotId,
      cells,
      expectedRoleRevisionId: empty.revisionId,
      roleId: empty.id,
    });
    const preview = yield* owner.client.accessAdminRoles
      .previewAccessRoleEdit({ payload: edit })
      .pipe(Effect.mapError(shellFailure(step)));
    const saved = yield* owner.client.accessAdminRoles
      .saveAccessRoleEdit({
        headers: idempotency(runId, `${step} role cells`),
        payload: {
          ...edit,
          confirmedEffects: preview.dangerous.map(({ effect, slot }) => ({ effect, slot })),
          previewToken: preview.previewToken,
        },
      })
      .pipe(Effect.mapError(shellFailure(step)));
    const created = saved.role;
    const options = yield* peopleRevision(owner, step);
    const payload = yield* decodePayload(PHASE, step, SHELL, AssignAccessRolePayloadSchema, {
      expectedRevision: options.revision,
      expectedRoleRevisionId: created.revisionId,
      principalId,
      roleId: created.id,
      scope: { kind: 'tenant' },
    });
    const assigned = yield* owner.client.accessAdminPeople
      .assignAccessRole({ headers: idempotency(runId, `${step} assign`), payload })
      .pipe(Effect.mapError(shellFailure(step)));
    if (assigned.assignment === undefined) {
      return yield* stepFailed(PHASE, step, 'an assignment', 'no assignment in the answer');
    }
    return assigned.assignment.incarnationId;
  });

/** Revokes one assignment through access administration; the next search of that person must already lack it. */
export const revokeAssignment = (owner: StaffSession, runId: string, step: string, incarnationId: string) =>
  Effect.gen(function* revoke() {
    const options = yield* peopleRevision(owner, step);
    const payload = yield* decodePayload(PHASE, step, SHELL, RevokeAccessAssignmentPayloadSchema, {
      expectedRevision: options.revision,
      incarnationId,
      reason: `Local search harness revocation check ${runId}`,
    });
    return yield* owner.client.accessAdminPeople
      .revokeAccessAssignment({ headers: idempotency(runId, step), payload })
      .pipe(Effect.mapError(shellFailure(step)));
  });
