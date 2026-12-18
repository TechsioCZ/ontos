-- Review fixes for the Storefront host routines (#1568), as a new migration over the unreleased ones.
-- D2: the host check and the command check agree with the one normalizer: the last label has a letter, so `shop.1-2`
--     and every all-numeric IPv4 shape are refused here as well, as defence in depth.
-- D3: the read answers the Tenant the application belongs to, so the consumer compares it and does not assume it.
-- D5: a retry of a committed invocation is decided after the lock that serializes it; a command that changed nothing
--     is recorded in its own append-only table; an observed revision of any size is a conflict, never a cast error.
revoke all on table storefront_registry.storefront_host_noop_invocations from public, ontos_runtime;

create trigger storefront_registry_host_noop_invocations_append_only
before update or delete on storefront_registry.storefront_host_noop_invocations
for each row execute function storefront_registry.reject_host_revision_mutation();

create or replace function storefront_registry.assert_host_command(p_tenant_id uuid, p_payload jsonb)
returns void language plpgsql stable
set search_path = pg_catalog, pg_temp
as $$
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Storefront host scope mismatch';
  end if;
  if nullif(btrim(p_payload->>'reason'), '') is null or length(p_payload->>'reason') > 500
    or p_payload->>'reason' <> btrim(p_payload->>'reason') then
    raise exception 'Storefront host reason is invalid';
  end if;
  if p_payload->>'host' is null or length(p_payload->>'host') > 253
    or p_payload->>'host' !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*(?=[a-z0-9-]*[a-z])[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$' then
    raise exception 'Storefront host is not a normalized hostname';
  end if;
  if (p_payload->>'hostNormalizerVersion')::integer is distinct from 1 then
    raise exception 'Storefront host normalizer version is not supported';
  end if;
end;
$$;

create or replace function storefront_registry.claim_storefront_host(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_action_invocation_id uuid := (p_payload->>'actionInvocationId')::uuid;
  v_actor_id uuid := (p_payload->>'principalId')::uuid;
  v_recorded_at timestamptz := (p_payload->>'recordedAt')::timestamptz;
  v_host text := p_payload->>'host';
  v_application_id uuid := (p_payload->>'storefrontApplicationId')::uuid;
  v_expected bigint := (p_payload->>'expectedRevision')::bigint;
  v_application storefront_registry.storefront_applications%rowtype;
  v_replay storefront_registry.storefront_host_revisions%rowtype;
  v_noop storefront_registry.storefront_host_noop_invocations%rowtype;
  v_reservation storefront_registry.storefront_host_reservations%rowtype;
  v_inserted boolean;
  v_revision integer;
begin
  perform storefront_registry.assert_host_command(p_tenant_id, p_payload);

  -- Serializes the claims of one application, so its host count is exact and a duplicate of one invocation waits for the first; a revise of it waits for this transaction.
  select * into v_application from storefront_registry.storefront_applications
  where tenant_id = p_tenant_id and storefront_application_id = v_application_id
  for update;
  if v_application.storefront_application_id is not null then
    -- A retry of an invocation that already committed is answered as it was, and is decided only here, after the
    -- application lock: a concurrent duplicate waited for the first attempt to commit and so finds its record.
    select * into v_replay from storefront_registry.storefront_host_revisions
    where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
    if v_replay.storefront_host_revision_id is not null then
      return query select jsonb_build_object(
        '_tag', 'reused', 'changed', false, 'host', v_replay.host, 'revision', v_replay.revision_number,
        'storefrontApplicationId', v_replay.storefront_application_id
      );
      return;
    end if;
    select * into v_noop from storefront_registry.storefront_host_noop_invocations
    where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
    if v_noop.action_invocation_id is not null then
      return query select jsonb_build_object(
        '_tag', 'reused', 'changed', false, 'host', v_noop.host, 'revision', v_noop.revision_number,
        'storefrontApplicationId', v_noop.storefront_application_id
      );
      return;
    end if;
  end if;
  if v_application.storefront_application_id is null then
    return query select jsonb_build_object('_tag', 'application_not_found');
    return;
  end if;
  if v_application.storefront_app_id is distinct from p_payload->>'storefrontAppId' then
    return query select jsonb_build_object('_tag', 'application_identity_mismatch');
    return;
  end if;
  if storefront_registry.storefront_application_lifecycle_at(p_tenant_id, v_application_id, v_recorded_at)
    is distinct from 'ACTIVE' then
    return query select jsonb_build_object('_tag', 'application_not_current');
    return;
  end if;

  if v_expected is not null
    and not exists (select 1 from storefront_registry.storefront_host_reservations where host = v_host) then
    return query select jsonb_build_object('_tag', 'revision_conflict', 'actualRevision', 0);
    return;
  end if;
  if v_expected is null
    and not exists (select 1 from storefront_registry.storefront_host_reservations where host = v_host)
    and (select count(*) from storefront_registry.storefront_host_reservations
         where tenant_id = p_tenant_id and storefront_application_id = v_application_id) >= 200 then
    return query select jsonb_build_object('_tag', 'host_limit_reached');
    return;
  end if;

  -- The race between Tenants is decided here and nowhere else: of any number of concurrent claims of one host, the
  -- unique key lets exactly one insert, and every other waits for it and then sees its row.
  insert into storefront_registry.storefront_host_reservations (
    host, host_normalizer_version, tenant_id, storefront_application_id, state, current_revision, created_at
  ) values (v_host, 1, p_tenant_id, v_application_id, 'CURRENT', 1, v_recorded_at)
  on conflict (host) do nothing
  returning true into v_inserted;
  if v_inserted is true then
    insert into storefront_registry.storefront_host_revisions (
      host, revision_number, state, tenant_id, storefront_application_id, reason,
      action_invocation_id, acting_principal_id, recorded_at
    ) values (
      v_host, 1, 'CURRENT', p_tenant_id, v_application_id, p_payload->>'reason',
      v_action_invocation_id, v_actor_id, v_recorded_at
    );
    return query select jsonb_build_object(
      '_tag', 'claimed', 'changed', true, 'host', v_host, 'revision', 1, 'storefrontApplicationId', v_application_id
    );
    return;
  end if;

  select * into v_reservation from storefront_registry.storefront_host_reservations
  where host = v_host for update;
  -- Another Tenant's holder, current or released, is never named, and its history is not hinted at.
  if v_reservation.host is null or v_reservation.tenant_id is distinct from p_tenant_id then
    return query select jsonb_build_object('_tag', 'host_already_claimed');
    return;
  end if;
  if v_reservation.storefront_application_id is distinct from v_application_id then
    return query select jsonb_build_object(
      '_tag', case when v_reservation.state = 'CURRENT' then 'host_already_claimed' else 'host_history_protected' end
    );
    return;
  end if;
  if v_reservation.state = 'CURRENT' then
    if v_expected is not null and v_expected <> v_reservation.current_revision then
      return query select jsonb_build_object('_tag', 'revision_conflict', 'actualRevision', v_reservation.current_revision);
      return;
    end if;
    insert into storefront_registry.storefront_host_noop_invocations (
      tenant_id, action_invocation_id, host, operation, revision_number, storefront_application_id, recorded_at
    ) values (
      p_tenant_id, v_action_invocation_id, v_host, 'CLAIM', v_reservation.current_revision, v_application_id,
      v_recorded_at
    );
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'host', v_host, 'revision', v_reservation.current_revision,
      'storefrontApplicationId', v_application_id
    );
    return;
  end if;
  if v_expected is distinct from v_reservation.current_revision then
    return query select jsonb_build_object('_tag', 'revision_conflict', 'actualRevision', v_reservation.current_revision);
    return;
  end if;
  v_revision := v_reservation.current_revision + 1;
  update storefront_registry.storefront_host_reservations
  set state = 'CURRENT', current_revision = v_revision
  where host = v_host;
  insert into storefront_registry.storefront_host_revisions (
    host, revision_number, state, tenant_id, storefront_application_id, reason,
    action_invocation_id, acting_principal_id, recorded_at
  ) values (
    v_host, v_revision, 'CURRENT', p_tenant_id, v_application_id, p_payload->>'reason',
    v_action_invocation_id, v_actor_id, v_recorded_at
  );
  return query select jsonb_build_object(
    '_tag', 'claimed', 'changed', true, 'host', v_host, 'revision', v_revision,
    'storefrontApplicationId', v_application_id
  );
end;
$$;

create or replace function storefront_registry.release_storefront_host(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_action_invocation_id uuid := (p_payload->>'actionInvocationId')::uuid;
  v_actor_id uuid := (p_payload->>'principalId')::uuid;
  v_recorded_at timestamptz := (p_payload->>'recordedAt')::timestamptz;
  v_host text := p_payload->>'host';
  v_expected bigint := (p_payload->>'expectedRevision')::bigint;
  v_replay storefront_registry.storefront_host_revisions%rowtype;
  v_noop storefront_registry.storefront_host_noop_invocations%rowtype;
  v_reservation storefront_registry.storefront_host_reservations%rowtype;
  v_revision integer;
begin
  perform storefront_registry.assert_host_command(p_tenant_id, p_payload);

  select * into v_reservation from storefront_registry.storefront_host_reservations
  where host = v_host for update;
  -- Decided after the host lock, so a concurrent duplicate of one invocation finds the record the first one committed.
  select * into v_replay from storefront_registry.storefront_host_revisions
  where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
  if v_replay.storefront_host_revision_id is not null then
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'host', v_replay.host, 'previousRevision', v_replay.revision_number - 1,
      'revision', v_replay.revision_number, 'storefrontApplicationId', v_replay.storefront_application_id
    );
    return;
  end if;
  select * into v_noop from storefront_registry.storefront_host_noop_invocations
  where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
  if v_noop.action_invocation_id is not null then
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'host', v_noop.host, 'previousRevision', v_noop.revision_number - 1,
      'revision', v_noop.revision_number, 'storefrontApplicationId', v_noop.storefront_application_id
    );
    return;
  end if;
  if v_reservation.host is null or v_reservation.tenant_id is distinct from p_tenant_id then
    return query select jsonb_build_object('_tag', 'host_not_found');
    return;
  end if;
  if v_reservation.state = 'RELEASED' then
    insert into storefront_registry.storefront_host_noop_invocations (
      tenant_id, action_invocation_id, host, operation, revision_number, storefront_application_id, recorded_at
    ) values (
      p_tenant_id, v_action_invocation_id, v_host, 'RELEASE', v_reservation.current_revision,
      v_reservation.storefront_application_id, v_recorded_at
    );
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'host', v_host, 'previousRevision', v_reservation.current_revision - 1,
      'revision', v_reservation.current_revision, 'storefrontApplicationId', v_reservation.storefront_application_id
    );
    return;
  end if;
  if v_reservation.current_revision <> v_expected then
    return query select jsonb_build_object('_tag', 'revision_conflict', 'actualRevision', v_reservation.current_revision);
    return;
  end if;
  v_revision := v_reservation.current_revision + 1;
  update storefront_registry.storefront_host_reservations
  set state = 'RELEASED', current_revision = v_revision
  where host = v_host;
  insert into storefront_registry.storefront_host_revisions (
    host, revision_number, state, tenant_id, storefront_application_id, reason,
    action_invocation_id, acting_principal_id, recorded_at
  ) values (
    v_host, v_revision, 'RELEASED', p_tenant_id, v_reservation.storefront_application_id, p_payload->>'reason',
    v_action_invocation_id, v_actor_id, v_recorded_at
  );
  return query select jsonb_build_object(
    '_tag', 'released', 'changed', true, 'host', v_host, 'previousRevision', v_reservation.current_revision,
    'revision', v_revision, 'storefrontApplicationId', v_reservation.storefront_application_id
  );
end;
$$;

create or replace function storefront_registry.read_storefront_application_hosts(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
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
      p_tenant_id, v_application.storefront_application_id, clock_timestamp()
    ),
    'storefrontAppId', v_application.storefront_app_id,
    'storefrontApplicationId', v_application.storefront_application_id,
    'tenantId', v_application.tenant_id
  );
end;
$$;
