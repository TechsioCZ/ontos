import { computeActionRequestHash } from '@app/core-runtime/actions/canonical-value-hash';
import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import {
  definePricesBulkRequestIdentity,
  prepareDefinePriceOriginalRequestIdentity,
} from '@app/pricing/source-request-identity';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import type { PgClient } from '@effect/sql-pg';
import { Effect, Schema } from 'effect';

export const definePriceAction = 'commerce.pricing.define-price';
export const definePricesBulkAction = 'commerce.pricing.define-prices-bulk';

const uuid = Schema.String.check(Schema.isUUID());
/** A Price effect and the owner call it settled in. */
export const PriceCallSchema = Schema.Struct({
  actionInvocationId: uuid.pipe(Schema.brand('SymmyPriceCallInvocationId')),
  effectId: uuid.pipe(Schema.brand('SymmyPriceEffectId')),
});
interface PriceEffect {
  readonly jobId: string;
  readonly tenantId: string;
}

/** The one Price effect of a job, the committed bulk call it was sent in, and the id its owner rows carry. */
export const readPriceCall = Effect.fn('SymmyC14Price.readCall')(function* readPriceCall(
  admin: PgClient.PgClient,
  { jobId, tenantId }: PriceEffect,
) {
  const [call] = yield* admin`select i.action_invocation_id as "actionInvocationId",e.effect_id as "effectId"
    from symmy_integration.job_effects e join core.action_invocations i on i.tenant_id=e.tenant_id
      and i.action_invocation_id=e.owner_invocation_id and i.principal_id=e.owner_executor_principal_id
      and i.auth_context_ref=e.owner_auth_context_ref and i.request_hash=e.owner_request_hash
      and i.idempotency_key=e.owner_call->>'idempotencyKey'
      and e.owner_call->'effectIds'=jsonb_build_array(e.effect_id::text)
    where e.tenant_id=${tenantId} and e.job_id=${jobId} and e.effect_key='price-define' and e.state='settled'
      and i.action_key=${definePricesBulkAction} and i.status='succeeded'`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([PriceCallSchema]))),
  );
  return { ...call, itemInvocationId: bulkOwnerActionItemInvocationId(call.actionInvocationId, call.effectId) };
});

const SentPriceSchema = Schema.Struct({
  legalEntityId: uuid.pipe(Schema.brand('SymmyPriceCompanyId')),
  payload: Schema.Json,
  principalId: uuid.pipe(Schema.brand('SymmyPriceExecutorId')),
  requestHash: Schema.String,
});

/** The hash the previous release's worker and Core kept for this Price, sent alone by the same executor. */
const singleRequestHash = Effect.fn('SymmyC14Price.singleRequestHash')(function* singleRequestHash(
  admin: PgClient.PgClient,
  tenantId: string,
  { actionInvocationId, effectId }: typeof PriceCallSchema.Type,
) {
  const [sent] = yield* admin`select i.legal_entity_id as "legalEntityId",i.principal_id as "principalId",
      i.request_hash as "requestHash",coalesce(e.resolved_effect,e.effect)#>'{intent,payload}' as payload
    from core.action_invocations i join symmy_integration.job_effects e on e.tenant_id=i.tenant_id
      and e.owner_invocation_id=i.action_invocation_id
    where i.tenant_id=${tenantId} and i.action_invocation_id=${actionInvocationId} and e.effect_id=${effectId}`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([SentPriceSchema]))),
  );
  const { legalEntityId, payload, principalId, requestHash } = sent;
  // The same facts give the hash Core stored for the bulk call, so the single hash is made from what was really sent.
  const bulkIdentity = yield* definePricesBulkRequestIdentity({ items: [{ itemKey: effectId, payload }] });
  yield* Schema.decodeUnknownEffect(Schema.Literal(requestHash))(
    computeActionRequestHash({ ...bulkIdentity, principal: { legalEntityId, principalId, tenantId } }),
  );
  const command = yield* Schema.decodeUnknownEffect(DefinePricePayloadSchema)(payload);
  const single = yield* prepareDefinePriceOriginalRequestIdentity(command, { principalId, tenantId }, legalEntityId);
  return single.requestHash;
});

/** Each statement must change exactly the one row it is about. */
const changedOne = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ changed: Schema.Literal(1) })]));

/**
 * A Price the previous release defined: its worker sent every Price alone, under the effect id, and Pricing's receipt
 * names that invocation. Such history stays recoverable by the receipt read, which no bulk call is, so the suites that
 * prove the read turn a job's committed call of one Price into it: the single Action, its key, its request hash and its
 * reply, and an effect that knows of no call. The Price itself and what it proves stay as the owner wrote them.
 */
export const recordPreviousReleasePrice = Effect.fn('SymmyC14Price.recordPreviousRelease')(
  function* recordPreviousReleasePrice(admin: PgClient.PgClient, effect: PriceEffect) {
    const { tenantId } = effect;
    const call = yield* readPriceCall(admin, effect);
    const { actionInvocationId, effectId, itemInvocationId } = call;
    const requestHash = yield* singleRequestHash(admin, tenantId, call);
    yield* admin.withTransaction(
      Effect.gen(function* rewriteHistory() {
        // The receipts are append-only for every writer but this disposable database's own superuser.
        yield* admin`set local session_replication_role = replica`;
        yield* admin`update core.action_invocations set action_key=${definePriceAction},idempotency_key=${effectId},
            request_hash=${requestHash},
            committed_reply_json=jsonb_set(committed_reply_json,'{encoded}',committed_reply_json#>'{encoded,items,0,result}')
          where tenant_id=${tenantId} and action_invocation_id=${actionInvocationId}
            and committed_reply_json->>'kind'='result' and jsonb_array_length(committed_reply_json#>'{encoded,items}')=1
            and committed_reply_json#>>'{encoded,items,0,outcome}'='COMPLETED'
          returning 1 as changed`.pipe(Effect.flatMap(changedOne));
        yield* admin`update symmy_integration.job_effects set owner_call=null,owner_request_hash=${requestHash}
          where tenant_id=${tenantId} and job_id=${effect.jobId} and effect_id=${effectId}
          returning 1 as changed`.pipe(Effect.flatMap(changedOne));
        yield* admin`update pricing.price_fee_action_invocation_claims set action_invocation_id=${actionInvocationId}
          where tenant_id=${tenantId} and action_invocation_id=${itemInvocationId}
          returning 1 as changed`.pipe(Effect.flatMap(changedOne));
        yield* admin`update pricing.price_fee_action_result_receipts set action_invocation_id=${actionInvocationId}
          where tenant_id=${tenantId} and action_invocation_id=${itemInvocationId} and action_kind='DEFINE_PRICE'
          returning 1 as changed`.pipe(Effect.flatMap(changedOne));
      }),
    );
  },
);
