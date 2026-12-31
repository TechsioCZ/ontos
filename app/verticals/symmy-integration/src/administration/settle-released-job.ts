import { sql } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import {
  cancelAdmissionFence,
  refused,
  requireNativeAdministrator,
  schemaRefusal,
  SymmyJobOperatorInputSchema,
} from './cancel-never-invoked-provision.ts';
import type { SymmyAdministrationTransaction } from './cancel-never-invoked-provision.ts';
import { symmyProvenAnswer } from './catalog-inventory-answer.ts';
import type { SymmyProvenAnswer } from './catalog-inventory-answer.ts';
import { symmyBulkOwnerOperationOf } from '../../shared/domain/symmy-bulk-owner-operations.ts';

export type SymmyReleasedJobSettlementInput = typeof SymmyJobOperatorInputSchema.Encoded;
type Settlement = typeof SymmyJobOperatorInputSchema.Type;

const uuid = Schema.String.check(Schema.isUUID());
const EffectIdSchema = uuid.pipe(Schema.brand('SymmyJobEffectId'));
const ItemIdSchema = uuid.pipe(Schema.brand('SymmyJobItemId'));
const CallKeySchema = uuid.pipe(Schema.brand('SymmyOwnerCallKey'));
const InvocationIdSchema = uuid.pipe(Schema.brand('ActionInvocationId'));
const EffectKeySchema = Schema.String.pipe(Schema.brand('SymmyJobEffectKey'));
const ActionKeySchema = Schema.String.pipe(Schema.brand('ActionKey'));
const ItemKeySchema = Schema.String.pipe(Schema.brand('SymmyJobItemKey'));
/** A planned dependency; an absent item key names an effect of the same item. */
const DependencySchema = Schema.Struct({
  effectKey: EffectKeySchema,
  itemKey: Schema.OptionFromNullOr(ItemKeySchema),
});
export const SymmyReleasedJobEffectSchema = Schema.Struct({
  /** The owner Action the effect calls: alone under its effect id, or in a bulk call under that call's own key. */
  actionKey: ActionKeySchema,
  authContextRef: Schema.OptionFromNullOr(Schema.String),
  /** The key of the bulk call the effect was sent in; none when it was sent alone or not at all. */
  bulkCallKey: Schema.OptionFromNullOr(CallKeySchema),
  dependsOn: Schema.Array(DependencySchema),
  effectId: EffectIdSchema,
  effectKey: EffectKeySchema,
  executorPrincipalId: Schema.OptionFromNullOr(uuid),
  expiredClaim: Schema.Boolean,
  itemId: ItemIdSchema,
  noReceipt: Schema.Boolean,
  ownerInvocationId: Schema.OptionFromNullOr(InvocationIdSchema),
  requestHash: Schema.OptionFromNullOr(Schema.String),
  /** What the ledger stored of the resolved command the effect was sent as; none when it never resolved one. */
  sentCommand: Schema.OptionFromNullOr(Schema.Json),
  state: Schema.String,
  status: Schema.OptionFromNullOr(Schema.String),
  unclaimed: Schema.Boolean,
  version: Schema.Int,
});
export type SymmyReleasedJobEffect = typeof SymmyReleasedJobEffectSchema.Type;
export const SymmyReleasedJobItemSchema = Schema.Struct({ itemId: ItemIdSchema, itemKey: ItemKeySchema });
export type SymmyReleasedJobItem = typeof SymmyReleasedJobItemSchema.Type;

const accepted = new Set(['accepted_change', 'accepted_no_change', 'duplicate']);

/**
 * What the native worker would have settled each unfinished effect as, had it still run: an effect whose dependency
 * ends anything but accepted is `unsupported` (its owner context is missing), and every other unfinished effect is
 * withdrawn, `denied`. Settled effects keep their outcome.
 */
export const releasedJobSettlement = (
  effects: readonly SymmyReleasedJobEffect[],
  items: readonly SymmyReleasedJobItem[],
): ReadonlyMap<string, 'denied' | 'unsupported'> => {
  const itemIdOf = new Map(items.map(({ itemId, itemKey }) => [itemKey, itemId]));
  const byKey = new Map(effects.map((effect) => [`${effect.itemId}\u0000${effect.effectKey}`, effect]));
  const final = new Map<string, string>();
  const statusOf = (effect: SymmyReleasedJobEffect, visiting: ReadonlySet<string>): string => {
    const known = final.get(effect.effectId);
    if (known !== undefined) {
      return known;
    }
    if (effect.state === 'settled') {
      return Option.getOrElse(effect.status, () => 'unsupported');
    }
    const dependencies = effect.dependsOn.map(({ effectKey, itemKey }) =>
      byKey.get(
        `${Option.match(itemKey, { onNone: () => effect.itemId, onSome: (key) => itemIdOf.get(key) ?? '' })}\u0000${effectKey}`,
      ),
    );
    const next = new Set([...visiting, effect.effectId]);
    const rejected = dependencies.some(
      (dependency) =>
        dependency === undefined || next.has(dependency.effectId) || !accepted.has(statusOf(dependency, next)),
    );
    const status = rejected ? 'unsupported' : 'denied';
    final.set(effect.effectId, status);
    return status;
  };
  return new Map(
    effects.flatMap((effect) =>
      effect.state === 'settled'
        ? []
        : [[effect.effectId, statusOf(effect, new Set()) === 'unsupported' ? 'unsupported' : 'denied'] as const],
    ),
  );
};

/** The job, its genuine single-job admission, and the named execution delivery, which an operator released. */
const lockReleasedJob = Effect.fn('SymmyAdministration.lockReleasedJob')(function* lockReleasedJob(
  transaction: SymmyAdministrationTransaction,
  input: Settlement,
) {
  const jobs = yield* transaction
    .execute(
      sql`
      select j.admission_invocation_id as "admissionId", f.state as "fenceState",
        d.status = 'released' and d.claimed_by is null and d.claimed_at is null as released,
        i.status = 'succeeded' and i.action_key = 'integration.symmy.admit-symmy-job'
          and i.principal_id = j.principal_id
          and i.legal_entity_id is not distinct from j.legal_entity_id as "validAdmission",
        (select count(*)::int from symmy_integration.import_jobs other
          where other.tenant_id=j.tenant_id and other.admission_invocation_id=j.admission_invocation_id) as siblings,
        (select count(*)::int from core.outbox_messages other_message
          join core.outbox_deliveries other_delivery on other_delivery.outbox_message_id=other_message.outbox_message_id
          where other_message.tenant_id=j.tenant_id and other_message.producer_module_key='integration.symmy'
            and other_message.topic='integration.symmy.job-admitted.v1'
            and other_message.payload_json=jsonb_build_object('jobId',j.job_id::text)
            and other_delivery.status <> 'released') as "liveDeliveries"
      from symmy_integration.import_jobs j
      join core.action_invocations i on i.tenant_id=j.tenant_id
        and i.action_invocation_id=j.admission_invocation_id
      join core.source_execution_fences f on f.tenant_id=j.tenant_id
        and f.admission_invocation_id=j.admission_invocation_id
      join core.outbox_messages m on m.tenant_id=j.tenant_id and m.outbox_message_id=${input.outboxMessageId}::uuid
        and m.producer_module_key='integration.symmy' and m.topic='integration.symmy.job-admitted.v1'
        and m.payload_json=jsonb_build_object('jobId',j.job_id::text)
      join core.domain_events event on event.tenant_id=m.tenant_id and event.domain_event_id=m.domain_event_id
        and event.action_invocation_id=j.admission_invocation_id
      join core.outbox_deliveries d on d.outbox_message_id=m.outbox_message_id
        and d.worker_key='integration.symmy.execute-symmy-job' and d.consumer_module_key='integration.symmy'
      where j.tenant_id=${input.tenantId}::uuid and j.job_id=${input.jobId}::uuid
      for update of j,m,d
    `,
      'objects',
    )
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              admissionId: InvocationIdSchema,
              fenceState: Schema.String,
              liveDeliveries: Schema.Int,
              released: Schema.Boolean,
              siblings: Schema.Int,
              validAdmission: Schema.Boolean,
            }),
          ),
        ),
      ),
    );
  const [job] = jobs;
  if (
    jobs.length !== 1 ||
    job === undefined ||
    !job.validAdmission ||
    job.siblings !== 1 ||
    !job.released ||
    job.liveDeliveries !== 0 ||
    (job.fenceState !== 'open' && job.fenceState !== 'cancelled')
  ) {
    return yield* refused(
      'Only a job with its genuine admission whose every execution delivery an operator released may be settled',
    );
  }
  return job;
});

const lockUnfinishedEffects = Effect.fn('SymmyAdministration.lockUnfinishedEffects')(function* lockEffects(
  transaction: SymmyAdministrationTransaction,
  input: Settlement,
) {
  // One transaction connection answers one statement at a time; the effect rows are locked before the plan is read.
  const { effects, items } = yield* Effect.all(
    {
      effects: transaction
        .execute(
          sql`
      select e.effect_id as "effectId", e.effect_key as "effectKey", e.item_id as "itemId", e.state, e.version,
        e.outcome->>'status' as status, e.owner_auth_context_ref as "authContextRef",
        e.claim_token is not null and e.lease_until is not null and e.lease_until <= statement_timestamp() as "expiredClaim",
        e.claim_token is null and e.lease_until is null as unclaimed,
        e.owner_receipt is null as "noReceipt", e.owner_call->>'idempotencyKey' as "bulkCallKey", e.owner_invocation_id::text as "ownerInvocationId",
        e.effect#>>'{ref,operation,entrypointKey}' as "actionKey",
        e.owner_executor_principal_id::text as "executorPrincipalId", e.owner_request_hash as "requestHash",
        case when e.resolved_effect is not null then jsonb_build_object('command',e.resolved_effect#>>'{intent,_tag}',
          'product',e.resolved_effect#>'{intent,payload,productRef}','target',e.resolved_effect#>'{ref,originalTarget}',
          'tenantId',e.tenant_id::text) end as "sentCommand",
        coalesce((select jsonb_agg(case when jsonb_typeof(dependency)='string'
            then jsonb_build_object('effectKey',dependency#>>'{}','itemKey',null) else dependency end)
          from jsonb_array_elements(coalesce(e.effect->'dependsOn','[]'::jsonb)) dependency), '[]'::jsonb) as "dependsOn"
      from symmy_integration.job_effects e
      where e.tenant_id=${input.tenantId}::uuid and e.job_id=${input.jobId}::uuid
      order by e.effect_id for update
    `,
          'objects',
        )
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SymmyReleasedJobEffectSchema)))),
      items: transaction
        .execute(
          sql`
      select i->>'itemId' as "itemId", i->>'itemKey' as "itemKey"
      from symmy_integration.import_jobs j, jsonb_array_elements(j.execution_plan->'items') i
      where j.tenant_id=${input.tenantId}::uuid and j.job_id=${input.jobId}::uuid
    `,
          'objects',
        )
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SymmyReleasedJobItemSchema)))),
    },
    { concurrency: 1 },
  );
  const unfinished = effects.filter((effect) => effect.state !== 'settled');
  if (
    unfinished.length === 0 ||
    effects.some((effect) => !effect.unclaimed && !(effect.state === 'attempting' && effect.expiredClaim)) ||
    unfinished.some(
      (effect) =>
        (effect.state !== 'planned' && effect.state !== 'indeterminate' && effect.state !== 'attempting') ||
        !effect.noReceipt,
    )
  ) {
    return yield* refused(
      'No active claim or unfinished owner receipt may remain; expired attempts require the exact answer of their owner',
    );
  }
  return { effects, items, unfinished };
});

/**
 * An owner invocation as one unfinished effect sees it. A bulk call is one invocation of several effects, so it stands
 * here once for each of them, with that effect's own answer: an item the owner completed is its committed result, an
 * item it refused is its rejection, and an item it rolled back says that it wrote nothing.
 */
export const SymmyReleasedJobInvocationSchema = Schema.Struct({
  actionInvocationId: InvocationIdSchema,
  actionKey: ActionKeySchema,
  authContextRef: Schema.OptionFromNullOr(Schema.String),
  /** The whole answer of a committed bulk call to the effect. */
  bulkAnswer: Schema.OptionFromNullOr(Schema.Json),
  /** What Pricing's committed reply states a Price definition did; one saved before it stated this has none. */
  change: Schema.OptionFromNullOr(Schema.String),
  /** What the owner's committed reply states as `changed`, when it states one. */
  changed: Schema.OptionFromNullOr(Schema.Boolean),
  effectId: EffectIdSchema,
  /** The effect id of a call made for the effect alone, or the key of the bulk call that carried it. */
  idempotencyKey: CallKeySchema,
  /** The owner stored no result of the effect: no reply, or a bulk reply that refuses its item. */
  noReply: Schema.Boolean,
  /** The `outcome` the owner's committed reply names, when it names one. */
  outcome: Schema.OptionFromNullOr(Schema.String),
  principalId: Schema.OptionFromNullOr(uuid),
  requestHash: Schema.OptionFromNullOr(Schema.String),
  /** What became of the effect in it: Core's status of the call, or `rejected` or `rolled_back` for a bulk item. */
  status: Schema.String,
  uncompleted: Schema.Boolean,
});
export type SymmyReleasedJobInvocation = typeof SymmyReleasedJobInvocationSchema.Type;
type CommittedStatus = SymmyProvenAnswer['status'];
interface ReleasedJobOwnerCalls {
  /** Per reconciled effect id: the owner invocation that committed it and the result its reply states. */
  readonly reconciled: ReadonlyMap<string, { readonly invocationId: string; readonly status: CommittedStatus }>;
  /** Per effect id its owner refused in a bulk call for another reason than a denial: what the refusal settles it as. */
  readonly refused: ReadonlyMap<string, CommittedStatus>;
  readonly rejectedInvocationIds: readonly string[];
  /** Owner invocations still received and uncompleted, which the cancelled admission fence keeps from committing. */
  readonly uncommitted: readonly string[];
}

/** The owners whose bulk answers are read whole, because they state what was done in fields of their own. */
const itemOwners: ReadonlySet<string> = new Set(['commerce.catalog', 'commerce.inventory']);
/** What each answer of Pricing settles a Price as. One that is not here does not say what became of the Price. */
const priceOutcomeStatus = new Map<string, CommittedStatus>([
  ['PRICE_REVISION_CREATED', 'accepted_change'],
  ['PRICE_REVISION_UNCHANGED', 'accepted_no_change'],
  ['PRICE_SOURCE_ASSERTION_KNOWN_INVALID', 'invalid'],
  ['PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD', 'unresolved'],
]);
/** An accepted definition states in `change` what it did. */
const priceChangeStatus = new Map<string, CommittedStatus>([
  ['CREATED', 'accepted_change'],
  ['REUSED', 'accepted_no_change'],
  ['REVISED', 'accepted_change'],
]);

/** What the answer of a bulk Catalog or Inventory call proves of the effect; no other call has such an answer. */
const provenInBulk = (
  { actionKey, bulkCallKey, effectId, sentCommand }: SymmyReleasedJobEffect,
  { actionInvocationId, bulkAnswer }: SymmyReleasedJobInvocation,
): Option.Option<SymmyProvenAnswer> => {
  const bulk = symmyBulkOwnerOperationOf(actionKey);
  return bulk === undefined || Option.isNone(bulkCallKey)
    ? Option.none()
    : bulkAnswer.pipe(
        Option.filter(Schema.is(Schema.Struct({ itemKey: Schema.Literal(effectId) }))),
        Option.flatMap((answer) => symmyProvenAnswer(bulk, answer, actionInvocationId, sentCommand)),
      );
};
const answersByItem = ({ actionKey, bulkCallKey }: SymmyReleasedJobEffect) =>
  Option.isSome(bulkCallKey) && itemOwners.has(symmyBulkOwnerOperationOf(actionKey)?.moduleId ?? '');

/**
 * What a committed reply settles its effect as, the way the worker reads it. Pricing names an outcome where the other
 * owners state `changed`; a Price it holds or finds invalid is its answer, and no Price was written. None is a reply
 * that does not say what became of the effect.
 */
const committedStatus = (
  effect: SymmyReleasedJobEffect,
  invocation: SymmyReleasedJobInvocation,
): Option.Option<CommittedStatus> => {
  const { actionKey } = effect;
  const { change, changed, outcome } = invocation;
  if (answersByItem(effect)) {
    return provenInBulk(effect, invocation).pipe(
      Option.filter(({ completed }) => completed),
      Option.map(({ status }) => status),
    );
  }
  if (actionKey !== 'commerce.pricing.define-price' && actionKey !== 'commerce.pricing.revise-price') {
    return changed.pipe(Option.map((stated) => (stated ? 'accepted_change' : 'accepted_no_change')));
  }
  return Option.contains(outcome, 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED')
    ? change.pipe(Option.flatMap((stated) => Option.fromUndefinedOr(priceChangeStatus.get(stated))))
    : outcome.pipe(Option.flatMap((stated) => Option.fromUndefinedOr(priceOutcomeStatus.get(stated))));
};

/** The Action and the key an effect was sent under, or none when the Action has no bulk form to be sent in. */
const sentAs = (effect: SymmyReleasedJobEffect) =>
  Option.match(effect.bulkCallKey, {
    onNone: () => Option.some<SentCall>({ actionKey: effect.actionKey, idempotencyKey: effect.effectId }),
    onSome: (idempotencyKey) =>
      Option.fromUndefinedOr(symmyBulkOwnerOperationOf(effect.actionKey)).pipe(
        Option.map(({ actionKey }): SentCall => ({ actionKey, idempotencyKey })),
      ),
  });
interface SentCall {
  readonly actionKey: string;
  readonly idempotencyKey: string;
}
const sentUnder = (effect: SymmyReleasedJobEffect, invocation: SymmyReleasedJobInvocation) =>
  Option.exists(sentAs(effect), ({ idempotencyKey }) => idempotencyKey === invocation.idempotencyKey);
const sentToAction = (effect: SymmyReleasedJobEffect, invocation: SymmyReleasedJobInvocation) =>
  Option.exists(sentAs(effect), ({ actionKey }) => actionKey === invocation.actionKey);

/**
 * The commands whose refusal the worker settles as a denial: the pinned Party create, and a Price definition, whose
 * every refusal says that no Price was written.
 */
const isDeniedByRefusal = ({ actionKey, dependsOn, effectKey }: SymmyReleasedJobEffect) =>
  actionKey === 'commerce.pricing.define-price' ||
  (actionKey === 'party.registry.create-party' && effectKey === 'party-create' && dependsOn.length === 0);

/**
 * Whether an invocation was made under the authority its effect pinned. A pinned authority always decides. A bulk call
 * always pins one, and so did a worker that died holding its claim after it sent: only an effect sent alone, whose
 * worker let go of it, may have none, because an earlier release did not record it.
 */
const underPinnedAuthority = (effect: SymmyReleasedJobEffect, invocation: SymmyReleasedJobInvocation) =>
  Option.match(effect.authContextRef, {
    onNone: () => Option.isNone(effect.bulkCallKey) && effect.state !== 'attempting',
    onSome: (pinned) =>
      Option.contains(invocation.authContextRef, pinned) &&
      Option.isSome(effect.executorPrincipalId) &&
      Option.isSome(effect.requestHash),
  });

/** Called only after matching the effect, its call key, executor and request hash in the same tenant. */
const isTerminalRejection = (effect: SymmyReleasedJobEffect, invocation: SymmyReleasedJobInvocation) =>
  isDeniedByRefusal(effect) &&
  sentToAction(effect, invocation) &&
  invocation.status === 'rejected' &&
  !invocation.uncompleted &&
  invocation.noReply &&
  Option.isNone(invocation.changed) &&
  effect.noReceipt &&
  Option.isNone(effect.ownerInvocationId) &&
  Option.isSome(effect.executorPrincipalId) &&
  Option.isSome(effect.requestHash) &&
  Option.isSome(effect.authContextRef) &&
  effect.authContextRef.value === Option.getOrNull(invocation.authContextRef) &&
  ((effect.state === 'indeterminate' && effect.unclaimed) || (effect.state === 'attempting' && effect.expiredClaim));

/**
 * What an item a bulk Catalog or Inventory call refused settles as; that owner wrote nothing of it. Called, as above,
 * only for the exact pinned call.
 */
const refusedStatus = (effect: SymmyReleasedJobEffect, invocation: SymmyReleasedJobInvocation) =>
  answersByItem(effect) &&
  invocation.status === 'rejected' &&
  !invocation.uncompleted &&
  effect.noReceipt &&
  Option.isNone(effect.ownerInvocationId)
    ? provenInBulk(effect, invocation).pipe(
        Option.filter(({ completed }) => !completed),
        Option.map(({ status }) => status),
      )
    : Option.none<CommittedStatus>();

/**
 * What the owner invocations of the unfinished effects allow. One made exactly as its effect recorded it (the
 * effect's Action, executor and request, and the authority of a bulk call) that committed a reply stating what it did settles the effect as the worker's
 * recovery would have. A terminal refusal of the pinned Party create or of a Price definition is a denial, even if the final worker died
 * holding its now expired claim. An item Catalog or Inventory refused in the pinned call settles as that refusal does in
 * the worker. One still received and uncompleted stays behind the cancelled fence. Anything else
 * (a different, failed or second invocation, a committed reply that does not state it, a recorded invocation Core does not
 * hold) is none: its receipt must be reconciled by hand. So is an expired claim without the owner's own answer to it.
 */
export const releasedJobOwnerCalls = (
  unfinished: readonly SymmyReleasedJobEffect[],
  found: readonly SymmyReleasedJobInvocation[],
): Option.Option<ReleasedJobOwnerCalls> => {
  const effectOf = (invocation: SymmyReleasedJobInvocation) =>
    Option.fromNullishOr(unfinished.find(({ effectId }) => effectId === invocation.effectId)).pipe(
      Option.filter(
        (effect) =>
          sentUnder(effect, invocation) &&
          sentToAction(effect, invocation) &&
          underPinnedAuthority(effect, invocation) &&
          Option.getOrNull(invocation.principalId) === Option.getOrNull(effect.executorPrincipalId) &&
          Option.getOrNull(invocation.requestHash) === Option.getOrNull(effect.requestHash),
      ),
    );
  // A call answers an effect once. Two answers contradict each other, or their reply cannot be read, whatever they say;
  // so this comes before a rolled back one is left out.
  if (new Set(found.map(({ effectId }) => effectId)).size !== found.length) {
    return Option.none();
  }
  // An item the pinned call rolled back is no invocation of its effect: the owner says it wrote nothing of it.
  const isRolledBack = (invocation: SymmyReleasedJobInvocation) =>
    invocation.status === 'rolled_back' && !invocation.uncompleted && Option.isSome(effectOf(invocation));
  const rolledBack = new Set<string>(
    found.flatMap((invocation) => (isRolledBack(invocation) ? [invocation.effectId] : [])),
  );
  const invocations = found.filter((invocation) => !isRolledBack(invocation));
  const committed = invocations.flatMap((invocation) =>
    Option.toArray(
      effectOf(invocation).pipe(
        Option.filter(
          (effect) =>
            invocation.status === 'succeeded' &&
            !invocation.uncompleted &&
            Option.match(effect.ownerInvocationId, {
              onNone: () => true,
              onSome: (recorded) => recorded === invocation.actionInvocationId,
            }),
        ),
        Option.flatMap((effect) =>
          committedStatus(effect, invocation).pipe(
            Option.map((status) => ({
              effectId: effect.effectId,
              invocationId: invocation.actionInvocationId,
              status,
            })),
          ),
        ),
      ),
    ),
  );
  const uncommitted = invocations.flatMap((invocation) =>
    Option.toArray(
      effectOf(invocation).pipe(
        Option.filter(
          (effect) =>
            invocation.status === 'received' && invocation.uncompleted && Option.isNone(effect.ownerInvocationId),
        ),
        Option.as(invocation.actionInvocationId),
      ),
    ),
  );
  const reconciled = new Map(
    committed.map(({ effectId, invocationId, status }) => [effectId, { invocationId, status }]),
  );
  const rejected = new Map<string, string>();
  const refusedAs = new Map<string, CommittedStatus>();
  for (const invocation of invocations) {
    if (invocation.status !== 'rejected') {
      continue;
    }
    const effect = Option.getOrUndefined(effectOf(invocation));
    if (effect === undefined) {
      return Option.none();
    }
    const status = refusedStatus(effect, invocation);
    if (Option.isSome(status)) {
      refusedAs.set(effect.effectId, status.value);
    } else if (!isTerminalRejection(effect, invocation)) {
      return Option.none();
    }
    rejected.set(effect.effectId, invocation.actionInvocationId);
  }
  return committed.length + uncommitted.length + rejected.size === invocations.length &&
    unfinished.every(
      (effect) =>
        (effect.state !== 'attempting' ||
          rejected.has(effect.effectId) ||
          reconciled.has(effect.effectId) ||
          rolledBack.has(effect.effectId)) &&
        (Option.isNone(effect.ownerInvocationId) || reconciled.has(effect.effectId)),
    )
    ? Option.some({
        reconciled,
        refused: refusedAs,
        rejectedInvocationIds: [...new Set(rejected.values())],
        uncommitted: [...new Set(uncommitted)],
      })
    : Option.none();
};

/** What one committed bulk call of the job's delivery says of one effect, or none when its reply names no answer. */
export const SymmyCommittedBulkAnswerSchema = Schema.Struct({
  effectId: Schema.OptionFromNullOr(Schema.String.pipe(Schema.brand('SymmyBulkItemKey'))),
  outcome: Schema.OptionFromNullOr(Schema.String),
  /** The outcome the owner's result of the item names, when it names one. */
  resultOutcome: Schema.OptionFromNullOr(Schema.String),
});
export type SymmyCommittedBulkAnswer = typeof SymmyCommittedBulkAnswerSchema.Type;
/** The item answers and the results after which the owner holds nothing of the effect. */
const wroteNothing = new Set(['REFUSED', 'UNAVAILABLE']);
const resultWroteNothing = new Set(['PRICE_SOURCE_ASSERTION_KNOWN_INVALID', 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD']);
const saysNothingWritten = ({ outcome, resultOutcome }: SymmyCommittedBulkAnswer) =>
  Option.exists(outcome, (stated) => wroteNothing.has(stated)) ||
  (Option.contains(outcome, 'COMPLETED') && Option.exists(resultOutcome, (stated) => resultWroteNothing.has(stated)));

/**
 * Whether an owner may have written an effect this settlement would report as not accepted. An older worker takes the
 * effects out of a committed bulk call once Core no longer answers with its saved reply, which is after some days even
 * while the reply is still stored, and sends them again. The first call stands as committed whatever the later one says:
 * an owner judges a resend by what holds then, so a Price it wrote can come back as held, invalid or refused. A call
 * whose reply cannot be read may have written any of them.
 */
export const mayBeWrittenElsewhere = (
  unfinished: readonly SymmyReleasedJobEffect[],
  reconciled: ReleasedJobOwnerCalls['reconciled'],
  answers: readonly SymmyCommittedBulkAnswer[],
): boolean => {
  const notAccepted = new Set(
    unfinished.flatMap(({ actionKey, effectId }) =>
      symmyBulkOwnerOperationOf(actionKey) === undefined || accepted.has(reconciled.get(effectId)?.status ?? '')
        ? []
        : [String(effectId)],
    ),
  );
  return (
    notAccepted.size > 0 &&
    answers.some((answer) =>
      Option.match(answer.effectId, {
        onNone: () => true,
        onSome: (id) => notAccepted.has(id) && !saysNothingWritten(answer),
      }),
    )
  );
};

/**
 * Refuses the settlement when a committed bulk call of the released delivery may have written an effect it would report
 * as not accepted. A call names the delivery it was sent for, whatever the rows of its effects name now. Core has no
 * index of that name: the unique index of the keys narrows the read to the bulk Actions of the Tenant.
 */
const refuseForgottenCalls = Effect.fn('SymmyAdministration.refuseForgottenCalls')(function* refuseForgottenCalls(
  transaction: SymmyAdministrationTransaction,
  input: Settlement,
  unfinished: readonly SymmyReleasedJobEffect[],
  reconciled: ReleasedJobOwnerCalls['reconciled'],
) {
  const sentInBulk = unfinished.flatMap(({ actionKey, effectId }) => {
    const bulk = symmyBulkOwnerOperationOf(actionKey);
    return bulk === undefined ? [] : [{ actionKey: bulk.actionKey, effectId }];
  });
  if (sentInBulk.length === 0) {
    return yield* Effect.void;
  }
  const actionKeys = [...new Set(sentInBulk.map(({ actionKey }) => actionKey))];
  const effectIds = sentInBulk.map(({ effectId }) => effectId);
  const answers = yield* transaction
    .execute(
      sql`
      select item->>'itemKey' as "effectId", item->>'outcome' as outcome,
        item#>>'{result,outcome}' as "resultOutcome"
      from core.outbox_deliveries d
      join core.action_invocations i on i.tenant_id=${input.tenantId}::uuid
        and i.auth_context_ref='job:'||d.worker_key||':run:'||d.outbox_delivery_id::text
      left join lateral jsonb_array_elements(case when i.committed_reply_json->>'kind'='result'
          and jsonb_typeof(i.committed_reply_json#>'{encoded,items}')='array'
        then i.committed_reply_json#>'{encoded,items}' else '[]'::jsonb end) item on true
      where d.outbox_message_id=${input.outboxMessageId}::uuid
        and d.worker_key='integration.symmy.execute-symmy-job'
        and i.action_key = any(${`{${actionKeys.join(',')}}`}::text[])
        and i.idempotency_key is not null and i.status='succeeded'
        and (item->>'itemKey' is null or item->>'itemKey' = any(${`{${effectIds.join(',')}}`}::text[]))
    `,
      'objects',
    )
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SymmyCommittedBulkAnswerSchema))));
  return mayBeWrittenElsewhere(unfinished, reconciled, answers)
    ? yield* refused(
        'An owner committed a call of this job that may have written an effect left unaccepted; reconcile what it wrote',
      )
    : yield* Effect.void;
});

/** The outcome the worker would have stored: the owner's committed result, else the withdrawal it settles as. */
const releasedEffectOutcome = (
  withdrawal: 'denied' | 'unsupported' | undefined,
  committed: CommittedStatus | undefined,
) => {
  if (committed === 'duplicate') {
    return sql`jsonb_build_object('effectId',effect_id::text,'originalStatus','accepted_change','owner',effect#>>'{ref,operation,moduleId}','status','duplicate')`;
  }
  if (committed !== undefined) {
    return sql`jsonb_build_object('effectId',effect_id::text,'owner',effect#>>'{ref,operation,moduleId}','status',${committed}::text)`;
  }
  return withdrawal === 'unsupported'
    ? sql`jsonb_build_object('owner',effect#>>'{ref,operation,moduleId}','reason','missing_context','status','unsupported')`
    : sql`jsonb_build_object('effectId',effect_id::text,'owner',effect#>>'{ref,operation,moduleId}','status','denied')`;
};

/**
 * Settles what is left of a Symmy job whose execution delivery an operator released: a released delivery is
 * terminal, so the native worker never runs the job again and its unfinished effects would stay open for good. The
 * admission fence is cancelled first, so no owner can commit any of them afterwards. An effect whose owner call
 * committed exactly as the effect recorded it settles from the owner's committed reply, as the worker's recovery would
 * have, a Price Pricing held or found invalid included. An item Catalog or Inventory refused in it settles as that
 * refusal. Except for those and a proven rejection of a Party create or a Price definition, any other ended or differing
 * call refuses settlement. Each other effect settles as `unsupported` behind a dependency that
 * did not succeed, otherwise `denied`. A bulk call is read item by item, each for its own effect. Accepted work, Core invocations and every Outbox row stay as they are. The
 * caller MUST propagate failure to roll back its transaction.
 */
export const settleReleasedSymmyJob = Effect.fn('SymmyAdministration.settleReleasedJob')(function* settle(
  transaction: SymmyAdministrationTransaction,
  rawInput: SymmyReleasedJobSettlementInput,
) {
  const input = yield* Schema.decodeUnknownEffect(SymmyJobOperatorInputSchema, { onExcessProperty: 'error' })(
    rawInput,
  ).pipe(Effect.mapError(schemaRefusal('An exact job, delivery, tenant and bounded operator reason are required')));
  const recordedBy = yield* requireNativeAdministrator(transaction);
  const job = yield* lockReleasedJob(transaction, input);
  const { effects, items, unfinished } = yield* lockUnfinishedEffects(transaction, input);
  yield* cancelAdmissionFence(transaction, input.tenantId, job.admissionId);
  // A new READ COMMITTED observation AFTER the barrier includes every commit the cancellation waited for.
  const effectIds = unfinished.map(({ effectId }) => effectId);
  const invocations = yield* transaction
    .execute(
      sql`
      select i.action_invocation_id as "actionInvocationId", i.action_key as "actionKey", i.idempotency_key as "idempotencyKey",
        e.effect_id as "effectId", i.principal_id::text as "principalId", i.request_hash as "requestHash",
        case answer.outcome when 'REFUSED' then 'rejected' when 'UNAVAILABLE' then 'rolled_back' else i.status end as status,
        i.auth_context_ref as "authContextRef",
        i.committed_reply_json is null or answer.outcome is not distinct from 'REFUSED' as "noReply",
        i.completed_at is null as uncompleted,
        case when i.committed_reply_json->>'kind' = 'result' and jsonb_typeof(answer.result->'changed') = 'boolean'
          then (answer.result->>'changed')::boolean end as changed,
        case when i.committed_reply_json->>'kind' = 'result' then answer.result->>'change' end as change,
        case when i.committed_reply_json->>'kind' = 'result' then answer.result->>'outcome' end as outcome,
        case when i.committed_reply_json->>'kind' = 'result' then answer.item end as "bulkAnswer"
      from symmy_integration.job_effects e
      join core.action_invocations i on i.tenant_id = e.tenant_id
        and i.idempotency_key in (e.effect_id::text, e.owner_call->>'idempotencyKey')
      left join lateral (
        select null::text as outcome, i.committed_reply_json->'encoded' as result, null::jsonb as item
          where i.idempotency_key = e.effect_id::text
        union all
        select item->>'outcome', item->'result', item
          from jsonb_array_elements(case when jsonb_typeof(i.committed_reply_json#>'{encoded,items}') = 'array'
            then i.committed_reply_json#>'{encoded,items}' else '[]'::jsonb end) item
          where i.idempotency_key <> e.effect_id::text and item->>'itemKey' = e.effect_id::text
      ) answer on true
      where e.tenant_id=${input.tenantId}::uuid and e.job_id=${input.jobId}::uuid
        and e.effect_id = any(${`{${effectIds.join(',')}}`}::uuid[])
    `,
      'objects',
    )
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SymmyReleasedJobInvocationSchema))));
  const ownerCalls = Option.getOrUndefined(releasedJobOwnerCalls(unfinished, invocations));
  if (ownerCalls === undefined) {
    return yield* refused(
      'An owner invocation ended, differs or committed without a change result; reconcile its receipt instead of settling',
    );
  }
  const { reconciled, refused: refusedAs, rejectedInvocationIds, uncommitted } = ownerCalls;
  const answeredAs = (effectId: string) => reconciled.get(effectId)?.status ?? refusedAs.get(effectId);
  yield* refuseForgottenCalls(transaction, input, unfinished, reconciled);
  // A reconciled effect counts as the dependency its owner's answer makes it.
  const settlement = releasedJobSettlement(
    effects.map((effect) => {
      const status = answeredAs(effect.effectId);
      return status === undefined ? effect : { ...effect, state: 'settled', status: Option.some<string>(status) };
    }),
    items,
  );
  // One statement at a time on the transaction connection, each guarded by the version it locked.
  yield* Effect.forEach(
    unfinished,
    Effect.fnUntraced(function* settleEffect(effect) {
      const committed = reconciled.get(effect.effectId);
      const outcome = releasedEffectOutcome(settlement.get(effect.effectId), answeredAs(effect.effectId));
      const changed = yield* transaction.execute(
        sql`
      update symmy_integration.job_effects set state='settled', outcome=${outcome}, version=version+1,
        claim_token=null, lease_until=null,
        owner_invocation_id=${committed?.invocationId ?? null}::uuid
      where tenant_id=${input.tenantId}::uuid and job_id=${input.jobId}::uuid
        and effect_id=${effect.effectId}::uuid and state=${effect.state} and version=${effect.version}
        and ((claim_token is null and lease_until is null) or
          (state='attempting' and claim_token is not null and lease_until <= statement_timestamp()))
        and owner_receipt is null
        and owner_invocation_id is not distinct from ${Option.getOrNull(effect.ownerInvocationId)}::uuid
      returning effect_id
    `,
        'objects',
      );
      if (changed.length !== 1) {
        return yield* refused('An unfinished effect changed before the settlement decision');
      }
      return yield* Effect.void;
    }),
    { concurrency: 1, discard: true },
  );
  const outcomeOf = (wanted: 'denied' | 'unsupported') =>
    unfinished.flatMap(({ effectId }) => (settlement.get(effectId) === wanted ? [effectId] : []));
  const evidence = {
    ...input,
    acceptedReceiptsRetained: true,
    admissionId: job.admissionId,
    deniedEffectIds: outcomeOf('denied'),
    disposition: 'PERMANENT_EXECUTION_DENIAL',
    outboxUnchanged: true,
    reconciledEffectIds: [...reconciled.keys()],
    reconciledInvocationIds: [...new Set([...reconciled.values()].map(({ invocationId }) => invocationId))],
    recordedBy,
    refusedEffectIds: [...refusedAs.keys()],
    rejectedInvocationIds,
    uncommittedInvocationIds: uncommitted,
    unsupportedEffectIds: outcomeOf('unsupported'),
  };
  const evidenceJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(evidence).pipe(
    Effect.mapError(schemaRefusal('The exact operator evidence could not be encoded')),
  );
  yield* transaction.execute(sql`
      insert into core.audit_events
        (tenant_id,principal_id,action_invocation_id,auth_method,event_type,audit_profile,outcome,
          outcome_stage,outcome_code,target_module_key,target_resource_type,target_resource_id,evidence_json)
      values (${input.tenantId}::uuid,null,null,'system','integration.symmy.job.operator-settled',
        'sensitive','succeeded','system','released_job_remainder_permanently_denied',
        'integration.symmy','integration.symmy.import-job',${input.jobId},${evidenceJson}::jsonb)
    `);
  return {
    admissionId: job.admissionId,
    denied: evidence.deniedEffectIds.length,
    jobId: input.jobId,
    reconciled: reconciled.size,
    refused: refusedAs.size,
    uncommittedInvocations: uncommitted.length,
    unsupported: evidence.unsupportedEffectIds.length,
  };
});
