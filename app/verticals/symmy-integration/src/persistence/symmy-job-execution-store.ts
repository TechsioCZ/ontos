import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { SymmyEffectOutcomeSchema, SymmyPartRefusalSchema, symmyRefusedItems } from '@app/shared-contracts/symmy';
import type { SymmyItemOutcome } from '@app/shared-contracts/symmy';
import { Array as EffectArray, Effect, Option, Schema } from 'effect';

import { SymmyJobIdSchema, symmyCustomerIntakeRoutes } from '../../shared/domain/symmy-job-identities.ts';
import { SymmyJobLifecyclePolicyRefSchema } from '../../shared/domain/symmy-job-notification.ts';
import {
  SymmyEffectClaimSchema,
  SymmyExecutionEffectStateSchema,
  SymmyExecutionEffectStateUpdateSchema,
  SymmyExecutionJobSchema,
  SymmyJobExecutionProjectionSchema,
  SymmyJobStaffFactsSchema,
  SymmyPinnedEffectSchema,
  SymmyOwnerReceiptSchema,
  projectSymmyUnsupportedBranches,
} from '../../shared/domain/symmy-job-execution.ts';
import type {
  SymmyEffectClaim,
  SymmyExecutionEffectPhase,
  SymmyExecutionEffectState,
  SymmyExecutionEffectStateUpdate,
  SymmyExecutionJob,
  SymmyExecutionOutcome,
  SymmyPinnedEffect,
  SymmyOwnerCall,
  SymmyOwnerReceipt,
  SymmyJobStaffFacts,
} from '../../shared/domain/symmy-job-execution.ts';

export class SymmyJobExecutionStoreError extends Schema.TaggedError<SymmyJobExecutionStoreError>()(
  'SymmyJobExecutionStoreError',
  { code: Schema.Literals(['unavailable', 'invalid_outcome']) },
) {}

const storeFailure = (code: SymmyJobExecutionStoreError['code'], cause?: unknown) => {
  const failure = new SymmyJobExecutionStoreError({ code });
  return cause === undefined
    ? failure
    : Object.defineProperty(failure, 'cause', {
        configurable: false,
        enumerable: false,
        value: cause,
        writable: false,
      });
};
const unavailable = (cause?: unknown) => storeFailure('unavailable', cause);

/** Every routine declares what its row decodes to, so the invoker checks a job or an effect once and not again here. */
const routineBase = { ownerModuleKey: 'integration.symmy', schema: 'symmy_integration' } as const;
const routineStateSchema = Schema.Literals(['FOUND', 'MISSING', 'UNAVAILABLE']);
const absentStateSchema = Schema.Literals(['MISSING', 'UNAVAILABLE']);
const readExecution = defineScopedRoutine({
  ...routineBase,
  name: 'read_symmy_job_execution',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  // Only a found job has a plan and effects. An Option of it instead would check all of them a second time.
  resultSchema: Schema.Union([
    Schema.Struct({ job: SymmyExecutionJobSchema, state: Schema.Literal('FOUND') }),
    Schema.Struct({ job: Schema.Null, state: absentStateSchema }),
  ]),
  routineKey: 'symmy-job.read-execution',
});
const readEffectState = defineScopedRoutine({
  ...routineBase,
  name: 'read_symmy_job_effect_state',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  // Only a found effect has a state. An Option of it instead would check the decoded state a second time.
  resultSchema: Schema.Union([
    Schema.Struct({ effect_state: SymmyExecutionEffectStateSchema, state: Schema.Literal('FOUND') }),
    Schema.Struct({ effect_state: Schema.Null, state: absentStateSchema }),
  ]),
  routineKey: 'symmy-job.read-effect-state',
});
const readStaffFacts = defineScopedRoutine({
  ...routineBase,
  name: 'read_symmy_job_staff_facts',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: Schema.Struct({
    facts: Schema.OptionFromNullOr(SymmyJobStaffFactsSchema),
    state: routineStateSchema,
  }),
  routineKey: 'symmy-job.read-staff-facts',
});
const readEffectStates = defineScopedRoutine({
  ...routineBase,
  name: 'read_symmy_job_effect_states',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  // As for one effect: only a found job has states, and each is checked once.
  resultSchema: Schema.Union([
    Schema.Struct({ effects: Schema.Array(SymmyExecutionEffectStateUpdateSchema), state: Schema.Literal('FOUND') }),
    Schema.Struct({ effects: Schema.Null, state: absentStateSchema }),
  ]),
  routineKey: 'symmy-job.read-effect-states',
});
/**
 * The caller's request a job belongs to, as the callback of the request needs it. `SINGLE` is a request that is this
 * one job and `OPEN` one with a part still to settle. `INCOMPLETE` has settled every part recorded so far, the newest
 * `sinceMs` ago, and misses others. `NOTIFIED` is one whose callback the ledger ended. Only a `SETTLED` request names
 * its parts, in request order, the first being the caller's handle.
 */
const SymmyJobRequestSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literals(['SINGLE', 'OPEN', 'NOTIFIED']) }),
  Schema.Struct({
    sinceMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    state: Schema.Literal('INCOMPLETE'),
  }),
  Schema.Struct({
    lifecyclePolicy: Schema.OptionFromNullOr(SymmyJobLifecyclePolicyRefSchema),
    partJobIds: Schema.NonEmptyArray(SymmyJobIdSchema),
    state: Schema.Literal('SETTLED'),
  }),
]);
export type SymmyJobRequest = typeof SymmyJobRequestSchema.Type;
const readRequest = defineScopedRoutine({
  ...routineBase,
  name: 'read_symmy_job_request',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: Schema.Struct({ request: SymmyJobRequestSchema }),
  routineKey: 'symmy-job.read-request',
});
const waitsForOlder = defineScopedRoutine({
  ...routineBase,
  name: 'symmy_job_waits_for_older',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: Schema.Struct({ waits: Schema.Boolean }),
  routineKey: 'symmy-job.waits-for-older',
});
const nextJobInTurn = defineScopedRoutine({
  ...routineBase,
  name: 'symmy_next_job_in_turn',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'text[]' },
    { source: 'input', type: 'boolean' },
  ],
  resultSchema: Schema.Struct({ due_at: Schema.Date, job_id: SymmyJobIdSchema }),
  routineKey: 'symmy-job.next-in-turn',
});
const supersededSteps = defineScopedRoutine({
  ...routineBase,
  name: 'symmy_superseded_steps',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid[]' },
    { source: 'input', type: 'uuid[]' },
  ],
  resultSchema: Schema.Struct({ effect_id: Schema.String, waits: Schema.Boolean }),
  routineKey: 'symmy-job.superseded-steps',
});
const refusedItemsSchema = Schema.OptionFromNullOr(Schema.Int);
const readOutcomes = defineScopedRoutine({
  ...routineBase,
  name: 'read_symmy_job_outcomes',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  // A refused part, one that was never planned, and a planned one. An Option of the refusal or the job instead would
  // check it a second time. The forms without a job come first: a planned part fails them on `job` alone.
  resultSchema: Schema.Union([
    Schema.Struct({ job: Schema.Null, refusal: SymmyPartRefusalSchema, refused_items: refusedItemsSchema }),
    Schema.Struct({ job: Schema.Null, refusal: Schema.Null, refused_items: refusedItemsSchema }),
    Schema.Struct({
      job: SymmyExecutionJobSchema,
      refusal: Schema.OptionFromNullOr(SymmyPartRefusalSchema),
      refused_items: refusedItemsSchema,
    }),
  ]),
  routineKey: 'symmy-job.read-outcomes',
});
/**
 * The membership protocol this worker implements, stated with every claim: a ledger-ordered membership is claimed in
 * its lineage's order and re-checked against its customer before the owner call. The claim hands a ledger-ordered
 * membership to no worker that states another protocol or none, as a binary from before the ledger does.
 */
// Protocol 2 also preserves admitted stock units and source-unit corrections.
const CLAIM_PROTOCOL = 2;
const claimEffect = defineScopedRoutine({
  ...routineBase,
  name: 'claim_symmy_job_effect',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: SymmyEffectClaimSchema,
  routineKey: 'symmy-job.claim-effect',
});
const changeParameters = [
  { source: 'tenantId', type: 'uuid' },
  { source: 'input', type: 'uuid' },
  { source: 'input', type: 'uuid' },
  { source: 'input', type: 'uuid' },
  { source: 'input', type: 'integer' },
] as const;
const changed = Schema.Struct({ applied: Schema.Boolean });
const CallClaimSchema = Schema.Struct({
  active: Schema.Boolean,
  effect_id: Schema.String,
  mode: Schema.Literals(['execute', 'recover', 'settled', 'busy', 'blocked']),
  saved: Schema.OptionFromNullOr(SymmyExecutionEffectStateSchema),
});
export type SymmyCallClaim = typeof CallClaimSchema.Type;
const claimCall = defineScopedRoutine({
  ...routineBase,
  name: 'claim_symmy_owner_call',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid[]' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: CallClaimSchema,
  routineKey: 'symmy-job.claim-owner-call',
});
const callParameters = [
  { source: 'tenantId', type: 'uuid' },
  { source: 'input', type: 'uuid' },
  { source: 'input', type: 'uuid' },
  { source: 'input', type: 'jsonb' },
  { source: 'input', type: 'jsonb' },
] as const;
const pinCall = defineScopedRoutine({
  ...routineBase,
  name: 'pin_symmy_owner_call',
  parameters: callParameters,
  resultSchema: changed,
  routineKey: 'symmy-job.pin-owner-call',
});
const answerCall = defineScopedRoutine({
  ...routineBase,
  name: 'answer_symmy_owner_call',
  parameters: callParameters,
  resultSchema: changed,
  routineKey: 'symmy-job.answer-owner-call',
});
const callMember = { effectId: Schema.String, version: Schema.Int };
const CallPinsSchema = Schema.Array(
  Schema.Struct({ ...callMember, resolved: Schema.OptionFromNullOr(SymmyPinnedEffectSchema) }),
);
const CallAnswersSchema = Schema.Array(
  Schema.Union([
    Schema.Struct({ ...callMember, release: Schema.Literal(true) }),
    Schema.Struct({
      ...callMember,
      invocationId: SymmyExecutionEffectStateSchema.fields.ownerInvocationId,
      outcome: SymmyEffectOutcomeSchema,
      receipt: Schema.OptionFromNullOr(SymmyOwnerReceiptSchema),
      release: Schema.Literal(false),
    }),
  ]),
);
export type SymmyCallAnswer = (typeof CallAnswersSchema.Type)[number];
interface CallProof {
  readonly authContextRef: string;
  readonly idempotencyKey: string;
  readonly originalPrincipalId: string;
  readonly requestHash: string;
}
const settleEffect = defineScopedRoutine({
  ...routineBase,
  name: 'settle_symmy_job_effect',
  parameters: [...changeParameters, { source: 'input', type: 'jsonb' }],
  resultSchema: changed,
  routineKey: 'symmy-job.settle-effect',
});
const markIndeterminate = defineScopedRoutine({
  ...routineBase,
  name: 'mark_symmy_job_effect_indeterminate',
  parameters: changeParameters,
  resultSchema: changed,
  routineKey: 'symmy-job.mark-indeterminate',
});
const markUnavailable = defineScopedRoutine({
  ...routineBase,
  name: 'mark_symmy_job_effect_unavailable',
  parameters: changeParameters,
  resultSchema: changed,
  routineKey: 'symmy-job.mark-unavailable',
});
const canExecute = defineScopedRoutine({
  ...routineBase,
  name: 'can_execute_symmy_job_effect',
  parameters: changeParameters,
  resultSchema: Schema.Struct({ allowed: Schema.Boolean }),
  routineKey: 'symmy-job.can-execute',
});
const markBlocked = defineScopedRoutine({
  ...routineBase,
  name: 'mark_symmy_job_effect_blocked',
  parameters: changeParameters,
  resultSchema: changed,
  routineKey: 'symmy-job.mark-blocked',
});
const recordInvocation = defineScopedRoutine({
  ...routineBase,
  name: 'record_symmy_owner_invocation',
  parameters: [...changeParameters, { source: 'input', type: 'uuid' }],
  resultSchema: changed,
  routineKey: 'symmy-job.record-owner-invocation',
});
const recordExecutor = defineScopedRoutine({
  ...routineBase,
  name: 'record_symmy_owner_executor',
  parameters: [...changeParameters, { source: 'input', type: 'uuid' }],
  resultSchema: changed,
  routineKey: 'symmy-job.record-owner-executor',
});
const recordResolved = defineScopedRoutine({
  ...routineBase,
  name: 'record_symmy_resolved_effect',
  parameters: [...changeParameters, { source: 'input', type: 'jsonb' }],
  resultSchema: changed,
  routineKey: 'symmy-job.record-resolved-effect',
});
const recordReceipt = defineScopedRoutine({
  ...routineBase,
  name: 'record_symmy_owner_receipt',
  parameters: [...changeParameters, { source: 'input', type: 'jsonb' }],
  resultSchema: changed,
  routineKey: 'symmy-job.record-owner-receipt',
});
const recordRequest = defineScopedRoutine({
  ...routineBase,
  name: 'record_symmy_owner_request',
  parameters: [...changeParameters, { source: 'input', type: 'jsonb' }],
  resultSchema: changed,
  routineKey: 'symmy-job.record-owner-request',
});
const releaseOwnerCall = defineScopedRoutine({
  ...routineBase,
  name: 'release_symmy_owner_call',
  parameters: changeParameters,
  resultSchema: changed,
  routineKey: 'symmy-job.release-owner-call',
});

const accepted = (outcome: SymmyExecutionOutcome): boolean =>
  outcome.status === 'accepted_change' || outcome.status === 'accepted_no_change' || outcome.status === 'duplicate';

/** What a status is projected from: the admitted plan, and the state and outcome stored for each effect. */
interface JobStatusFacts extends Pick<SymmyExecutionJob, 'jobId' | 'plan'> {
  readonly effects: readonly (Pick<SymmyExecutionEffectState, 'outcome' | 'state'> & { readonly effectId: string })[];
}

const projectionPhase = ({ effects, plan: { items } }: JobStatusFacts, acceptedCount: number) => {
  if (effects.every(({ state }) => state === 'settled')) {
    if (
      acceptedCount ===
      effects.length + items.reduce((count, item) => count + (item.unsupportedBranches?.length ?? 0), 0)
    ) {
      return 'completed_all';
    }
    return acceptedCount > 0 ? 'completed_partial' : 'completed_none';
  }
  if (effects.some(({ outcome, state }) => state === 'indeterminate' && Option.isNone(outcome))) {
    return 'indeterminate';
  }
  if (effects.some(({ state }) => state === 'blocked')) {
    return 'blocked';
  }
  return effects.every(({ state }) => state === 'planned') ? 'admitted' : 'running';
};

/**
 * The request item a plan item belongs to. The plan builders give each source record its own plan item, so a
 * customer, its contacts and its addresses, a price list and its prices, and a product with its variants and
 * prices are several plan items of one public request item. The key scheme is `customer-i` with
 * `contact-i-n` and `address-i-n`, `price-list-i` with `price-list-i-price-n`, and `product-i` with
 * `product-i-variant-n` and `product-i-variant-n-price-m`. Any other key (stock `stock-i`, price `price-i`,
 * operator plans) is its own request item.
 */
export const symmyRequestItemKey = (itemKey: string): string =>
  itemKey
    .replace(/^customer-name-(?<customer>\d+)$/u, 'customer-$<customer>')
    .replace(/^(?:contact|address)-(?<customer>\d+)-\d+$/u, 'customer-$<customer>')
    .replace(/^(?<list>price-list-\d+)-price-\d+$/u, '$<list>')
    .replace(/^(?<product>product-\d+)-variant-\d+(?:-price-\d+)?$/u, '$<product>');

interface ProjectedPlanItem<Effect> {
  readonly effects: readonly Effect[];
  readonly itemId: SymmyItemOutcome['itemId'];
  readonly requestItemKey: string;
}

/**
 * Folds the plan items of one request item into one item, in request order: the effects in plan order and the
 * item id of the first plan item. The public `items[n]` is request item `n`, whatever the plan needs to bind
 * one source record per item.
 */
const regroupByRequestItem = <Effect>(items: readonly ProjectedPlanItem<Effect>[]) => {
  const groups = new Map<string, { readonly effects: Effect[]; readonly itemId: SymmyItemOutcome['itemId'] }>();
  for (const item of items) {
    const group = groups.get(item.requestItemKey);
    if (group === undefined) {
      groups.set(item.requestItemKey, { effects: [...item.effects], itemId: item.itemId });
    } else {
      group.effects.push(...item.effects);
    }
  }
  return [...groups.values()];
};

type SymmyJobExecutionProjection = typeof SymmyJobExecutionProjectionSchema.Type;

/** What an effect without a stored outcome shows. */
const openStatus = (state: SymmyExecutionEffectPhase) => {
  if (state === 'planned') {
    return 'waiting';
  }
  return state === 'attempting' ? 'executing' : 'indeterminate';
};

/** The status of a job from its facts, which must name one stored state for each admitted effect and no other. */
export const projectSymmyJobStatus: (
  facts: JobStatusFacts,
) => Effect.Effect<SymmyJobExecutionProjection, SymmyJobExecutionStoreError> = Effect.fn(
  'SymmyJobExecution.projectStatus',
)(function* projectStatus(facts: JobStatusFacts) {
  const { items: plannedItems } = facts.plan;
  const states = new Map(facts.effects.map((entry) => [entry.effectId, entry]));
  const planned = plannedItems.reduce((count, { effects }) => count + effects.length, 0);
  if (
    states.size !== planned ||
    plannedItems.some(({ effects }) => effects.some(({ ref }) => !states.has(ref.effectId))) ||
    facts.effects.some(({ outcome, state }) => {
      const result = Option.getOrUndefined(outcome);
      if (state === 'indeterminate') {
        return result !== undefined && result.status !== 'unavailable';
      }
      return (state === 'settled' || state === 'blocked') !== (result !== undefined);
    })
  ) {
    return yield* unavailable();
  }
  const acceptedCount = facts.effects.filter(({ outcome }) => Option.exists(outcome, accepted)).length;
  const items: SymmyItemOutcome[] = [];
  for (const group of regroupByRequestItem(
    plannedItems.map((item) => ({
      effects: [
        ...item.effects.map(({ ref: { effectId, operation } }): SymmyExecutionOutcome => {
          const stored = states.get(effectId);
          return (
            (stored === undefined ? undefined : Option.getOrUndefined(stored.outcome)) ?? {
              effectId,
              owner: operation.moduleId,
              status: openStatus(stored?.state ?? 'indeterminate'),
            }
          );
        }),
        ...projectSymmyUnsupportedBranches(item),
      ],
      itemId: item.itemId,
      requestItemKey: symmyRequestItemKey(item.itemKey),
    })),
  )) {
    const { effects, itemId } = group;
    if (!EffectArray.isReadonlyArrayNonEmpty(effects)) {
      return yield* unavailable();
    }
    items.push({ effects, itemId });
  }
  return { items, jobId: facts.jobId, phase: projectionPhase(facts, acceptedCount) };
});

export const projectSymmyExecutionJob: (
  job: SymmyExecutionJob,
) => Effect.Effect<SymmyJobExecutionProjection, SymmyJobExecutionStoreError> = Effect.fn('SymmyJobExecution.project')(
  function* project(job: SymmyExecutionJob) {
    const projection = yield* projectSymmyJobStatus({
      effects: job.effects.map(({ effect, outcome, state }) => ({ effectId: effect.ref.effectId, outcome, state })),
      jobId: job.jobId,
      plan: job.plan,
    });
    return yield* Schema.decodeUnknownEffect(SymmyJobExecutionProjectionSchema, { onExcessProperty: 'error' })(
      projection,
    ).pipe(Effect.mapError(unavailable));
  },
);

/**
 * How many parts of a finished request one page of its results holds, and the most a callback carries the items of. A
 * tuning value of OntOS: a part is up to 128 plan items, some fifty kilobytes of results.
 */
export const SYMMY_REQUEST_PAGE_PARTS = 16;

/**
 * The one phase of a request OntOS cut into several jobs. It is still open while a part is missing or not yet
 * finished. Once every part ended the request reads as one job holding all their effects would: an unknown outcome
 * outranks a blocked part, and a blocked part any completion.
 */
export const symmyRequestPhase = (
  phases: readonly SymmyJobExecutionProjection['phase'][],
  parts: number,
): SymmyJobExecutionProjection['phase'] => {
  if (phases.length < parts || phases.some((phase) => phase === 'admitted' || phase === 'running')) {
    return phases.some((phase) => phase !== 'admitted') ? 'running' : 'admitted';
  }
  if (phases.includes('indeterminate')) {
    return 'indeterminate';
  }
  if (phases.includes('blocked')) {
    return 'blocked';
  }
  if (phases.every((phase) => phase === 'completed_all')) {
    return 'completed_all';
  }
  return phases.every((phase) => phase === 'completed_none') ? 'completed_none' : 'completed_partial';
};

/** What a request answers under its handle once every part is recorded: the items of all parts, in request order. */
export const projectSymmyRequest = (
  jobId: SymmyJobExecutionProjection['jobId'],
  parts: readonly SymmyJobExecutionProjection[],
): SymmyJobExecutionProjection => ({
  items: parts.flatMap(({ items }) => items),
  jobId,
  phase: symmyRequestPhase(
    parts.map(({ phase }) => phase),
    parts.length,
  ),
});

/** One part of a request as its status shows it, and the job it ran as: none for a part recorded as refused. */
export interface SymmyPartOutcomes extends SymmyJobExecutionProjection {
  readonly origin: Option.Option<Pick<SymmyExecutionJob, 'originalPrincipalId' | 'routeId'>>;
}

/** The request of an owner call as pinned before it is sent: the effect's alone, or that of the bulk call it is in. */
export interface SymmyOwnerRequest {
  readonly authContextRef: string;
  readonly executorPrincipalId: string;
  readonly ownerCall?: SymmyOwnerCall;
  readonly requestHash: string;
}

/** A step as it is compared with newer jobs, and the step of its job that names its customer, or itself. */
export interface SymmyComparedStep {
  readonly customerEffectId: string;
  readonly effectId: string;
}
/** A newer job wrote the same: the step ends stale. Or that is not known yet: the step waits. */
export const SymmyNewerJobVerdictSchema = Schema.Literals(['overtaken', 'undecided']);
export type SymmyNewerJobVerdict = typeof SymmyNewerJobVerdictSchema.Type;

interface SymmyJobExecutionStore {
  readonly answerCall: (
    jobId: string,
    claimToken: string,
    proof: CallProof,
    answers: readonly SymmyCallAnswer[],
  ) => Effect.Effect<void, SymmyJobExecutionStoreError>;
  readonly canExecute: (
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
  ) => Effect.Effect<boolean, SymmyJobExecutionStoreError>;
  readonly claim: (
    jobId: string,
    effectId: string,
    claimToken: string,
  ) => Effect.Effect<SymmyEffectClaim, SymmyJobExecutionStoreError>;
  readonly claimCall: (
    jobId: string,
    effectIds: readonly string[],
    claimToken: string,
  ) => Effect.Effect<ReadonlyMap<string, SymmyCallClaim>, SymmyJobExecutionStoreError>;
  readonly load: (jobId: string) => Effect.Effect<Option.Option<SymmyExecutionJob>, SymmyJobExecutionStoreError>;
  readonly markBlocked: (
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
  ) => Effect.Effect<boolean, SymmyJobExecutionStoreError>;
  readonly markIndeterminate: (
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    availability?: 'unavailable' | 'indeterminate',
  ) => Effect.Effect<boolean, SymmyJobExecutionStoreError>;
  /** The due job to run next before its time, with the due time that puts it first, or none when the order is right. */
  readonly nextJobInTurn: (
    customersTurn: boolean,
  ) => Effect.Effect<Option.Option<{ readonly dueAt: Date; readonly jobId: string }>, SymmyJobExecutionStoreError>;
  readonly pinCall: (
    jobId: string,
    claimToken: string,
    identity: SymmyOwnerRequest & { readonly ownerCall: SymmyOwnerCall },
    pins: typeof CallPinsSchema.Type,
  ) => Effect.Effect<void, SymmyJobExecutionStoreError>;
  readonly readEffect: (
    jobId: string,
    effectId: string,
  ) => Effect.Effect<Option.Option<SymmyExecutionEffectState>, SymmyJobExecutionStoreError>;
  /** The state of every effect, with the full state of each one in `known` whose version differs from the given one. */
  readonly readEffectStates: (
    jobId: string,
    known: ReadonlyMap<string, number>,
  ) => Effect.Effect<Option.Option<readonly SymmyExecutionEffectStateUpdate[]>, SymmyJobExecutionStoreError>;
  /** One part of a request as its status shows it, without the owner commands of its plan. */
  readonly readOutcomes: (
    jobId: SymmyJobExecutionProjection['jobId'],
  ) => Effect.Effect<SymmyPartOutcomes, SymmyJobExecutionStoreError>;
  /** The request the job is one part of, as its committed parts stand now. */
  readonly readRequest: (jobId: string) => Effect.Effect<SymmyJobRequest, SymmyJobExecutionStoreError>;
  readonly readStaffFacts: (
    jobId: string,
  ) => Effect.Effect<Option.Option<SymmyJobStaffFacts>, SymmyJobExecutionStoreError>;
  readonly recordExecutor: (
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    principalId: string,
  ) => Effect.Effect<boolean, SymmyJobExecutionStoreError>;
  readonly recordInvocation: (
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    invocationId: string,
  ) => Effect.Effect<boolean, SymmyJobExecutionStoreError>;
  readonly recordOwnerReceipt: (
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    receipt: SymmyOwnerReceipt,
  ) => Effect.Effect<boolean, SymmyJobExecutionStoreError>;
  readonly recordOwnerRequest: (
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    identity: SymmyOwnerRequest,
  ) => Effect.Effect<void, SymmyJobExecutionStoreError>;
  readonly recordResolvedEffect: (
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    effect: SymmyPinnedEffect,
  ) => Effect.Effect<boolean, SymmyJobExecutionStoreError>;
  /**
   * Takes an effect out of the bulk call it is pinned to and leaves it unavailable, to be sent again in another call.
   * Only for an effect its owner is proven to have rolled back, or to recognise as applied under any other key.
   */
  readonly releaseOwnerCall: (
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
  ) => Effect.Effect<boolean, SymmyJobExecutionStoreError>;
  readonly settle: (
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    outcome: SymmyExecutionOutcome,
  ) => Effect.Effect<boolean, SymmyJobExecutionStoreError>;
  /** What newer jobs make of the given steps; one that is this job's to write now has no entry. */
  readonly supersededSteps: (
    jobId: string,
    steps: readonly SymmyComparedStep[],
  ) => Effect.Effect<ReadonlyMap<string, SymmyNewerJobVerdict>, SymmyJobExecutionStoreError>;
  /** Whether an older job that names one of this job's source records is not finished yet. */
  readonly waitsForOlder: (jobId: string) => Effect.Effect<boolean, SymmyJobExecutionStoreError>;
}

export const symmyJobExecutionStore = (transaction: ScopedRoutineInvoker): SymmyJobExecutionStore => ({
  answerCall: Effect.fn('SymmyJobExecution.answerCall')(function* answerOwnerCall(
    jobId: string,
    claimToken: string,
    proof: CallProof,
    answers: readonly SymmyCallAnswer[],
  ) {
    const encoded = yield* Schema.encodeEffect(CallAnswersSchema)(answers).pipe(Effect.mapError(unavailable));
    const [row] = yield* transaction
      .invoke(answerCall, [jobId, claimToken, proof, encoded])
      .pipe(Effect.mapError(unavailable));
    return yield* row?.applied === true ? Effect.void : unavailable();
  }),
  canExecute: Effect.fn('SymmyJobExecution.canExecute')(function* canExecuteEffect(
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
  ) {
    const [row] = yield* transaction
      .invoke(canExecute, [jobId, effectId, claimToken, version])
      .pipe(Effect.mapError(unavailable));
    return row?.allowed ?? false;
  }),
  claim: Effect.fn('SymmyJobExecution.claim')(function* claim(jobId: string, effectId: string, claimToken: string) {
    const [row] = yield* transaction
      .invoke(claimEffect, [jobId, effectId, claimToken, CLAIM_PROTOCOL])
      .pipe(Effect.mapError(unavailable));
    return yield* Effect.fromNullishOr(row).pipe(Effect.mapError(unavailable));
  }),
  claimCall: Effect.fn('SymmyJobExecution.claimCall')(function* claimOwnerCall(
    jobId: string,
    effectIds: readonly string[],
    claimToken: string,
  ) {
    const rows = yield* transaction
      .invoke(claimCall, [jobId, effectIds, claimToken, CLAIM_PROTOCOL])
      .pipe(Effect.mapError(unavailable));
    const claims = new Map(rows.map((row) => [row.effect_id, row]));
    if (
      claims.size !== effectIds.length ||
      rows.length !== effectIds.length ||
      effectIds.some((id) => !claims.has(id))
    ) {
      return yield* unavailable();
    }
    return claims;
  }),
  load: Effect.fn('SymmyJobExecution.load')(function* load(jobId: string) {
    const [row] = yield* transaction.invoke(readExecution, [jobId]).pipe(Effect.mapError(unavailable));
    if (row === undefined || row.state === 'UNAVAILABLE') {
      return yield* unavailable();
    }
    return Option.fromNullishOr(row.job);
  }),
  markBlocked: Effect.fn('SymmyJobExecution.markBlocked')(function* block(
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
  ) {
    const [row] = yield* transaction
      .invoke(markBlocked, [jobId, effectId, claimToken, version])
      .pipe(Effect.mapError(unavailable));
    return row?.applied ?? false;
  }),
  markIndeterminate: Effect.fn('SymmyJobExecution.markIndeterminate')(function* mark(
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    availability?: 'unavailable' | 'indeterminate',
  ) {
    const [row] = yield* transaction
      .invoke(availability === 'unavailable' ? markUnavailable : markIndeterminate, [
        jobId,
        effectId,
        claimToken,
        version,
      ])
      .pipe(Effect.mapError(unavailable));
    return row?.applied ?? false;
  }),
  nextJobInTurn: Effect.fn('SymmyJobExecution.nextJobInTurn')(function* nextInTurn(customersTurn: boolean) {
    const [row] = yield* transaction
      .invoke(nextJobInTurn, [symmyCustomerIntakeRoutes, customersTurn])
      .pipe(Effect.mapError(unavailable));
    return row === undefined ? Option.none() : Option.some({ dueAt: row.due_at, jobId: row.job_id });
  }),
  pinCall: Effect.fn('SymmyJobExecution.pinCall')(function* pinOwnerCall(
    jobId: string,
    claimToken: string,
    identity: SymmyOwnerRequest & { readonly ownerCall: SymmyOwnerCall },
    pins: typeof CallPinsSchema.Type,
  ) {
    const encoded = yield* Schema.encodeEffect(CallPinsSchema)(pins).pipe(Effect.mapError(unavailable));
    const [row] = yield* transaction
      .invoke(pinCall, [jobId, claimToken, identity, encoded])
      .pipe(Effect.mapError(unavailable));
    return yield* row?.applied === true ? Effect.void : unavailable();
  }),
  readEffect: Effect.fn('SymmyJobExecution.readEffect')(function* readEffectStateOf(jobId: string, effectId: string) {
    const [row] = yield* transaction.invoke(readEffectState, [jobId, effectId]).pipe(Effect.mapError(unavailable));
    if (row === undefined || row.state === 'UNAVAILABLE') {
      return yield* unavailable();
    }
    return row.state === 'FOUND' ? Option.some(row.effect_state) : Option.none();
  }),
  readEffectStates: Effect.fn('SymmyJobExecution.readEffectStates')(function* readEffectStatesOf(
    jobId: string,
    known: ReadonlyMap<string, number>,
  ) {
    const [row] = yield* transaction
      .invoke(readEffectStates, [jobId, Object.fromEntries(known)])
      .pipe(Effect.mapError(unavailable));
    if (row === undefined || row.state === 'UNAVAILABLE') {
      return yield* unavailable();
    }
    return row.state === 'FOUND' ? Option.some(row.effects) : Option.none();
  }),
  readOutcomes: Effect.fn('SymmyJobExecution.readOutcomes')(function* readOutcomesOf(
    jobId: SymmyJobExecutionProjection['jobId'],
  ) {
    const [row] = yield* transaction.invoke(readOutcomes, [jobId]).pipe(Effect.mapError(unavailable));
    if (row === undefined) {
      return yield* unavailable();
    }
    const refusal = row.job === null ? Option.fromNullishOr(row.refusal) : row.refusal;
    if (Option.isSome(refusal)) {
      return {
        items: symmyRefusedItems(
          jobId,
          Option.getOrElse(row.refused_items, () => 0),
          refusal.value,
        ),
        jobId,
        origin: Option.none(),
        phase: 'completed_none',
      };
    }
    const { job } = row;
    if (job === null) {
      return yield* unavailable();
    }
    return { ...(yield* projectSymmyExecutionJob(job)), origin: Option.some(job) };
  }),
  readRequest: Effect.fn('SymmyJobExecution.readRequest')(function* readRequestOf(jobId: string) {
    const [row] = yield* transaction.invoke(readRequest, [jobId]).pipe(Effect.mapError(unavailable));
    return yield* Effect.fromNullishOr(row?.request).pipe(Effect.mapError(unavailable));
  }),
  readStaffFacts: Effect.fn('SymmyJobExecution.readStaffFacts')(function* readStaffFactsOf(jobId: string) {
    const [row] = yield* transaction.invoke(readStaffFacts, [jobId]).pipe(Effect.mapError(unavailable));
    if (row === undefined || row.state === 'UNAVAILABLE') {
      return yield* unavailable();
    }
    return row.state === 'MISSING' ? Option.none() : row.facts;
  }),
  recordExecutor: Effect.fn('SymmyJobExecution.recordExecutor')(function* recordOwnerExecutor(
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    principalId: string,
  ) {
    const [row] = yield* transaction
      .invoke(recordExecutor, [jobId, effectId, claimToken, version, principalId])
      .pipe(Effect.mapError(unavailable));
    return row?.applied ?? false;
  }),
  recordInvocation: Effect.fn('SymmyJobExecution.recordInvocation')(function* recordOwnerInvocation(
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    invocationId: string,
  ) {
    const [row] = yield* transaction
      .invoke(recordInvocation, [jobId, effectId, claimToken, version, invocationId])
      .pipe(Effect.mapError(unavailable));
    return row?.applied ?? false;
  }),
  recordOwnerReceipt: Effect.fn('SymmyJobExecution.recordOwnerReceipt')(function* recordOwnerReceipt(
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    receipt: SymmyOwnerReceipt,
  ) {
    const encoded = yield* Schema.encodeEffect(SymmyOwnerReceiptSchema)(receipt).pipe(Effect.mapError(unavailable));
    const [row] = yield* transaction
      .invoke(recordReceipt, [jobId, effectId, claimToken, version, encoded])
      .pipe(Effect.mapError(unavailable));
    return row?.applied ?? false;
  }),
  recordOwnerRequest: Effect.fn('SymmyJobExecution.recordOwnerRequest')(function* recordOwnerRequest(
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    { authContextRef, executorPrincipalId, ownerCall, requestHash }: SymmyOwnerRequest,
  ) {
    // Both pins share the worker's transaction. A failure in either routine rolls back the pair.
    const [executor] = yield* transaction
      .invoke(recordExecutor, [jobId, effectId, claimToken, version, executorPrincipalId])
      .pipe(Effect.mapError(unavailable));
    if (executor?.applied !== true) {
      return yield* unavailable();
    }
    const single = { authContextRef, requestHash };
    const identity = ownerCall === undefined ? single : { ...single, ownerCall };
    const [request] = yield* transaction
      .invoke(recordRequest, [jobId, effectId, claimToken, version, identity])
      .pipe(Effect.mapError(unavailable));
    if (request?.applied !== true) {
      return yield* unavailable();
    }
    return yield* Effect.void;
  }),
  recordResolvedEffect: Effect.fn('SymmyJobExecution.recordResolvedEffect')(function* recordResolvedEffect(
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    effect: SymmyPinnedEffect,
  ) {
    const encoded = yield* Schema.encodeEffect(SymmyPinnedEffectSchema)(effect).pipe(Effect.mapError(unavailable));
    const [row] = yield* transaction
      .invoke(recordResolved, [jobId, effectId, claimToken, version, encoded])
      .pipe(Effect.mapError(unavailable));
    return row?.applied ?? false;
  }),
  releaseOwnerCall: Effect.fn('SymmyJobExecution.releaseOwnerCall')(function* release(
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
  ) {
    const [row] = yield* transaction
      .invoke(releaseOwnerCall, [jobId, effectId, claimToken, version])
      .pipe(Effect.mapError(unavailable));
    return row?.applied ?? false;
  }),
  settle: Effect.fn('SymmyJobExecution.settle')(function* settle(
    jobId: string,
    effectId: string,
    claimToken: string,
    version: number,
    outcome: SymmyExecutionOutcome,
  ) {
    const safeOutcome = yield* Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema, { onExcessProperty: 'error' })(
      outcome,
    ).pipe(Effect.mapError((cause) => storeFailure('invalid_outcome', cause)));
    if (
      safeOutcome.status === 'indeterminate' ||
      safeOutcome.status === 'waiting' ||
      safeOutcome.status === 'executing'
    ) {
      return yield* new SymmyJobExecutionStoreError({ code: 'invalid_outcome' });
    }
    const [row] = yield* transaction
      .invoke(settleEffect, [jobId, effectId, claimToken, version, safeOutcome])
      .pipe(Effect.mapError(unavailable));
    return row?.applied ?? false;
  }),
  supersededSteps: Effect.fn('SymmyJobExecution.supersededSteps')(function* supersededStepsOf(
    jobId: string,
    steps: readonly SymmyComparedStep[],
  ) {
    const rows = yield* transaction
      .invoke(supersededSteps, [
        jobId,
        steps.map(({ effectId }) => effectId),
        steps.map(({ customerEffectId }) => customerEffectId),
      ])
      .pipe(Effect.mapError(unavailable));
    return new Map(
      rows.map(({ effect_id: effectId, waits }) => [effectId, waits ? 'undecided' : 'overtaken'] as const),
    );
  }),
  waitsForOlder: Effect.fn('SymmyJobExecution.waitsForOlder')(function* waitsForOlderJob(jobId: string) {
    const [row] = yield* transaction.invoke(waitsForOlder, [jobId]).pipe(Effect.mapError(unavailable));
    return row === undefined ? yield* unavailable() : row.waits;
  }),
});
