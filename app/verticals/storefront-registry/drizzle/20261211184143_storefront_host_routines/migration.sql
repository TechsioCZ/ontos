-- Storefront host admission (ADR-0038, ADR-0040): one global reservation row per public hostname.
-- The tables carry no Tenant column to filter on and no row level security, because a host is unique over every
-- Tenant; the runtime role has no privilege on them, and only the routines below read or write them. Each routine
-- states the Tenant it acts for, checks it against the verified scope, and never returns another Tenant's holder.
revoke all on table storefront_registry.storefront_host_reservations from public, ontos_runtime;
revoke all on table storefront_registry.storefront_host_revisions from public, ontos_runtime;

create or replace function storefront_registry.reject_host_revision_mutation()
returns trigger language plpgsql as $$
begin
  raise exception 'Storefront host revision history is append-only';
end;
$$;

create trigger storefront_registry_host_revisions_append_only
before update or delete on storefront_registry.storefront_host_revisions
for each row execute function storefront_registry.reject_host_revision_mutation();

-- A reservation is never deleted and never changes hands: only its state and revision move. A released host stays with
-- the application that held it, so no Tenant or application inherits the addresses of another.
create or replace function storefront_registry.guard_host_reservation()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'A Storefront host reservation is never deleted';
  end if;
  if new.host is distinct from old.host
    or new.tenant_id is distinct from old.tenant_id
    or new.storefront_application_id is distinct from old.storefront_application_id
    or new.host_normalizer_version is distinct from old.host_normalizer_version
    or new.created_at is distinct from old.created_at then
    raise exception 'A Storefront host reservation never changes hands';
  end if;
  if new.current_revision <> old.current_revision + 1 then
    raise exception 'A Storefront host reservation moves one revision at a time';
  end if;
  return new;
end;
$$;

create trigger storefront_registry_host_reservations_guard
before update or delete on storefront_registry.storefront_host_reservations
for each row execute function storefront_registry.guard_host_reservation();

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
    or p_payload->>'host' !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$' then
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
  v_expected integer := (p_payload->>'expectedRevision')::integer;
  v_application storefront_registry.storefront_applications%rowtype;
  v_replay storefront_registry.storefront_host_revisions%rowtype;
  v_reservation storefront_registry.storefront_host_reservations%rowtype;
  v_inserted boolean;
  v_revision integer;
begin
  perform storefront_registry.assert_host_command(p_tenant_id, p_payload);

  select * into v_replay from storefront_registry.storefront_host_revisions
  where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
  if v_replay.storefront_host_revision_id is not null then
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'host', v_replay.host, 'revision', v_replay.revision_number,
      'storefrontApplicationId', v_replay.storefront_application_id
    );
    return;
  end if;

  -- Serializes the claims of one application, so its host count is exact; a revise of it waits for this transaction.
  select * into v_application from storefront_registry.storefront_applications
  where tenant_id = p_tenant_id and storefront_application_id = v_application_id
  for update;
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
  v_expected integer := (p_payload->>'expectedRevision')::integer;
  v_replay storefront_registry.storefront_host_revisions%rowtype;
  v_reservation storefront_registry.storefront_host_reservations%rowtype;
  v_revision integer;
begin
  perform storefront_registry.assert_host_command(p_tenant_id, p_payload);

  select * into v_replay from storefront_registry.storefront_host_revisions
  where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
  if v_replay.storefront_host_revision_id is not null then
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'host', v_replay.host, 'previousRevision', v_replay.revision_number - 1,
      'revision', v_replay.revision_number, 'storefrontApplicationId', v_replay.storefront_application_id
    );
    return;
  end if;

  select * into v_reservation from storefront_registry.storefront_host_reservations
  where host = v_host for update;
  if v_reservation.host is null or v_reservation.tenant_id is distinct from p_tenant_id then
    return query select jsonb_build_object('_tag', 'host_not_found');
    return;
  end if;
  if v_reservation.state = 'RELEASED' then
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

-- The hosts of the application the calling client Principal is bound to, each at its state now, and the lifecycle of
-- that application now. The Principal and the Tenant are the verified scope's: a client reads only its own application,
-- and the answer holds no other Tenant's data. A released host is listed so it can be told from one never held.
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
    'storefrontApplicationId', v_application.storefront_application_id
  );
end;
$$;

revoke all on function storefront_registry.storefront_application_lifecycle_at(uuid, uuid, timestamptz) from public;
revoke all on function storefront_registry.assert_host_command(uuid, jsonb) from public;
revoke all on function storefront_registry.claim_storefront_host(uuid, jsonb) from public;
revoke all on function storefront_registry.release_storefront_host(uuid, jsonb) from public;
revoke all on function storefront_registry.read_storefront_application_hosts(uuid, jsonb) from public;
grant execute on function storefront_registry.claim_storefront_host(uuid, jsonb) to ontos_runtime;
grant execute on function storefront_registry.release_storefront_host(uuid, jsonb) to ontos_runtime;
grant execute on function storefront_registry.read_storefront_application_hosts(uuid, jsonb) to ontos_runtime;
