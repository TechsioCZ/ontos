-- The dispatch time a Tenant states for one application, storefront-wide or for one Catalog Variant (D27 #1710).
-- The runtime role has no table privilege; the two owner routines below are its only way in, and each states the Tenant.
alter table storefront_registry.storefront_dispatch_times force row level security;
revoke all on table storefront_registry.storefront_dispatch_times from public, ontos_runtime;

-- The lifecycle of an application in force at an instant: the latest revision effective then, as the Current read
-- chooses it, or NOT_EFFECTIVE when that revision is not in its interval. Internal; no runtime privilege.
create or replace function storefront_registry.storefront_application_lifecycle_at(
  p_tenant_id uuid,
  p_application_id uuid,
  p_at timestamptz
) returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_application storefront_registry.storefront_applications%rowtype;
  v_revision storefront_registry.storefront_application_revisions%rowtype;
begin
  select * into v_application from storefront_registry.storefront_applications
  where tenant_id = p_tenant_id and storefront_application_id = p_application_id;
  if v_application.storefront_application_id is null then
    return 'NOT_FOUND';
  end if;
  select * into strict v_revision from storefront_registry.storefront_application_revisions
  where tenant_id = p_tenant_id and storefront_application_id = p_application_id
    and revision_number <= v_application.current_revision
  order by coalesce(effective_from <= p_at, false) desc, revision_number desc
  limit 1;
  if v_revision.effective_from > p_at or (v_revision.effective_to is not null and v_revision.effective_to <= p_at) then
    return 'NOT_EFFECTIVE';
  end if;
  return v_revision.lifecycle;
end;
$$;

create or replace function storefront_registry.set_storefront_dispatch_time(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_application_id uuid := (p_payload->>'storefrontApplicationId')::uuid;
  v_variant_id uuid := (p_payload->>'variantId')::uuid;
  v_days integer := (p_payload->>'dispatchDays')::integer;
  v_recorded_at timestamptz := (p_payload->>'recordedAt')::timestamptz;
  v_current integer;
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Storefront dispatch time scope mismatch';
  end if;
  if nullif(btrim(p_payload->>'reason'), '') is null or length(p_payload->>'reason') > 500
    or p_payload->>'reason' <> btrim(p_payload->>'reason') then
    raise exception 'Storefront dispatch time reason is invalid';
  end if;

  -- Serializes the statements of one application.
  perform 1 from storefront_registry.storefront_applications
  where tenant_id = p_tenant_id and storefront_application_id = v_application_id
  for update;
  if not found then
    return query select jsonb_build_object('_tag', 'application_not_found');
    return;
  end if;
  if storefront_registry.storefront_application_lifecycle_at(p_tenant_id, v_application_id, v_recorded_at) = 'RETIRED' then
    return query select jsonb_build_object('_tag', 'application_retired');
    return;
  end if;

  select dispatch_days into v_current from storefront_registry.storefront_dispatch_times
  where tenant_id = p_tenant_id and storefront_application_id = v_application_id
    and variant_id is not distinct from v_variant_id;
  if v_current is not distinct from v_days then
    return query select jsonb_build_object('_tag', 'stored', 'changed', false);
    return;
  end if;

  if v_days is null then
    delete from storefront_registry.storefront_dispatch_times
    where tenant_id = p_tenant_id and storefront_application_id = v_application_id
      and variant_id is not distinct from v_variant_id;
  else
    insert into storefront_registry.storefront_dispatch_times (
      tenant_id, storefront_application_id, variant_id, dispatch_days, reason, action_invocation_id,
      acting_principal_id, recorded_at
    ) values (
      p_tenant_id, v_application_id, v_variant_id, v_days, p_payload->>'reason',
      (p_payload->>'actionInvocationId')::uuid, (p_payload->>'principalId')::uuid, v_recorded_at
    )
    on conflict on constraint storefront_registry_dispatch_times_subject_uk do update set
      dispatch_days = excluded.dispatch_days, reason = excluded.reason,
      action_invocation_id = excluded.action_invocation_id, acting_principal_id = excluded.acting_principal_id,
      recorded_at = excluded.recorded_at;
  end if;
  return query select jsonb_build_object('_tag', 'stored', 'changed', true);
end;
$$;

-- The Variant's own statement, else the storefront's. An application that is not this Tenant's, is not the named one or
-- is retired states nothing.
create or replace function storefront_registry.read_storefront_dispatch_time(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_application_id uuid := (p_payload->>'storefrontApplicationId')::uuid;
  v_variant_id uuid := (p_payload->>'variantId')::uuid;
  v_statement storefront_registry.storefront_dispatch_times%rowtype;
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Storefront dispatch time scope mismatch';
  end if;
  if exists (
    select 1 from storefront_registry.storefront_applications
    where tenant_id = p_tenant_id and storefront_application_id = v_application_id
      and storefront_app_id = p_payload->>'storefrontAppId'
  ) and storefront_registry.storefront_application_lifecycle_at(p_tenant_id, v_application_id, clock_timestamp())
    <> 'RETIRED' then
    select * into v_statement from storefront_registry.storefront_dispatch_times
    where tenant_id = p_tenant_id and storefront_application_id = v_application_id
      and (variant_id is null or variant_id = v_variant_id)
    order by variant_id nulls last
    limit 1;
  end if;
  if v_statement.storefront_dispatch_time_id is null then
    return query select jsonb_build_object('outcome', 'NOT_STATED');
    return;
  end if;
  return query select jsonb_build_object(
    'outcome', 'STATED',
    'dispatchDays', v_statement.dispatch_days,
    'statedFor', case when v_statement.variant_id is null then 'STOREFRONT' else 'VARIANT' end
  );
end;
$$;

revoke all on function storefront_registry.storefront_application_lifecycle_at(uuid, uuid, timestamptz) from public;
revoke all on function storefront_registry.set_storefront_dispatch_time(uuid, jsonb) from public;
revoke all on function storefront_registry.read_storefront_dispatch_time(uuid, jsonb) from public;
grant execute on function storefront_registry.set_storefront_dispatch_time(uuid, jsonb) to ontos_runtime;
grant execute on function storefront_registry.read_storefront_dispatch_time(uuid, jsonb) to ontos_runtime;
