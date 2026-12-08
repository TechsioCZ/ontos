alter table storefront_registry.storefront_client_bindings force row level security;
alter table storefront_registry.storefront_client_binding_revisions force row level security;

revoke all on table storefront_registry.storefront_client_bindings from public, ontos_runtime;
revoke all on table storefront_registry.storefront_client_binding_revisions from public, ontos_runtime;

create or replace function storefront_registry.reject_client_binding_revision_mutation()
returns trigger language plpgsql as $$
begin
  raise exception 'Storefront client binding revision history is append-only';
end;
$$;

create trigger storefront_registry_client_binding_revisions_append_only
before update or delete on storefront_registry.storefront_client_binding_revisions
for each row execute function storefront_registry.reject_client_binding_revision_mutation();

create or replace function storefront_registry.register_storefront_client_binding(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_application storefront_registry.storefront_applications%rowtype;
  v_binding storefront_registry.storefront_client_bindings%rowtype;
  v_replay storefront_registry.storefront_client_binding_revisions%rowtype;
  v_current storefront_registry.storefront_client_binding_revisions%rowtype;
  v_action_invocation_id uuid := (p_payload->>'actionInvocationId')::uuid;
  v_actor_id uuid := (p_payload->>'principalId')::uuid;
  v_recorded_at timestamptz := (p_payload->>'recordedAt')::timestamptz;
  v_client_id uuid := (p_payload->>'clientPrincipalId')::uuid;
  v_entities jsonb := p_payload->'sellingLegalEntityIds';
  v_entity_count integer;
  v_distinct_entity_count integer;
  v_binding_id uuid;
  v_constraint text;
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Storefront client binding scope mismatch';
  end if;
  if nullif(btrim(p_payload->>'reason'), '') is null or length(p_payload->>'reason') > 500
    or p_payload->>'reason' <> btrim(p_payload->>'reason') then
    raise exception 'Storefront client binding reason is invalid';
  end if;
  if jsonb_typeof(v_entities) is distinct from 'array' or jsonb_array_length(v_entities) = 0 then
    raise exception 'At least one selling Legal Entity is required';
  end if;
  select count(*), count(distinct value) into v_entity_count, v_distinct_entity_count
  from jsonb_array_elements_text(v_entities);
  if v_entity_count <> v_distinct_entity_count or exists (
    select 1 from jsonb_array_elements_text(v_entities) entity(value)
    where entity.value !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) then
    raise exception 'Selling Legal Entities must be distinct canonical lower-case UUIDs';
  end if;

  select * into v_replay from storefront_registry.storefront_client_binding_revisions
  where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
  if v_replay.storefront_client_binding_revision_id is not null then
    select * into strict v_binding from storefront_registry.storefront_client_bindings
    where tenant_id = p_tenant_id and storefront_client_binding_id = v_replay.storefront_client_binding_id;
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'revision', v_replay.revision_number,
      'storefrontApplicationId', v_binding.storefront_application_id
    );
    return;
  end if;

  select * into v_application from storefront_registry.storefront_applications
  where tenant_id = p_tenant_id and storefront_app_id = p_payload->>'storefrontAppId'
  for update;
  if v_application.storefront_application_id is null then
    return query select jsonb_build_object('_tag', 'application_not_found');
    return;
  end if;

  select * into v_binding from storefront_registry.storefront_client_bindings
  where tenant_id = p_tenant_id and principal_id = v_client_id;
  if v_binding.storefront_client_binding_id is not null then
    if v_binding.lifecycle = 'REVOKED' then
      return query select jsonb_build_object('_tag', 'binding_revoked');
      return;
    end if;
    select * into strict v_current from storefront_registry.storefront_client_binding_revisions
    where tenant_id = p_tenant_id and storefront_client_binding_id = v_binding.storefront_client_binding_id
      and revision_number = v_binding.current_revision;
    if v_binding.storefront_application_id = v_application.storefront_application_id and (
      select coalesce(jsonb_agg(entity.value order by entity.value), '[]'::jsonb)
      from jsonb_array_elements_text(v_current.selling_legal_entity_ids) entity(value)
    ) = (
      select coalesce(jsonb_agg(entity.value order by entity.value), '[]'::jsonb)
      from jsonb_array_elements_text(v_entities) entity(value)
    ) then
      return query select jsonb_build_object(
        '_tag', 'reused', 'changed', false, 'revision', v_binding.current_revision,
        'storefrontApplicationId', v_binding.storefront_application_id
      );
      return;
    end if;
    return query select jsonb_build_object('_tag', 'principal_already_bound');
    return;
  end if;

  if exists (
    select 1 from storefront_registry.storefront_client_bindings
    where tenant_id = p_tenant_id and storefront_application_id = v_application.storefront_application_id
      and lifecycle = 'ACTIVE'
  ) then
    return query select jsonb_build_object('_tag', 'application_already_bound');
    return;
  end if;

  -- The application is locked, the Principal is not: a concurrent register of the same Principal for another
  -- application loses on the Principal's unique key and is answered like the sequential one.
  begin
    insert into storefront_registry.storefront_client_bindings (
      tenant_id, principal_id, storefront_application_id, lifecycle, current_revision, created_at
    ) values (p_tenant_id, v_client_id, v_application.storefront_application_id, 'ACTIVE', 1, v_recorded_at)
    returning storefront_client_binding_id into v_binding_id;
    insert into storefront_registry.storefront_client_binding_revisions (
      tenant_id, storefront_client_binding_id, revision_number, lifecycle, selling_legal_entity_ids,
      reason, action_invocation_id, acting_principal_id, recorded_at
    ) values (
      p_tenant_id, v_binding_id, 1, 'ACTIVE', v_entities, p_payload->>'reason',
      v_action_invocation_id, v_actor_id, v_recorded_at
    );
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint is distinct from 'storefront_registry_client_bindings_principal_uk' then
      raise;
    end if;
    return query select jsonb_build_object('_tag', 'principal_already_bound');
    return;
  end;
  return query select jsonb_build_object(
    '_tag', 'created', 'changed', true, 'revision', 1,
    'storefrontApplicationId', v_application.storefront_application_id
  );
end;
$$;

create or replace function storefront_registry.revoke_storefront_client_binding(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_binding storefront_registry.storefront_client_bindings%rowtype;
  v_current storefront_registry.storefront_client_binding_revisions%rowtype;
  v_replay storefront_registry.storefront_client_binding_revisions%rowtype;
  v_action_invocation_id uuid := (p_payload->>'actionInvocationId')::uuid;
  v_actor_id uuid := (p_payload->>'principalId')::uuid;
  v_recorded_at timestamptz := (p_payload->>'recordedAt')::timestamptz;
  v_client_id uuid := (p_payload->>'clientPrincipalId')::uuid;
  v_expected_revision integer := (p_payload->>'expectedRevision')::integer;
  v_revision integer;
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Storefront client binding scope mismatch';
  end if;
  if nullif(btrim(p_payload->>'reason'), '') is null or length(p_payload->>'reason') > 500
    or p_payload->>'reason' <> btrim(p_payload->>'reason') then
    raise exception 'Storefront client binding reason is invalid';
  end if;

  select * into v_replay from storefront_registry.storefront_client_binding_revisions
  where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
  if v_replay.storefront_client_binding_revision_id is not null then
    select * into strict v_binding from storefront_registry.storefront_client_bindings
    where tenant_id = p_tenant_id and storefront_client_binding_id = v_replay.storefront_client_binding_id;
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'previousRevision', v_replay.revision_number - 1,
      'revision', v_replay.revision_number, 'storefrontApplicationId', v_binding.storefront_application_id
    );
    return;
  end if;

  select * into v_binding from storefront_registry.storefront_client_bindings
  where tenant_id = p_tenant_id and principal_id = v_client_id
  for update;
  if v_binding.storefront_client_binding_id is null then
    return query select jsonb_build_object('_tag', 'binding_not_found');
    return;
  end if;
  if v_binding.lifecycle = 'REVOKED' then
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'previousRevision', v_binding.current_revision - 1,
      'revision', v_binding.current_revision, 'storefrontApplicationId', v_binding.storefront_application_id
    );
    return;
  end if;
  if v_binding.current_revision <> v_expected_revision then
    return query select jsonb_build_object(
      '_tag', 'revision_conflict', 'actualRevision', v_binding.current_revision
    );
    return;
  end if;

  select * into strict v_current from storefront_registry.storefront_client_binding_revisions
  where tenant_id = p_tenant_id and storefront_client_binding_id = v_binding.storefront_client_binding_id
    and revision_number = v_binding.current_revision;
  v_revision := v_binding.current_revision + 1;
  insert into storefront_registry.storefront_client_binding_revisions (
    tenant_id, storefront_client_binding_id, revision_number, lifecycle, selling_legal_entity_ids,
    reason, action_invocation_id, acting_principal_id, recorded_at
  ) values (
    p_tenant_id, v_binding.storefront_client_binding_id, v_revision, 'REVOKED', v_current.selling_legal_entity_ids,
    p_payload->>'reason', v_action_invocation_id, v_actor_id, v_recorded_at
  );
  update storefront_registry.storefront_client_bindings
  set lifecycle = 'REVOKED', current_revision = v_revision
  where tenant_id = p_tenant_id and storefront_client_binding_id = v_binding.storefront_client_binding_id;
  return query select jsonb_build_object(
    '_tag', 'revoked', 'changed', true, 'previousRevision', v_binding.current_revision,
    'revision', v_revision, 'storefrontApplicationId', v_binding.storefront_application_id
  );
end;
$$;

create or replace function storefront_registry.read_storefront_client_binding(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_binding storefront_registry.storefront_client_bindings%rowtype;
  v_current storefront_registry.storefront_client_binding_revisions%rowtype;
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
  select * into strict v_current from storefront_registry.storefront_client_binding_revisions
  where tenant_id = p_tenant_id and storefront_client_binding_id = v_binding.storefront_client_binding_id
    and revision_number = v_binding.current_revision;
  return query select jsonb_build_object(
    '_tag', 'bound',
    'revision', v_binding.current_revision,
    'sellingLegalEntityIds', v_current.selling_legal_entity_ids,
    'storefrontAppId', v_application.storefront_app_id,
    'storefrontApplicationId', v_application.storefront_application_id
  );
end;
$$;

revoke all on function storefront_registry.register_storefront_client_binding(uuid, jsonb) from public;
revoke all on function storefront_registry.revoke_storefront_client_binding(uuid, jsonb) from public;
revoke all on function storefront_registry.read_storefront_client_binding(uuid, jsonb) from public;
grant execute on function storefront_registry.register_storefront_client_binding(uuid, jsonb) to ontos_runtime;
grant execute on function storefront_registry.revoke_storefront_client_binding(uuid, jsonb) to ontos_runtime;
grant execute on function storefront_registry.read_storefront_client_binding(uuid, jsonb) to ontos_runtime;
