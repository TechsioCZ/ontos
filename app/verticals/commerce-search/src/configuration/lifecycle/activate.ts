import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { compareCoreSearchText, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Effect, Match, Option, Schema } from 'effect';

import { ActivateTenantSearchConfigurationResultSchema } from '../../../shared/actions/activate-tenant-search-configuration.ts';
import type { ActivateTenantSearchConfigurationPayload } from '../../../shared/actions/activate-tenant-search-configuration.ts';
import type { ValidationVerdictSchema } from '../../../shared/actions/validate-search-configuration.ts';
import type { ConfigurationTarget } from '../../../shared/configuration/policy.ts';
import type {
  ConfigurationActivation,
  ConfigurationRevision,
  LoadLockedDraft,
} from '../persistence/configuration-persistence.ts';
import type { GroupUnitRequest, ProfileLaneRequest } from './assessment.ts';
import type { ReadinessBasis } from './contracts.ts';
import {
  ConfigurationPersistenceUnavailable,
  InvalidConfigurationWrite,
  InvocationConflict,
  StaleValidation,
} from './errors.ts';
import {
  pointConfigurationGroupUnits,
  promoteConfigurationLane,
  readConfigurationLaneInventory,
} from './lane-routines.ts';
import type { ConfigurationLane, ConfigurationLaneInventoryRow, ConfigurationLaneSlice } from './lane-routines.ts';
import type { ConfigurationCommandRecords, ConfigurationCommandSections } from './save.ts';

const READINESS_CHANGED = 'Readiness changed since validation';
const decodeActivationResult = Schema.decodeUnknownEffect(ActivateTenantSearchConfigurationResultSchema, {
  onExcessProperty: 'error',
});

export type ActivationOperation = ActivateTenantSearchConfigurationPayload['operation'];
type Operation<Kind extends ActivationOperation['kind']> = Extract<ActivationOperation, { readonly kind: Kind }>;
export interface ActivateConfigurationInput {
  readonly actionInvocationId: string;
  readonly expectedGeneration: number;
  readonly operation: ActivationOperation;
  readonly target: ConfigurationTarget;
}

export interface ConfigurationCandidate {
  readonly revision: ConfigurationRevision;
  readonly sections: ConfigurationCommandSections;
  readonly target: ConfigurationTarget;
}

/** One assessment of a candidate over the share-locked lane inventory it read. */
export interface CandidateAssessment {
  readonly basis: ReadinessBasis;
  readonly groupRequests: readonly GroupUnitRequest[];
  readonly inventory: readonly ConfigurationLaneSlice[];
  readonly laneRequests: readonly ProfileLaneRequest[];
  readonly targetRetirementIds: readonly string[];
  readonly verdict: typeof ValidationVerdictSchema.Type;
}

export interface ActivationContext<E> {
  /** Re-assesses in this transaction; it requests no lane. */
  readonly assess: (candidate: ConfigurationCandidate) => Effect.Effect<CandidateAssessment, E>;
  readonly records: ConfigurationCommandRecords;
  /** The transaction's routine invoker; the lane switch commits with the activation row. */
  readonly routines: ScopedRoutineInvoker;
}

interface ResolvedCandidate {
  readonly revisionId: string;
  readonly sourceActivationId?: string;
  readonly validationId: string;
}

const stale = (reason: string) => new StaleValidation({ reason });
const unavailable = (cause: unknown) => new ConfigurationPersistenceUnavailable({ cause });

/** The current draft head and its latest validation; without one there is nothing validated to activate. */
const validatedDraftHead = Effect.fnUntraced(function* validatedDraftHead(
  records: ConfigurationCommandRecords,
  loadDraft: LoadLockedDraft,
) {
  const head = yield* loadDraft;
  const validation = head === undefined ? undefined : yield* records.loadLatestValidation(head.revisionId);
  if (head === undefined || validation === undefined) {
    return yield* stale('Activation requires a validated draft head');
  }
  return { head, validation };
});

/** The rollback revision is the source revision or the client-prepared draft head, whichever the validation names. */
const resolveRollback = Effect.fnUntraced(function* resolveRollback(
  records: ConfigurationCommandRecords,
  loadDraft: LoadLockedDraft,
  { activationId, validationId }: Operation<'ROLLBACK'>,
) {
  const [source, head] = yield* Effect.all([records.loadActivation(activationId), loadDraft], {
    concurrency: 1,
  });
  const candidates = [...new Set([source.revisionId, ...(head === undefined ? [] : [head.revisionId])])];
  const [revisionId] = yield* Effect.filter(
    candidates,
    (candidate) =>
      records
        .loadLatestValidation(candidate)
        .pipe(Effect.map((validation) => validation?.validationId === validationId)),
    { concurrency: 1 },
  );
  if (revisionId === undefined) {
    return yield* stale('Rollback requires the latest validation of the source revision or the draft head');
  }
  return { revisionId, sourceActivationId: activationId, validationId } satisfies ResolvedCandidate;
});

const resolveAdoption = Effect.fnUntraced(function* resolveAdoption(
  records: ConfigurationCommandRecords,
  loadDraft: LoadLockedDraft,
  { validationId, version }: Operation<'ADOPT_DEFAULTS'>,
) {
  const { head, validation } = yield* validatedDraftHead(records, loadDraft);
  if (validation.validationId !== validationId) {
    return yield* stale('Defaults adoption requires the latest validation of the draft head');
  }
  if (head.businessDefaultsVersion !== version) {
    return yield* new InvalidConfigurationWrite({ reason: 'Defaults adoption must name the revision pin' });
  }
  return { revisionId: head.revisionId, validationId } satisfies ResolvedCandidate;
});

/** The exact candidate is always an existing immutable revision with a recorded validation. */
const resolveCandidate = (
  records: ConfigurationCommandRecords,
  loadDraft: LoadLockedDraft,
  operation: ActivationOperation,
) =>
  Match.value(operation).pipe(
    Match.discriminatorsExhaustive('kind')({
      ACTIVATE: ({ revisionId, validationId }) => Effect.succeed<ResolvedCandidate>({ revisionId, validationId }),
      ADOPT_DEFAULTS: (adoption) => resolveAdoption(records, loadDraft, adoption),
      RESET: () =>
        validatedDraftHead(records, loadDraft).pipe(
          Effect.map(({ head, validation }) => ({
            revisionId: head.revisionId,
            validationId: validation.validationId,
          })),
        ),
      ROLLBACK: (rollback) => resolveRollback(records, loadDraft, rollback),
    }),
  );

/** A replay keeps the payload's own identifiers; the repository decides replay or conflict. */
const replayCandidate = (
  records: ConfigurationCommandRecords,
  operation: ActivationOperation,
  replay: ConfigurationActivation,
  actionInvocationId: string,
) =>
  Match.value(operation).pipe(
    Match.discriminatorsExhaustive('kind')({
      ACTIVATE: ({ revisionId, validationId }) => Effect.succeed<ResolvedCandidate>({ revisionId, validationId }),
      ADOPT_DEFAULTS: ({ validationId, version }) =>
        records
          .loadRevision(replay.revisionId)
          .pipe(
            Effect.flatMap(({ businessDefaultsVersion }) =>
              businessDefaultsVersion === version
                ? Effect.succeed<ResolvedCandidate>({ revisionId: replay.revisionId, validationId })
                : Effect.fail(new InvocationConflict({ invocation: actionInvocationId })),
            ),
          ),
      RESET: () =>
        Effect.succeed<ResolvedCandidate>({ revisionId: replay.revisionId, validationId: replay.validationId }),
      ROLLBACK: ({ activationId, validationId }) =>
        Effect.succeed<ResolvedCandidate>({
          revisionId: replay.revisionId,
          sourceActivationId: activationId,
          validationId,
        }),
    }),
  );

const servesAssessedLane = (row: ConfigurationLaneInventoryRow, lane: ConfigurationLane) =>
  row.slice_state === 'ACTIVE' &&
  Option.contains(row.serving_lane_id, lane.laneId) &&
  Option.contains(row.lane_id, lane.laneId) &&
  Option.contains(row.lane_state, 'SERVING') &&
  Option.contains(row.profile_fingerprint, lane.profileFingerprint) &&
  Option.exists(
    row.attribute_role_bindings,
    (bindings) => coreSearchStableJson(bindings) === coreSearchStableJson(lane.attributeRoleBindings),
  );

/**
 * Switch only the target's slices, in lock order, then check every assessed lane together. Each slice's group pointers
 * switch with its lane in this transaction, to exactly the serving units the assessment named (D26 section 4): also
 * when only a group profile changed, and to none for a group the candidate does not answer.
 */
const promoteAssessedLanes = Effect.fnUntraced(function* promoteAssessedLanes(
  routines: ScopedRoutineInvoker,
  { basis, inventory }: CandidateAssessment,
) {
  const bySlice = new Map(inventory.map((slice) => [slice.sliceId, slice]));
  const targets = basis.scopes
    .flatMap(({ slices }) => slices)
    .toSorted((left, right) => compareCoreSearchText(left.sliceId, right.sliceId));
  const pointGroups = ({ categoryUnitId, contentUnitId, sliceId }: (typeof targets)[number]) =>
    pointConfigurationGroupUnits(routines, {
      categoryUnitId: categoryUnitId ?? null,
      contentUnitId: contentUnitId ?? null,
      sliceId,
    }).pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((rows) => (rows.length === 0 ? Effect.fail(stale(READINESS_CHANGED)) : Effect.void)),
    );
  const expected = yield* Effect.forEach(
    targets,
    (target) => {
      const { lane, sliceId } = target;
      const slice = bySlice.get(sliceId);
      const selected = slice?.lanes.find((candidate) => candidate.laneId === lane?.laneId);
      if (slice === undefined || selected === undefined) {
        return Effect.fail(stale(READINESS_CHANGED));
      }
      const entry = [sliceId, selected] as const;
      const promoted = Option.contains(slice.servingLaneId, selected.laneId)
        ? Effect.void
        : promoteConfigurationLane(routines, selected).pipe(
            Effect.mapError(unavailable),
            Effect.flatMap((rows) => (rows.length === 0 ? Effect.fail(stale(READINESS_CHANGED)) : Effect.void)),
          );
      return promoted.pipe(Effect.andThen(pointGroups(target)), Effect.as(entry));
    },
    { concurrency: 1 },
  );

  // The slice locks fence runner writes, not time. Inventory samples the clock after the last wait;
  // an expired lane disappears from its rows even when the slice still points at it.
  const current = yield* readConfigurationLaneInventory(routines).pipe(Effect.mapError(unavailable));
  const pending = new Map(expected);
  for (const row of current) {
    const lane = pending.get(row.slice_id);
    if (lane !== undefined && servesAssessedLane(row, lane)) {
      pending.delete(row.slice_id);
    }
  }
  return pending.size === 0 ? undefined : yield* stale(READINESS_CHANGED);
});

const activateCandidate = Effect.fn('CommerceSearch.activateConfiguration')(function* activateCandidate<E>(
  { assess, records, routines }: ActivationContext<E>,
  { actionInvocationId, expectedGeneration, operation, target }: ActivateConfigurationInput,
) {
  const row = yield* records.commitActivation<E | ConfigurationPersistenceUnavailable | StaleValidation, never>(
    {
      actionInvocationId,
      expectedGeneration,
      operation: operation.kind,
      resolve: (loadDraft, replay) =>
        replay === undefined
          ? resolveCandidate(records, loadDraft, operation)
          : replayCandidate(records, operation, replay, actionInvocationId),
      target,
    },
    (revision, sections, assessedTarget, _transition, writeActivation) =>
      assess({ revision, sections, target: assessedTarget }).pipe(
        Effect.flatMap((current) =>
          writeActivation({
            ...current.verdict,
            basis: current.basis,
            targetRetirementIds: current.targetRetirementIds,
          }).pipe(Effect.tap(() => promoteAssessedLanes(routines, current))),
        ),
      ),
  );
  const { activationId, generation, revisionId } = row;
  return yield* decodeActivationResult({ activationId, generation, revisionId }).pipe(Effect.mapError(unavailable));
});

/**
 * Activate an existing immutable revision. The repository locks the head and re-checks the validation and
 * the transition; the re-assessment then runs over this transaction's inventory, and the activation row,
 * the head and the lane switch commit together or not at all.
 */
export const activateConfiguration = <E>(context: ActivationContext<E>, input: ActivateConfigurationInput) =>
  activateCandidate(context, input);
