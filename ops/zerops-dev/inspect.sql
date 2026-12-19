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

-- OntOS Demo role history (ids, times, author kinds and capability keys only): what each revision added and removed,
-- so a dropped permission is traced to the revision, release or follow that dropped it.
with revision as (
  select role_revision.role_id, role_revision.revision, role_revision.role_revision_id, role_revision.created_at,
    role_revision.catalog_snapshot_id, role_revision.provenance, author.kind as author_kind,
    left(role_revision.created_by::text, 8) as author,
    array(
      select distinct (cell ->> 'capabilityKey') || ':' || (cell ->> 'mode') || ':' ||
        coalesce(cell -> 'selector' ->> '_tag', '-')
      from jsonb_array_elements(role_revision.cells_json) cell
    ) as cells
  from core.access_role_revisions role_revision
  join core.tenants tenant on tenant.tenant_id = role_revision.tenant_id
  left join core.principals author
    on author.tenant_id = role_revision.tenant_id and author.principal_id = role_revision.created_by
  where tenant.slug = 'ontos-demo'
    and role_revision.role_id in (
      '17c4cbd2-2123-8248-a9dd-e7ecba18a681', '48f3abe4-415b-8fdf-806f-9ce23dcdbb10', 'a898f382-152d-8eb2-85e1-36749f807ef6'
    )
)
select left(current_revision.role_id::text, 8) as role, current_revision.revision,
  left(current_revision.role_revision_id::text, 8) as revision_id, current_revision.created_at,
  current_revision.author_kind, current_revision.author, current_revision.provenance,
  left(current_revision.catalog_snapshot_id::text, 8) as release, cardinality(current_revision.cells) as cells,
  case when previous.role_id is null then null
    else array(select unnest(current_revision.cells) except select unnest(previous.cells)) end as added,
  case when previous.role_id is null then null
    else array(select unnest(previous.cells) except select unnest(current_revision.cells)) end as removed
from revision current_revision
left join revision previous
  on previous.role_id = current_revision.role_id and previous.revision = current_revision.revision - 1
order by current_revision.role_id, current_revision.revision;

-- OntOS Demo Novinky decisions (ids, times, kinds and capability keys only).
select decision.decided_at, decision.decision, item.kind, item.capability_key, left(item.catalog_snapshot_id::text, 8) as release,
  array(select left(revision_id::text, 8) from unnest(decision.role_revision_ids) revision_id) as revisions
from core.access_change_decisions decision
join core.access_change_items item on item.tenant_id = decision.tenant_id and item.item_id = decision.item_id
join core.tenants tenant on tenant.tenant_id = decision.tenant_id
where tenant.slug = 'ontos-demo'
order by decision.decided_at desc
limit 60;

-- Commerce Search after the D26 deploy (#1599): ids, states, flags, times and counts only.
-- Catalog Search source impacts per shared kind.
select impact.shared_kind, count(*) as impacts
from catalog.search_source_impacts impact
group by impact.shared_kind
order by 1;

-- Migration journal names of Content from 20261214 and Commerce Search from 20261217 (never the hash).
select 'content' as owner, journal.name
from drizzle.__drizzle_migrations_content journal
where journal.name >= '20261214'
union all
select 'commerce_search' as owner, journal.name
from drizzle.__drizzle_migrations_commerce_search journal
where journal.name >= '20261217'
order by 1, 2;

-- Discovery slices that are not retired, with their serving lane's state (the group unit pointers need commerce_search
-- 20261217163241_discovery_group_units).
select slice.tenant_id, slice.storefront_app_id, slice.language_tag, slice.channel, slice.state as slice_state,
  lane.state as lane_state, slice.counterparty_id is not null as counterparty_scoped,
  slice.category_unit_id is not null as has_category_unit, slice.content_unit_id is not null as has_content_unit,
  slice.updated_at
from commerce_search.discovery_slices slice
left join commerce_search.slice_lanes lane
  on lane.tenant_id = slice.tenant_id and lane.lane_id = slice.serving_lane_id
where slice.state <> 'RETIRED'
order by slice.tenant_id, slice.storefront_app_id, slice.language_tag
limit 100;

-- Discovery group units that are not retired.
select unit.tenant_id, unit.storefront_app_id, unit.group_kind, unit.language_tag, unit.state, unit.covered_at,
  unit.skipped_count, unit.updated_at
from commerce_search.discovery_group_units unit
where unit.state <> 'RETIRED'
order by unit.tenant_id, unit.storefront_app_id, unit.language_tag, unit.group_kind
limit 100;

-- Content rows per Storefront binding (counts only). Kept last: it runs only after the Content migration
-- 20261214095946_determination-storefront-registration has added storefront_application_id. Rows bound to the nil
-- UUID are the Storefront rows that had no Registry application when that migration ran.
select 'content_change' as table_name,
  count(*) filter (where storefront_app_id is null) as without_storefront,
  count(*) filter (where storefront_application_id = '00000000-0000-0000-0000-000000000000') as nil_bound,
  count(*) filter (where storefront_app_id is not null
    and storefront_application_id <> '00000000-0000-0000-0000-000000000000') as registration_bound
from content.content_change
union all
select 'selection_event' as table_name,
  count(*) filter (where storefront_app_id is null) as without_storefront,
  count(*) filter (where storefront_application_id = '00000000-0000-0000-0000-000000000000') as nil_bound,
  count(*) filter (where storefront_app_id is not null
    and storefront_application_id <> '00000000-0000-0000-0000-000000000000') as registration_bound
from content.selection_event
union all
select 'use_selection' as table_name,
  count(*) filter (where storefront_app_id is null) as without_storefront,
  count(*) filter (where storefront_application_id = '00000000-0000-0000-0000-000000000000') as nil_bound,
  count(*) filter (where storefront_app_id is not null
    and storefront_application_id <> '00000000-0000-0000-0000-000000000000') as registration_bound
from content.use_selection;
