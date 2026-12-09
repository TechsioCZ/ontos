import { Effect, FileSystem, Option, Schema } from 'effect';
import type { HttpClient } from 'effect/http';

import {
  AccessPageSchema,
  AssignAccessRolePayloadSchema,
  CreateAccessRolePayloadSchema,
  RevokeAccessAssignmentPayloadSchema,
  SetAccessTeamMembershipPayloadSchema,
} from '../../apps/shell-super-app/shared/access-admin-api.ts';
import { LegalEntityIdSchema } from '../../packages/core-runtime/src/access/ids.ts';
import { missingCapability } from './capabilities.mts';
import { capabilityMissing, describeFailure, ownerRefused, passed, stepFailed } from './outcomes.mts';
import { record, runStep } from './recorder.mts';
import type { Recorder } from './recorder.mts';
import { decodePayload, signIn } from './session.mts';
import type { StaffSession } from './session.mts';

/*
 * The staff people of a run and their access, set up through the Shell's access administration exactly as an
 * administrator would: one role per scope shape (tenant-wide, one company, the person's team), each holding every
 * governed read of the pinned catalog with the selector of its shape, assigned to one staff account each. A fourth
 * account holds nothing and must see nothing. The accounts themselves come from --staff-accounts until Core publishes
 * a development entrypoint that creates staff people (capability `staffUserProvisioning`).
 */

const PHASE = 'access';
const SHELL = 'shell-super-app';

export const STAFF_ROLE_KEYS = ['tenant', 'company', 'team', 'none'] as const;
export type StaffRoleKey = (typeof STAFF_ROLE_KEYS)[number];

const StaffAccountsFileSchema = Schema.Struct({
  accounts: Schema.Array(
    Schema.Struct({
      email: Schema.String.check(Schema.isMinLength(3)),
      legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
      password: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(8))),
      role: Schema.Literals(STAFF_ROLE_KEYS),
    }),
  ),
});
export type StaffAccountsFile = typeof StaffAccountsFileSchema.Type;

export const readStaffAccounts = (path: string) =>
  Effect.gen(function* readAccounts() {
    const fileSystem = yield* FileSystem.FileSystem;
    const source = yield* fileSystem
      .readFileString(path)
      .pipe(Effect.mapError(() => stepFailed(PHASE, 'staff accounts', `a readable ${path}`, 'unreadable')));
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StaffAccountsFileSchema))(source).pipe(
      Effect.mapError((error) => stepFailed(PHASE, 'staff accounts', 'the staff accounts schema', error.message)),
    );
  });

export interface StaffMember {
  readonly assignment: Option.Option<string>;
  readonly role: StaffRoleKey;
  readonly session: StaffSession;
}

export interface StaffAccess {
  readonly members: readonly StaffMember[];
  readonly teamReady: boolean;
}

const idempotency = (runId: string, step: string) => ({
  'idempotency-key': `search-local:${runId}:${step}`.slice(0, 200),
});

const shellFailure =
  (step: string) =>
  <Failure,>(failure: Failure) =>
    ownerRefused(PHASE, step, SHELL, describeFailure(failure));

/** Creates the role of one scope shape over every governed read of the current catalog snapshot. */
const createSearchRole = (
  owner: StaffSession,
  runId: string,
  role: Exclude<StaffRoleKey, 'none'>,
  legalEntityId: string,
) =>
  Effect.gen(function* createRole() {
    const step = `role ${role}`;
    const page = yield* decodePayload(PHASE, step, SHELL, AccessPageSchema, { limit: 100 });
    const templates = yield* owner.client.accessAdminRoles
      .listAccessRoleTemplates({ payload: page })
      .pipe(Effect.mapError(shellFailure(step)));
    const selector = role === 'team' ? 'team' : 'all';
    const cells = templates.entries.flatMap(({ capabilityKey, kind, modes, selectors }) =>
      kind === 'read' && modes.includes('run') && selectors.includes(selector)
        ? [{ capabilityKey, mode: 'run', selector: { _tag: selector } }]
        : [],
    );
    if (cells.length === 0) {
      return yield* stepFailed(PHASE, step, `governed reads with the ${selector} selector`, 'none in the catalog');
    }
    const template = templates.templates.find(({ source }) => source === 'blank') ?? templates.templates.at(0);
    if (template === undefined) {
      return yield* stepFailed(PHASE, step, 'a role template', 'none');
    }
    const payload = yield* decodePayload(PHASE, step, SHELL, CreateAccessRolePayloadSchema, {
      catalogSnapshotId: templates.catalogSnapshotId,
      cells,
      name: `Vyhledávání ${role} ${runId.slice(0, 8)}`,
      scope: role === 'company' ? { kind: 'company', legalEntityId } : { kind: 'tenant' },
      templateKey: template.templateKey,
    });
    return yield* owner.client.accessAdminRoles
      .createAccessRole({ headers: idempotency(runId, step), payload })
      .pipe(Effect.mapError(shellFailure(step)));
  });

const peopleRevision = (owner: StaffSession, step: string) =>
  Effect.gen(function* revision() {
    const page = yield* decodePayload(PHASE, step, SHELL, AccessPageSchema, { limit: 100 });
    return yield* owner.client.accessAdminPeople
      .listAccessPeopleOptions({ payload: page })
      .pipe(Effect.mapError(shellFailure(step)));
  });

interface ProvisionInput {
  readonly accounts: Option.Option<StaffAccountsFile>;
  readonly legalEntityId: string;
  readonly owner: StaffSession;
  readonly runId: string;
  readonly shellOrigin: string;
}

type StaffAccount = StaffAccountsFile['accounts'][number];

/** Joins the person to the first access Team of the Tenant; no Team is the missing capability `teamCreation`. */
const joinTeam = (input: ProvisionInput, step: string, principalId: string) =>
  Effect.gen(function* join() {
    const options = yield* peopleRevision(input.owner, step);
    const team = options.teams.at(0);
    if (team === undefined) {
      const { capability, owner: capabilityOwner } = missingCapability('teamCreation');
      return yield* capabilityMissing(PHASE, step, capabilityOwner, capability);
    }
    const membership = yield* decodePayload(PHASE, step, SHELL, SetAccessTeamMembershipPayloadSchema, {
      action: 'join',
      expectedRevision: options.revision,
      principalId,
      teamId: team.teamId,
    });
    return yield* input.owner.client.accessAdminPeople
      .setAccessTeamMembership({ headers: idempotency(input.runId, step), payload: membership })
      .pipe(Effect.mapError(shellFailure(step)));
  });

/** Creates the role of the account's shape and assigns it; answers the assignment incarnation for revocation. */
const assignRole = (input: ProvisionInput, role: Exclude<StaffRoleKey, 'none'>, session: StaffSession) =>
  Effect.gen(function* assign() {
    const step = `staff ${role} assignment`;
    const created = yield* createSearchRole(input.owner, input.runId, role, input.legalEntityId);
    if (role === 'team') {
      yield* joinTeam(input, `staff ${role} team`, session.principalId);
    }
    const options = yield* peopleRevision(input.owner, step);
    const payload = yield* decodePayload(PHASE, step, SHELL, AssignAccessRolePayloadSchema, {
      expectedRevision: options.revision,
      expectedRoleRevisionId: created.revisionId,
      principalId: session.principalId,
      roleId: created.id,
      scope: created.scope === 'company' ? { kind: 'company', legalEntityId: input.legalEntityId } : { kind: 'tenant' },
    });
    const assigned = yield* input.owner.client.accessAdminPeople
      .assignAccessRole({ headers: idempotency(input.runId, step), payload })
      .pipe(Effect.mapError(shellFailure(step)));
    if (assigned.assignment === undefined) {
      return yield* stepFailed(PHASE, step, 'an assignment', 'no assignment in the answer');
    }
    return assigned.assignment.incarnationId;
  });

/** Signs one account in and gives it the role of its shape; `none` keeps no role. */
const provisionAccount = (input: ProvisionInput, account: StaffAccount) =>
  Effect.gen(function* provisionOne() {
    const signedIn = yield* runStep(signIn(PHASE, input.shellOrigin, account), (session) =>
      passed(PHASE, `staff ${account.role}`, session.principalId),
    );
    return yield* Option.match(signedIn, {
      onNone: () => Effect.succeed(Option.none<StaffMember>()),
      onSome: (session) => {
        const { role } = account;
        if (role === 'none') {
          return Effect.succeed(Option.some<StaffMember>({ assignment: Option.none(), role, session }));
        }
        return runStep(assignRole(input, role, session), (incarnationId) =>
          passed(PHASE, `staff ${role} assignment`, incarnationId),
        ).pipe(Effect.map((assignment) => Option.some<StaffMember>({ assignment, role, session })));
      },
    });
  });

export const provisionStaffAccess = (
  input: ProvisionInput,
): Effect.Effect<StaffAccess, never, HttpClient.HttpClient | Recorder> =>
  Effect.gen(function* provision() {
    if (Option.isNone(input.accounts)) {
      const { capability, owner: capabilityOwner } = missingCapability('staffUserProvisioning');
      yield* record(capabilityMissing(PHASE, 'staff people', capabilityOwner, capability).outcome);
      return { members: [], teamReady: false };
    }
    const provisioned = yield* Effect.forEach(
      input.accounts.value.accounts,
      (account) => provisionAccount(input, account),
      {
        concurrency: 1,
      },
    );
    const members = provisioned.flatMap((member) => Option.toArray(member));
    // The team role's membership was written in its assignment step; an assigned team member proves the Team exists.
    const teamReady = members.some(({ assignment, role }) => role === 'team' && Option.isSome(assignment));
    return { members, teamReady };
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
