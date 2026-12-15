import { Effect } from 'effect';
import type { Statement } from 'effect/sql';

import { discoveryProjectionWorker } from '../../../verticals/commerce-search/src/projection/run/registration.ts';

interface RefusalInput {
  readonly admin: Statement.Constructor;
  readonly correlationId: string;
  readonly idempotencyKey: string;
  readonly legalEntityId: string;
  readonly staffPrincipalId: string;
  readonly tenantId: string;
}

interface Snapshot {
  readonly denied: boolean | null;
  readonly events: string;
  readonly messages: string;
  readonly queues: string;
  readonly seller_history: boolean;
  readonly succeeded: boolean;
}

// The wake records the invocation and seller, not the work kind. The host completes ENROLL first.
export const discoveryRebuildRefusalStatement = (input: RefusalInput) => {
  const { producerModuleKey, topic } = discoveryProjectionWorker;
  return input.admin<Snapshot>`
    with wakes as (
      select domain_event_id, action_invocation_id, legal_entity_id, producer_module_key
      from core.domain_events where tenant_id = ${input.tenantId} and event_type = ${topic}
    ), messages as (
      select outbox_message_id, domain_event_id, producer_module_key, payload_json
      from core.outbox_messages where tenant_id = ${input.tenantId} and topic = ${topic}
    ), runners as (
      select selling_legal_entity_id, requested from commerce_search.projection_runners
      where tenant_id = ${input.tenantId}
    )
    select (
      select i.status = 'rejected' and i.completed_at is not null and i.legal_entity_id = ${input.legalEntityId}
        and i.action_key = 'commerce.search.request-search-projection-work' and i.auth_method = 'api_key'
        and i.principal_id = ${input.staffPrincipalId} and i.impersonated_by_principal_id is null
        and a.principal_id = i.principal_id and a.auth_binding_id = i.auth_binding_id
        and a.legal_entity_id = i.legal_entity_id and a.outcome = 'denied' and a.outcome_stage = 'authz'
        and a.outcome_code = 'spicedb_permission_denied' and a.evidence_json->>'actionKey' = i.action_key
      from core.action_invocations i
      left join core.audit_events a on a.tenant_id = i.tenant_id and a.action_invocation_id = i.action_invocation_id
        and a.event_type = 'action.rejected'
      where i.tenant_id = ${input.tenantId} and i.correlation_id = ${input.correlationId}
        and i.idempotency_key = ${input.idempotencyKey}
    ) as denied,
      array(select domain_event_id from wakes order by domain_event_id)::text as events,
      array(select outbox_message_id from messages order by outbox_message_id)::text as messages,
      array(select jsonb_build_array(selling_legal_entity_id, requested) from runners
        order by selling_legal_entity_id)::text as queues,
      exists (
        select 1 from wakes e join messages m using (domain_event_id)
        join core.action_invocations i on i.action_invocation_id = e.action_invocation_id
          and i.tenant_id = ${input.tenantId} and i.legal_entity_id = e.legal_entity_id
        join runners r on r.selling_legal_entity_id = i.legal_entity_id
        where i.legal_entity_id = ${input.legalEntityId} and i.status = 'succeeded'
          and i.action_key = 'commerce.search.request-search-projection-work'
          and e.producer_module_key = ${producerModuleKey} and m.producer_module_key = e.producer_module_key
          and m.payload_json->>'requestId' = i.action_invocation_id::text
          and m.payload_json->>'sellingLegalEntityId' = i.legal_entity_id::text
      ) as seller_history,
      exists (
        select 1 from core.action_invocations i
        left join core.audit_events a on a.tenant_id = i.tenant_id and a.action_invocation_id = i.action_invocation_id
        where i.tenant_id = ${input.tenantId}
          and (i.correlation_id = ${input.correlationId} or i.idempotency_key = ${input.idempotencyKey})
          and (i.status = 'succeeded' or a.outcome = 'succeeded')
      ) as succeeded
  `;
};

const valid = (row: Snapshot) =>
  row.seller_history && !row.succeeded && row.events !== '{}' && row.messages !== '{}' && row.queues !== '{}';

export const checkDiscoveryRebuildRefusal = (before: Snapshot, after: Snapshot): Effect.Effect<void, Error> =>
  valid(before) &&
  before.denied === null &&
  valid(after) &&
  after.denied === true &&
  before.events === after.events &&
  before.messages === after.messages &&
  before.queues === after.queues
    ? Effect.void
    : Effect.fail(new Error('Discovery REBUILD refusal: invalid denial or changed projection work'));

const observe = (input: RefusalInput) =>
  discoveryRebuildRefusalStatement(input).pipe(
    Effect.mapError(() => new Error('Discovery REBUILD refusal: observation failed')),
    Effect.flatMap(([row]) =>
      row && valid(row)
        ? Effect.succeed(row)
        : Effect.fail(new Error('Discovery REBUILD refusal: missing seller history or successful action')),
    ),
  );

export const startDiscoveryRebuildRefusal = (input: RefusalInput): Effect.Effect<Effect.Effect<void, Error>, Error> =>
  observe(input).pipe(
    Effect.map((before) => observe(input).pipe(Effect.flatMap((after) => checkDiscoveryRebuildRefusal(before, after)))),
  );
