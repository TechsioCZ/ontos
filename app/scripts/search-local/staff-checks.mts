import { Effect, Option } from 'effect';

import { blocked, passed, stepFailed } from './outcomes.mts';
import { record, runStep } from './recorder.mts';
import type { HarnessStepError } from './outcomes.mts';
import type { Recorder } from './recorder.mts';
import { recordMarker } from './seed-data.mts';
import type { OwnerClientServices, SearchableRecord } from './seed.mts';
import { staffSearch } from './session.mts';
import type { StaffSession } from './session.mts';
import { grantRunRole, revokeAssignment, STAFF_ROLE_KEYS } from './staff-access.mts';
import type { StaffMember, StaffRoleKey } from './staff-access.mts';
import { SEARCH_LOCAL_BUDGETS_MS, timeSequential } from './timing.mts';

/*
 * OntOS staff search as people of different access see it (F-3/F-4): per module and per role whether each seeded
 * record is visible; the person without any list access gets no hit, no count and no suggestion; then the
 * same-commit guarantees: the first search after an owner's rename already finds the new title and no longer the
 * old one, the first search after a revocation already lacks every module's record, and the first search after an
 * owner archives (retires) a record already lacks it. There is no polling here on purpose: a staff corpus that
 * catches up later fails these checks.
 */

const PHASE = 'staff-search';
/** A word every run's realistic records share, so the timed query answers a populated page across modules. */
const STAFF_TIMING_QUERY = 'šroubovák';

/**
 * Whether a role must see a seeded record. The owner and the tenant-wide person see every record; `none` lists
 * nothing. The company person holds "Plný přístup" only in its company and the Shell's reads in the tenant context,
 * so it sees the records its company owns and none of the Tenant records.
 */
const expectedVisible = {
  company: false,
  none: false,
  owner: true,
  tenant: true,
} as const satisfies Readonly<Record<StaffRoleKey | 'owner', boolean>>;

/** Owners whose records belong to one company (legalEntityScope required): the run seeds them in the company. */
const COMPANY_OWNED_MODULES: ReadonlySet<string> = new Set([
  'commerce.market-catalog',
  'commerce.tax',
  'payment.term-catalog',
]);

const visibleTo = (role: StaffRoleKey | 'owner', searchable: SearchableRecord): boolean =>
  role === 'company' ? COMPANY_OWNED_MODULES.has(searchable.moduleId) : expectedVisible[role];

const VISIBLE = 'visible';
const NOT_VISIBLE = 'not visible';

const visibilityText = (visible: boolean) => (visible ? VISIBLE : NOT_VISIBLE);

const recordLabel = (searchable: SearchableRecord) =>
  `${searchable.kind} ${String(searchable.ordinal)} (${searchable.moduleId})`;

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
    // The units of the record's module the answer did not cover, and why: the reason a module is not searched.
    const reports = page.reports.flatMap(({ moduleId, resourceType, state }) =>
      moduleId === searchable.moduleId && state !== 'nothing-to-search' ? [`${resourceType ?? moduleId}:${state}`] : [],
    );
    const observed =
      reports.length === 0 ? visibilityText(found) : `${visibilityText(found)} (reports ${reports.join(', ')})`;
    return yield* stepFailed(PHASE, step, visibilityText(expected), observed);
  });

const roleChecks = (records: readonly SearchableRecord[], role: StaffRoleKey | 'owner', session: StaffSession) =>
  Effect.forEach(
    records,
    (searchable) => {
      const step = `${role} sees ${recordLabel(searchable)}`;
      return runStep(
        expectVisibility(session, step, searchable.marker, searchable, visibleTo(role, searchable)),
        (detail) => passed(PHASE, step, detail),
      );
    },
    { concurrency: 1, discard: true },
  );

/** One query the person without list access asks: no hit, a zero count. */
const expectNothing = (session: StaffSession, step: string, query: string) =>
  staffSearch(session, PHASE, step, query).pipe(
    Effect.flatMap((page) =>
      page.results.length === 0 && page.total === 0
        ? Effect.succeed('no hit, total 0')
        : Effect.fail(
            stepFailed(
              PHASE,
              step,
              'no hit, total 0',
              `${String(page.results.length)} hit(s), total ${String(page.total)}`,
            ),
          ),
    ),
  );

/**
 * The negative role check: the person without list access to any search contributor gets, for each record, no hit
 * and no count for its word, and nothing for the word's prefix either (OntOS staff search has no separate
 * suggestion read; a prefix is what a suggestion would answer).
 */
const noListAccessChecks = (records: readonly SearchableRecord[], session: StaffSession) =>
  Effect.forEach(
    records,
    (searchable) => {
      const step = `none gets no hit, count or suggestion for ${recordLabel(searchable)}`;
      return runStep(
        expectNothing(session, `${step}: word`, searchable.marker).pipe(
          Effect.andThen(expectNothing(session, `${step}: prefix`, searchable.marker.slice(0, -1))),
        ),
        (detail) => passed(PHASE, step, detail),
      );
    },
    { concurrency: 1, discard: true },
  );

/** The visibility checks of one staff role, or why they cannot run. */
const memberChecks = (role: StaffRoleKey, member: StaffMember | undefined, records: readonly SearchableRecord[]) => {
  if (member === undefined) {
    const step = `${role} visibility`;
    return runStep(Effect.fail(blocked(PHASE, step, `the ${role} staff account signed in`)), () => passed(PHASE, step));
  }
  return role === 'none' ? noListAccessChecks(records, member.session) : roleChecks(records, role, member.session);
};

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

/** The first record of every module: what one access change must add and remove for each search contributor. */
const firstOfEachModule = (records: readonly SearchableRecord[]): readonly SearchableRecord[] => [
  ...new Map(records.toReversed().map((searchable) => [searchable.moduleId, searchable] as const)).values(),
];

const REVOKE_STEP = 'revocation removes every module in the same commit';

/**
 * The person without list access is given a tenant-wide run role through access administration, finds one record
 * of every module, and after the role's revocation the very next search of each lacks it.
 */
const revokeChecks = (
  runId: string,
  owner: StaffSession,
  member: StaffMember | undefined,
  records: readonly SearchableRecord[],
) =>
  Effect.gen(function* revocation() {
    const probes = firstOfEachModule(records);
    if (member === undefined || probes.length === 0) {
      return yield* runStep(
        Effect.fail(blocked(PHASE, REVOKE_STEP, 'the none staff account and a seeded record')),
        () => passed(PHASE, REVOKE_STEP),
      );
    }
    const incarnation = yield* runStep(
      grantRunRole(owner, runId, `${REVOKE_STEP}: grant`, member.session.principalId),
      (incarnationId) => passed(PHASE, `${REVOKE_STEP}: grant run role to none`, incarnationId),
    );
    if (Option.isNone(incarnation)) {
      return yield* Effect.void;
    }
    yield* Effect.forEach(
      probes,
      (searchable) => {
        const step = `granted none finds ${recordLabel(searchable)}`;
        return runStep(expectVisibility(member.session, step, searchable.marker, searchable, true), (detail) =>
          passed(PHASE, step, detail),
        );
      },
      { concurrency: 1, discard: true },
    );
    const revoked = yield* runStep(revokeAssignment(owner, runId, `${REVOKE_STEP}: revoke`, incarnation.value), () =>
      passed(PHASE, `${REVOKE_STEP}: revoke run role`),
    );
    if (Option.isNone(revoked)) {
      return yield* Effect.void;
    }
    return yield* Effect.forEach(
      probes,
      (searchable) => {
        const step = `revoked none no longer finds ${recordLabel(searchable)} in the same commit`;
        return runStep(expectVisibility(member.session, step, searchable.marker, searchable, false), (detail) =>
          passed(PHASE, step, detail),
        );
      },
      { concurrency: 1, discard: true },
    );
  });

export const runStaffChecks = (input: {
  readonly members: readonly StaffMember[];
  readonly owner: StaffSession;
  readonly records: readonly SearchableRecord[];
  readonly runId: string;
  readonly samples: number;
  readonly token: string;
}): Effect.Effect<readonly SearchableRecord[], never, OwnerClientServices | Recorder> =>
  Effect.gen(function* staffChecks() {
    const { owner } = input;
    const byRole = new Map(input.members.map((member) => [member.role, member] as const));
    // Per-module coverage: the owner finds every seeded record of every contributor.
    yield* roleChecks(input.records, 'owner', owner);
    yield* Effect.forEach(STAFF_ROLE_KEYS, (role) => memberChecks(role, byRole.get(role), input.records), {
      concurrency: 1,
      discard: true,
    });
    const current = yield* renameChecks(input.token, owner, input.records);
    yield* revokeChecks(input.runId, owner, byRole.get('none'), current);
    yield* record(
      yield* timeSequential({
        budgetMs: SEARCH_LOCAL_BUDGETS_MS.fullSearch,
        phase: PHASE,
        request: staffSearch(owner, PHASE, 'staff search timing', STAFF_TIMING_QUERY),
        samples: input.samples,
        step: `staff search "${STAFF_TIMING_QUERY}" (owner, ${String(input.samples)} sequential)`,
      }),
    );
    return current;
  });

/** The last record of each kind the owner can archive (retire), last seeded first, so dependants go before parents. */
const archiveProbes = (records: readonly SearchableRecord[]): readonly SearchableRecord[] =>
  [
    ...new Map(
      records.flatMap((searchable) =>
        Option.isSome(searchable.archive) ? [[searchable.kind, searchable] as const] : [],
      ),
    ).values(),
  ].toReversed();

/**
 * Archives (retires) one record of each kind through its owner and searches at once as the owner: the record is
 * found before and gone after, with no polling. Runs last, after the storefront checks, because a retired Product
 * or Category leaves the storefront too.
 */
export const runArchiveChecks = (input: {
  readonly owner: StaffSession;
  readonly records: readonly SearchableRecord[];
}): Effect.Effect<void, never, OwnerClientServices | Recorder> =>
  Effect.forEach(
    archiveProbes(input.records),
    (searchable) => {
      const step = `archive ${recordLabel(searchable)} removes it in the same commit`;
      return Option.match(searchable.archive, {
        onNone: () => Effect.void,
        onSome: (archive) =>
          runStep(
            expectVisibility(input.owner, `${step}: before`, searchable.marker, searchable, true).pipe(
              Effect.andThen(archive),
              Effect.andThen(expectVisibility(input.owner, `${step}: after`, searchable.marker, searchable, false)),
            ),
            () => passed(PHASE, step),
          ).pipe(Effect.asVoid),
      });
    },
    { concurrency: 1, discard: true },
  );
