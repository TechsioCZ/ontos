import { Effect, Option } from 'effect';
import type { HttpClient } from 'effect/http';
import type { Redacted } from 'effect';

import {
  AccessPageSchema,
  AssignAccessRolePayloadSchema,
  AccessRoleEditPayloadSchema,
  CreateAccessRolePayloadSchema,
  RevokeAccessAssignmentPayloadSchema,
} from '../../apps/shell-super-app/shared/access-admin-api.ts';
import {
  LOCAL_DEVELOPMENT_CONTEXT,
  LOCAL_DEVELOPMENT_SECOND_LEGAL_ENTITY,
  LOCAL_DEVELOPMENT_STAFF_ACCOUNTS,
} from '../initialize-local-development.mts';
import type { LocalDevelopmentStaffAccount } from '../initialize-local-development.mts';
import { describeFailure, ownerRefused, passed, stepFailed } from './outcomes.mts';
import { runStep } from './recorder.mts';
import type { Recorder } from './recorder.mts';
import { decodePayload, signIn } from './session.mts';
import type { StaffSession } from './session.mts';

/*
 * The staff people of a run are the local staff accounts `local:initialize` provisions in the Local Tenant beside
 * its owner: `tenant` (tenant-wide "Plný přístup"), `company` (the Local Legal Entity only, no access to the second
 * company) and `none` (the Shell's own reads only, no list read of any search contributor). The harness signs each
 * in as the browser does and proves the company boundary at sign-in. The one access change a run makes is through
 * the Shell's access administration: a run role assigned to `none` and revoked again, so the revocation check
 * leaves the local accounts as `local:initialize` defines them.
 */

const PHASE = 'access';
const SHELL = 'shell-super-app';

export type StaffRoleKey = LocalDevelopmentStaffAccount['access'];
export const STAFF_ROLE_KEYS: readonly StaffRoleKey[] = LOCAL_DEVELOPMENT_STAFF_ACCOUNTS.map(({ access }) => access);

export interface StaffMember {
  readonly role: StaffRoleKey;
  readonly session: StaffSession;
}

const idempotency = (runId: string, step: string) => ({
  'idempotency-key': `search-local:${runId}:${step}`.slice(0, 200),
});

const shellFailure =
  (step: string) =>
  <Failure,>(failure: Failure) =>
    ownerRefused(PHASE, step, SHELL, describeFailure(failure));

interface ProvisionInput {
  readonly password: Redacted.Redacted;
  readonly shellOrigin: string;
}

/** The company each account works in: the Local Legal Entity, selected after sign-in. */
const credentialsOf = (input: ProvisionInput, account: LocalDevelopmentStaffAccount, legalEntityId: string) => ({
  email: account.email,
  legalEntityId,
  password: input.password,
});

/** Signs every local staff account in, in the Local Legal Entity. */
export const signInStaff = (
  input: ProvisionInput,
): Effect.Effect<readonly StaffMember[], never, HttpClient.HttpClient | Recorder> =>
  Effect.forEach(
    LOCAL_DEVELOPMENT_STAFF_ACCOUNTS,
    (account) =>
      runStep(
        signIn(PHASE, input.shellOrigin, credentialsOf(input, account, LOCAL_DEVELOPMENT_CONTEXT.legalEntityId)),
        (session) => passed(PHASE, `staff ${account.access} signs in`, session.principalId),
      ).pipe(Effect.map(Option.map((session): StaffMember => ({ role: account.access, session })))),
    { concurrency: 1 },
  ).pipe(Effect.map((members) => members.flatMap((member) => Option.toArray(member))));

/** Whether each account may select the second company: the tenant-wide person may, the company person may not. */
export const secondCompanyChecks = (input: ProvisionInput) =>
  Effect.forEach(
    LOCAL_DEVELOPMENT_STAFF_ACCOUNTS.filter(({ access }) => access !== 'none'),
    (account) => {
      const step = `staff ${account.access} ${account.access === 'tenant' ? 'selects' : 'cannot select'} the second company`;
      const selected = signIn(
        PHASE,
        input.shellOrigin,
        credentialsOf(input, account, LOCAL_DEVELOPMENT_SECOND_LEGAL_ENTITY.legalEntityId),
      );
      return runStep(
        account.access === 'tenant'
          ? selected.pipe(Effect.as(LOCAL_DEVELOPMENT_SECOND_LEGAL_ENTITY.legalName))
          : selected.pipe(
              Effect.matchEffect({
                onFailure: () => Effect.succeed('refused'),
                onSuccess: () => Effect.fail(stepFailed(PHASE, step, 'refused', 'selected')),
              }),
            ),
        (detail) => passed(PHASE, step, detail),
      );
    },
    { concurrency: 1, discard: true },
  );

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
