-- Review fixes for the Storefront host routines (#1568), the second round, as a new migration over the unreleased ones.
-- M1: a command that changed nothing (a claim of a host already held, a release of one already released) records
--     nothing, so a caller who sends fresh invocation ids cannot grow any table. Such a command is naturally idempotent:
--     its retry is decided on the host as it is and answers `reused` again; the answer of a command that changed a host
--     still comes from its revision row. The no-op table of the first review round is dropped by the schema migration.
-- L1: the host check and the command check also refuse a last label that is a hexadecimal number (`0x`, `0xff`),
--     which the URL parser reads as an IPv4 number. Whether a punycode label decodes stays the normalizer's.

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
    or p_payload->>'host' !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*(?=[a-z0-9-]*[a-z])(?!0x[0-9a-f]*$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$' then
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
