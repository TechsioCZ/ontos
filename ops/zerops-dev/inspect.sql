-- Read-only DEV diagnosis for `zerops-dev.yml` mode=inspect. Workflow logs are public: select identifiers,
-- states and timestamps only, never names, emails, addresses, digests, tokens or free text.
\pset pager off
\pset format aligned

select authority_key, revision, phase, durable_work_admission, valid_until
from core.application_composition_authority;

select owner_module_key, original_revision, work_id, created_at
from core.application_composition_durable_work
order by created_at, owner_module_key, work_id
limit 50;

select message.tenant_id, delivery.outbox_message_id, delivery.worker_key, delivery.attempts_count, delivery.updated_at
from core.outbox_deliveries delivery
join core.outbox_messages message using (outbox_message_id)
where delivery.status = 'dead'
order by delivery.updated_at desc
limit 100;

-- A newly active Assortment tenant has no owner facts yet; report whether coverage can lock its policy fence.
select tenant.slug, fence.tenant_id is not null as has_assortment_policy_fence
from core.tenants tenant
left join assortment.assortment_decision_set_fences fence using (tenant_id)
where tenant.slug = 'ontos-demo';

select attempt.tenant_id, attempt.portal_enrollment_attempt_id, attempt.journey, attempt.subject_type, attempt.state,
  attempt.revision, left(attempt.composition_revision, 12) as composition,
  left(attempt.continuation_composition_revision, 12) as continuation,
  attempt.sweep_count, attempt.sweep_revision, left(attempt.sweep_composition_revision, 12) as sweep_composition,
  attempt.sweep_claimed_until, attempt.lease_owner is not null as leased, attempt.lease_expires_at,
  attempt.last_failure_code, attempt.created_at, attempt.updated_at
from commerce_customer_context.portal_enrollment_attempts attempt
where attempt.state not in ('COMPLETE', 'TERMINATED', 'FAILED')
order by attempt.created_at
limit 50;

select operation.tenant_id, operation.portal_enrollment_attempt_id, operation.owner_invocation_id,
  operation.owner_module_key, operation.transition_key, operation.status, operation.required,
  operation.failure_code, operation.outcome_code, operation.revision, operation.completed_at,
  operation.lease_owner is not null as leased, operation.lease_expires_at,
  operation.reconciliation_ref is not null as has_reconciliation_ref, operation.created_at, operation.updated_at
from commerce_customer_context.portal_enrollment_owner_operations operation
join commerce_customer_context.portal_enrollment_attempts attempt
  on attempt.tenant_id = operation.tenant_id
  and attempt.portal_enrollment_attempt_id = operation.portal_enrollment_attempt_id
where attempt.state not in ('COMPLETE', 'TERMINATED', 'FAILED')
order by operation.created_at
limit 100;

select tenant.tenant_id, tenant.slug
from core.tenants tenant
where tenant.tenant_id in (
  select attempt.tenant_id from commerce_customer_context.portal_enrollment_attempts attempt
  where attempt.state not in ('COMPLETE', 'TERMINATED', 'FAILED')
);

-- Demo Symmy intake state (ids, keys and namespaces only): routes, membership sources, Privacy route authority.
select tenant.slug, route.tenant_id, route.route_key, route.fixture_ids, route.active,
  (select string_agg(distinct item #>> '{source,sourceNamespace}', ',')
     from jsonb_array_elements(case when jsonb_typeof(route.fixture_plan -> 'items') = 'array'
       then route.fixture_plan -> 'items' else '[]'::jsonb end) item) as namespaces,
  count(*) as routes
from symmy_integration.job_routes route
join core.tenants tenant on tenant.tenant_id = route.tenant_id
group by 1, 2, 3, 4, 5, 6
order by 1, 3
limit 100;

select tenant.slug, membership.issuer, membership.source_namespace, membership.active, count(*) as routes
from commerce_customer_context.customer_group_membership_source_routes membership
join core.tenants tenant on tenant.tenant_id = membership.tenant_id
group by 1, 2, 3, 4
order by 1
limit 50;

select tenant.slug, policy.policy_id, policy.recorded_at
from privacy.demo_source_processing_policies policy
join core.tenants tenant on tenant.tenant_id = policy.tenant_id
order by 1
limit 20;

select tenant.slug, authorization_row.source_issuer, authorization_row.source_namespace,
  authorization_row.source_route_ref, authorization_row.lifecycle
from privacy.source_processing_authorizations authorization_row
join core.tenants tenant on tenant.tenant_id = authorization_row.tenant_id
order by 1
limit 50;

select tenant.slug, purpose.lifecycle, count(*) as purposes
from privacy.processing_purposes purpose
join core.tenants tenant on tenant.tenant_id = purpose.tenant_id
group by 1, 2
order by 1
limit 50;

-- Connection headroom: db18's limit against what each login holds now (counts only).
show max_connections;
select usename, state, count(*) as connections
from pg_stat_activity
where backend_type = 'client backend'
group by usename, state
order by connections desc;

-- Access catalog releases (ids, times and counts only): which release the tenants follow and whether it holds a key.
select snapshot.catalog_snapshot_id, snapshot.published_at, jsonb_array_length(snapshot.retired_json) as retired,
  (select count(*) from core.access_catalog_entries entry
    where entry.catalog_snapshot_id = snapshot.catalog_snapshot_id) as entries,
  exists (select 1 from core.access_catalog_entries entry
    where entry.catalog_snapshot_id = snapshot.catalog_snapshot_id
      and entry.capability_key = 'work.tasks.task.read') as has_task_read
from core.access_catalog_snapshots snapshot
order by snapshot.published_at desc
limit 4;

-- OntOS Search staff units per tenant (module, resource type and epochs only).
select unit.tenant_id, unit.source_module_key, unit.source_resource_type, unit.serving_epoch, unit.building_epoch,
  unit.generation_key
from core.search_structured_units unit
where unit.source_module_key in ('work.tasks', 'demo.workforce', 'demo.tagging', 'facility.operations')
order by unit.tenant_id, unit.source_module_key, unit.source_resource_type;
