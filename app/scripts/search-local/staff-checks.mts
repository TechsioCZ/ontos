import { Effect, Option } from 'effect';

import { missingCapability } from './capabilities.mts';
import { blocked, capabilityMissing, passed, stepFailed } from './outcomes.mts';
import { record, runStep } from './recorder.mts';
import type { HarnessStepError } from './outcomes.mts';
import type { Recorder } from './recorder.mts';
import { recordMarker } from './seed-data.mts';
import type { OwnerClientServices, SearchableRecord } from './seed.mts';
import { staffSearch } from './session.mts';
import type { StaffSession } from './session.mts';
import { revokeAssignment, STAFF_ROLE_KEYS } from './staff-access.mts';
import type { StaffAccess, StaffMember, StaffRoleKey } from './staff-access.mts';
import { SEARCH_LOCAL_BUDGETS_MS, timeSequential } from './timing.mts';

/*
 * OntOS staff search as people of different access see it (F-3/F-4): per module and per role whether each seeded
 * record is visible, then the update-in-same-commit guarantees: the first search after an owner's rename already
 * finds the new title and no longer the old one, and the first search after a revocation already lacks the record.
 * There is no polling here on purpose: a staff corpus that catches up later fails these checks.
 */

const PHASE = 'staff-search';
/** A word every run's realistic records share, so the timed query answers a populated page across modules. */
const STAFF_TIMING_QUERY = 'šroubovák';

/**
 * Whether a role must see a seeded record. The run has one company, so the company role sees what the tenant role
 * sees; the team role's person owns nothing and shares no team with the owner, so it sees nothing; `none` holds no
 * role at all.
 */
const expectedVisible = {
  company: true,
  none: false,
  owner: true,
  team: false,
  tenant: true,
} as const satisfies Readonly<Record<StaffRoleKey | 'owner', boolean>>;

const VISIBLE = 'visible';
const NOT_VISIBLE = 'not visible';

const visibilityText = (visible: boolean) => (visible ? VISIBLE : NOT_VISIBLE);

const expectVisibility = (
  session: StaffSession,
  step: string,
  marker: string,
  searchable: SearchableRecord,
  expected: boolean,
): Effect.Effect<string, HarnessStepError> =>
  Effect.gen(function* check() {
    const page = yield* staffSearch(session, PHASE, step, marker);
    const found = page.results.some(({ ref }) => ref.resourceId === searchable.resourceId);
    if (found === expected) {
      return visibilityText(expected);
    }
    const reports = page.reports.flatMap(({ moduleId, state }) =>
      state === 'not-ready' || state === 'blocked' ? [`${moduleId}:${state}`] : [],
    );
    const observed =
      reports.length === 0 ? visibilityText(found) : `${visibilityText(found)} (reports ${reports.join(', ')})`;
    return yield* stepFailed(PHASE, step, visibilityText(expected), observed);
  });

const roleChecks = (records: readonly SearchableRecord[], role: StaffRoleKey | 'owner', session: StaffSession) =>
  Effect.forEach(
    records,
    (searchable) => {
      const step = `${role} sees ${searchable.kind} ${String(searchable.ordinal)} (${searchable.moduleId})`;
      return runStep(expectVisibility(session, step, searchable.marker, searchable, expectedVisible[role]), (detail) =>
        passed(PHASE, step, detail),
      );
    },
    { concurrency: 1, discard: true },
  );

/** Renames through the owner, then searches at once: the new title is found and the old one is gone. */
const renameAndSearch = (
  token: string,
  owner: StaffSession,
  searchable: SearchableRecord,
  rename: (marker: string) => Effect.Effect<unknown, HarnessStepError, OwnerClientServices>,
) =>
  Effect.gen(function* renameRecord() {
    const step = `rename ${searchable.kind} ${String(searchable.ordinal)} is searchable in the same commit`;
    const renamedMarker = recordMarker(token, searchable.ordinal, true);
    const renamed = yield* runStep(
      rename(renamedMarker).pipe(
        Effect.andThen(expectVisibility(owner, `${step}: new title`, renamedMarker, searchable, true)),
        Effect.andThen(expectVisibility(owner, `${step}: old title`, searchable.marker, searchable, false)),
      ),
      () => passed(PHASE, step),
    );
    return Option.isSome(renamed) ? { ...searchable, marker: renamedMarker, rename: Option.none() } : searchable;
  });

const renameChecks = (token: string, owner: StaffSession, records: readonly SearchableRecord[]) =>
  Effect.forEach(
    records,
    (searchable) =>
      Option.match(searchable.rename, {
        onNone: () => Effect.succeed(searchable),
        onSome: (rename) => renameAndSearch(token, owner, searchable, rename),
      }),
    { concurrency: 1 },
  );

const REVOKE_STEP = 'revoked tenant role no longer finds the record in the same commit';

const revokeCheck = (
  runId: string,
  owner: StaffSession,
  member: StaffMember | undefined,
  searchable: SearchableRecord | undefined,
) => {
  if (member === undefined || searchable === undefined || Option.isNone(member.assignment)) {
    return runStep(Effect.fail(blocked(PHASE, REVOKE_STEP, 'staff tenant assignment and a seeded record')), () =>
      passed(PHASE, REVOKE_STEP),
    );
  }
  const incarnationId = member.assignment.value;
  return runStep(
    expectVisibility(member.session, `${REVOKE_STEP}: before`, searchable.marker, searchable, true).pipe(
      Effect.andThen(revokeAssignment(owner, runId, `${REVOKE_STEP}: revoke`, incarnationId)),
      Effect.andThen(expectVisibility(member.session, `${REVOKE_STEP}: after`, searchable.marker, searchable, false)),
    ),
    () => passed(PHASE, REVOKE_STEP),
  );
};

/** The visibility checks of one staff role, or why they cannot run. */
const memberChecks = (
  access: StaffAccess,
  role: StaffRoleKey,
  member: StaffMember | undefined,
  records: readonly SearchableRecord[],
) => {
  const step = `${role} visibility`;
  if (member === undefined || (role !== 'none' && Option.isNone(member.assignment))) {
    return runStep(Effect.fail(blocked(PHASE, step, `a ${role} staff account with its role`)), () =>
      passed(PHASE, step),
    );
  }
  if (role === 'team' && !access.teamReady) {
    return runStep(Effect.fail(blocked(PHASE, step, 'an access Team')), () => passed(PHASE, step));
  }
  return roleChecks(records, role, member.session);
};

export const runStaffChecks = (input: {
  readonly access: StaffAccess;
  readonly owner: StaffSession;
  readonly records: readonly SearchableRecord[];
  readonly runId: string;
  readonly samples: number;
  readonly token: string;
}): Effect.Effect<void, never, OwnerClientServices | Recorder> =>
  Effect.gen(function* staffChecks() {
    const { access, owner } = input;
    const byRole = new Map(access.members.map((member) => [member.role, member] as const));
    yield* roleChecks(input.records, 'owner', owner);
    yield* Effect.forEach(STAFF_ROLE_KEYS, (role) => memberChecks(access, role, byRole.get(role), input.records), {
      concurrency: 1,
      discard: true,
    });
    const { capability, owner: capabilityOwner } = missingCapability('secondLegalEntity');
    yield* record(
      capabilityMissing(PHASE, 'company role does not see the other company', capabilityOwner, capability).outcome,
    );
    const current = yield* renameChecks(input.token, owner, input.records);
    yield* revokeCheck(input.runId, owner, byRole.get('tenant'), current.at(0));
    yield* record(
      yield* timeSequential({
        budgetMs: SEARCH_LOCAL_BUDGETS_MS.fullSearch,
        phase: PHASE,
        request: staffSearch(owner, PHASE, 'staff search timing', STAFF_TIMING_QUERY),
        samples: input.samples,
        step: `staff search "${STAFF_TIMING_QUERY}" (owner, ${String(input.samples)} sequential)`,
      }),
    );
  });
