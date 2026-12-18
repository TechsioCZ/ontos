import { computeActionRequestHash, computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { Effect } from 'effect';
import type { Statement } from 'effect/sql';

interface DiscoveryRebuildAuditInput {
  readonly admin: Statement.Constructor;
  readonly correlationId: string;
  readonly idempotencyKey: string;
  readonly languageTag: string;
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly requesterId: string;
  readonly requestId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

interface AuditRow {
  readonly binding: boolean | null;
  readonly executed: boolean | null;
  readonly invocation: boolean | null;
  readonly published: boolean | null;
  readonly queued: boolean | null;
  readonly wake: boolean | null;
}

const actionKey = 'commerce.search.request-search-projection-work';
const topic = 'commerce.search.projection-work-requested.v1';

export const discoveryRebuildAuditStatement = (input: DiscoveryRebuildAuditInput) => {
  const { correlationId, idempotencyKey, legalEntityId, requesterId, requestId, tenantId } = input;
  const request = {
    kind: 'REBUILD',
    languageTag: input.languageTag,
    marketId: input.marketId,
    storefrontAppId: input.storefrontAppId,
  };
  const requestHash = computeActionRequestHash({
    actionKey,
    normalizedPayload: request,
    owningModuleKey: 'commerce.search',
    principal: { legalEntityId, principalId: requesterId, tenantId },
    schemaVersion: '1',
    target: {},
  });
  // Match candidates by identity alone. Keep missing children and competing rows visible to the cardinality check.
  return input.admin<AuditRow>`
    with expected as (
      select ${requestId}::uuid as id, ${tenantId}::uuid as tenant, ${legalEntityId}::uuid as seller,
        ${requesterId}::uuid as requester, ${correlationId}::text as correlation, ${idempotencyKey}::text as key,
        ${actionKey}::text as action, ${topic}::text as topic,
        jsonb_build_object('requestId', ${requestId}::text, 'sellingLegalEntityId', ${legalEntityId}::text) as wake
    )
    select i.action_invocation_id = x.id and i.tenant_id = x.tenant and i.legal_entity_id = x.seller
      and i.principal_id = x.requester and i.action_key = x.action and i.status = 'succeeded'
      and i.completed_at is not null and i.correlation_id = x.correlation and i.idempotency_key = x.key
      and i.request_hash = ${requestHash} and i.impersonated_by_principal_id is null
      and i.target_module_key is null and i.target_resource_type is null and i.target_resource_id is null
      and i.committed_reply_json = jsonb_build_object('encoded', jsonb_build_object('requestId', x.id), 'kind', 'result') as invocation,
      i.auth_method = 'api_key' and p.kind = 'integration' and p.status = 'active' and p.disabled_at is null
      and p.tenant_id = x.tenant and b.tenant_id = x.tenant and b.principal_id = x.requester
      and b.provider = 'better_auth' and b.subject_type = 'api_key' and b.status = 'active' and b.revoked_at is null
      and i.auth_context_ref = 'better-auth-api-key:' || b.provider_subject_id as binding,
      a.tenant_id = x.tenant and a.legal_entity_id = x.seller and a.principal_id = x.requester
      and a.auth_method = i.auth_method and a.auth_binding_id = i.auth_binding_id and a.auth_context_ref = i.auth_context_ref
      and a.impersonated_by_principal_id is null and a.audit_profile = 'standard'
      and a.target_module_key is null and a.target_resource_type is null and a.target_resource_id is null
      and a.outcome = 'succeeded' and a.outcome_stage = 'execution' and a.outcome_code = 'action_executed'
      and a.evidence_json = jsonb_build_object('actionKey', x.action, 'resultHash', ${computeCanonicalValueHash({ requestId })}::text) as executed,
      e.action_invocation_id = x.id and e.tenant_id = x.tenant and e.legal_entity_id = x.seller
      and e.producer_module_key = 'commerce.search' and e.event_type = x.topic and e.payload_json = x.wake
      and e.subject_module_key = 'core.identity' and e.subject_resource_type = 'tenant'
      and e.subject_resource_id = x.tenant::text as wake,
      m.domain_event_id = e.domain_event_id and m.tenant_id = x.tenant and m.producer_module_key = 'commerce.search'
      and m.topic = x.topic and m.payload_json = x.wake as published,
      q.tenant_id = x.tenant and q.selling_legal_entity_id = x.seller
      and q.entry = jsonb_build_object('requestId', x.id, 'request', jsonb_build_object(
        'kind', ${request.kind}::text, 'languageTag', ${request.languageTag}::text,
        'marketId', ${request.marketId}::text, 'storefrontAppId', ${request.storefrontAppId}::text)) as queued
    from expected x
    join core.action_invocations i on i.action_invocation_id = x.id or i.correlation_id = x.correlation
      or (i.tenant_id = x.tenant and i.action_key = x.action and i.idempotency_key = x.key)
    left join core.principals p on p.principal_id = i.principal_id
    left join core.principal_auth_bindings b on b.principal_auth_binding_id = i.auth_binding_id
    left join core.audit_events a on a.action_invocation_id = i.action_invocation_id and a.event_type = 'action.executed'
    left join core.domain_events e on e.action_invocation_id = i.action_invocation_id or e.payload_json->>'requestId' = x.id::text
    left join core.outbox_messages m on m.domain_event_id = e.domain_event_id or m.payload_json->>'requestId' = x.id::text
    left join lateral (
      select r.tenant_id, r.selling_legal_entity_id, entry from commerce_search.projection_runners r
      cross join jsonb_array_elements(r.requested) entry where entry->>'requestId' = x.id::text
    ) q on true
    limit 2
  `;
};

const failure = (reason: string) => new Error(`Discovery REBUILD audit: ${reason}`);
const required = ['invocation', 'binding', 'executed', 'wake', 'published', 'queued'] as const;
export const checkDiscoveryRebuildAuditRows = (rows: readonly AuditRow[]) => {
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) {
    return Effect.fail(failure('missing or competing receipts'));
  }
  const missing = required.find((key) => row[key] !== true);
  return missing === undefined ? Effect.void : Effect.fail(failure(missing));
};

export const verifyDiscoveryRebuildAudit = (input: DiscoveryRebuildAuditInput): Effect.Effect<void, Error> =>
  discoveryRebuildAuditStatement(input).pipe(
    Effect.mapError(() => failure('read failed')),
    Effect.flatMap(checkDiscoveryRebuildAuditRows),
  );
