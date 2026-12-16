create or replace function storefront_registry.revise_storefront_application(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_application storefront_registry.storefront_applications%rowtype;
  v_current storefront_registry.storefront_application_revisions%rowtype;
  v_replay storefront_registry.storefront_application_revisions%rowtype;
  v_generation integer;
  v_action_invocation_id uuid := (p_payload->>'actionInvocationId')::uuid;
  v_principal_id uuid := (p_payload->>'principalId')::uuid;
  v_recorded_at timestamptz := (p_payload->>'recordedAt')::timestamptz;
  v_application_id uuid := (p_payload->'storefrontApplicationRef'->>'resourceId')::uuid;
  v_expected_revision integer := (p_payload->>'expectedRevision')::integer;
  v_revision integer;
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid
    or p_payload->'storefrontApplicationRef'->>'tenantId' is distinct from p_tenant_id::text
    or p_payload->'storefrontApplicationRef'->>'moduleId' is distinct from 'commerce.storefront-registry'
    or p_payload->'storefrontApplicationRef'->>'resourceType' is distinct from 'commerce.storefront-registry.storefront-application' then
    raise exception 'Storefront application scope mismatch';
  end if;
  perform storefront_registry.assert_revision_payload(p_payload, true);

  select * into v_replay from storefront_registry.storefront_application_revisions
  where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
  if v_replay.storefront_application_revision_id is not null then
    select coalesce(generation, 0) into v_generation
    from storefront_registry.storefront_registry_generations where tenant_id = p_tenant_id;
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'generation', coalesce(v_generation, 0),
      'previousRevision', v_replay.revision_number - 1, 'revision', v_replay.revision_number,
      'storefrontApplicationId', v_replay.storefront_application_id
    );
    return;
  end if;

  select * into v_application from storefront_registry.storefront_applications
  where tenant_id = p_tenant_id and storefront_application_id = v_application_id
  for update;
  if v_application.storefront_application_id is null then
    return query select jsonb_build_object('_tag', 'application_not_found');
    return;
  end if;
  if v_application.current_revision <> v_expected_revision then
    return query select jsonb_build_object(
      '_tag', 'revision_conflict', 'actualRevision', v_application.current_revision
    );
    return;
  end if;

  select * into strict v_current from storefront_registry.storefront_application_revisions
  where tenant_id = p_tenant_id and storefront_application_id = v_application_id
    and revision_number = v_application.current_revision;
  if v_current.lifecycle = 'RETIRED' then
    return query select jsonb_build_object('_tag', 'retired_lifecycle_terminal');
    return;
  end if;

  -- Keep the host bound through commit. The same lock order is used for every multi-host revision.
  if p_payload ? 'routing' then
    perform r.host from storefront_registry.storefront_host_reservations r
    where r.tenant_id = p_tenant_id and r.storefront_application_id = v_application_id
      and r.state = 'CURRENT'
    order by r.host for share;
    if exists (
      select 1 from jsonb_array_elements(p_payload->'routing'->'languages') lang
      where (lang->>'enabled')::boolean and not exists (
        select 1 from storefront_registry.storefront_host_reservations r
        where r.host = lang->>'preferredHost' and r.tenant_id = p_tenant_id
          and r.storefront_application_id = v_application_id and r.state = 'CURRENT'
      )
    ) then
      return query select jsonb_build_object('_tag', 'routing_host_not_current');
      return;
    end if;
  end if;

  v_revision := v_application.current_revision + 1;
  insert into storefront_registry.storefront_application_revisions (
    tenant_id, storefront_application_id, revision_number, allowed_channels, lifecycle,
    effective_from, effective_to, reason, action_invocation_id, acting_principal_id, recorded_at, allowed_origins, routing
  ) values (
    p_tenant_id, v_application_id, v_revision, p_payload->'allowedChannels', p_payload->>'lifecycle',
    (p_payload->'effectiveInterval'->>'effectiveFrom')::timestamptz,
    nullif(p_payload->'effectiveInterval'->>'effectiveTo', '')::timestamptz,
    p_payload->>'reason', v_action_invocation_id, v_principal_id, v_recorded_at, p_payload->'allowedOrigins',
    coalesce(p_payload->'routing', v_current.routing)
  );
  update storefront_registry.storefront_applications set current_revision = v_revision
  where tenant_id = p_tenant_id and storefront_application_id = v_application_id;
  v_generation := storefront_registry.advance_generation(p_tenant_id, v_action_invocation_id, v_recorded_at);
  return query select jsonb_build_object(
    '_tag', 'revised', 'changed', true, 'generation', v_generation,
    'previousRevision', v_application.current_revision, 'revision', v_revision,
    'storefrontApplicationId', v_application_id
  );
end;
$$;
--> statement-breakpoint
create or replace function storefront_registry.read_storefront_application_hosts(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_at timestamptz := statement_timestamp();
  v_binding storefront_registry.storefront_client_bindings%rowtype;
  v_application storefront_registry.storefront_applications%rowtype;
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Tenant scope mismatch';
  end if;

  select * into v_binding from storefront_registry.storefront_client_bindings
  where tenant_id = p_tenant_id and principal_id = (p_payload->>'principalId')::uuid and lifecycle = 'ACTIVE';
  if v_binding.storefront_client_binding_id is null then
    return query select jsonb_build_object('_tag', 'not_bound');
    return;
  end if;
  select * into strict v_application from storefront_registry.storefront_applications
  where tenant_id = p_tenant_id and storefront_application_id = v_binding.storefront_application_id;
  return query select jsonb_build_object(
    '_tag', 'bound',
    'hosts', coalesce((
      select jsonb_agg(jsonb_build_object('host', reservation.host, 'revision', reservation.current_revision,
        'state', reservation.state) order by reservation.host)
      from storefront_registry.storefront_host_reservations reservation
      where reservation.tenant_id = p_tenant_id
        and reservation.storefront_application_id = v_application.storefront_application_id
    ), '[]'::jsonb),
    'lifecycle', storefront_registry.storefront_application_lifecycle_at(
      p_tenant_id, v_application.storefront_application_id, v_at
    ),
    'routing', (
      select revision.routing from storefront_registry.storefront_application_revisions revision
      where revision.tenant_id = p_tenant_id
        and revision.storefront_application_id = v_application.storefront_application_id
        and revision.revision_number <= v_application.current_revision
      order by (revision.effective_from <= v_at) desc, revision.revision_number desc
      limit 1
    ),
    'storefrontAppId', v_application.storefront_app_id,
    'storefrontApplicationId', v_application.storefront_application_id,
    'tenantId', v_application.tenant_id
  );
end;
$$;
