-- Preserve the immutable global identity. A holder change additionally needs
-- the next journal entry already written in the same transaction.
create or replace function storefront_registry.guard_host_reservation()
returns trigger language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'A Storefront host reservation is never deleted';
  end if;
  if new.host is distinct from old.host or new.tenant_id is distinct from old.tenant_id
    or new.host_normalizer_version is distinct from old.host_normalizer_version
    or new.created_at is distinct from old.created_at then
    raise exception 'A Storefront host reservation never changes hands across Tenants or identities';
  end if;
  if new.current_revision <> old.current_revision + 1 then
    raise exception 'A Storefront host reservation moves one revision at a time';
  end if;
  if new.storefront_application_id is distinct from old.storefront_application_id and (
    old.state <> 'RELEASED' or new.state <> 'CURRENT' or not exists (
      select 1 from storefront_registry.storefront_host_revisions r
      where r.host = new.host and r.tenant_id = new.tenant_id and r.revision_number = new.current_revision
        and r.state = new.state and r.storefront_application_id = new.storefront_application_id
    )) then
    raise exception 'Changing a Storefront host holder requires a journaled transfer after release';
  end if;
  return new;
end;
$$;
--> statement-breakpoint
-- A release preserves ownership. Only this explicit command may change the holder,
-- and only while every historical route, site scope and address is absent.
create function storefront_registry.transfer_storefront_host(p_tenant_id uuid, p_payload jsonb)
returns table (payload jsonb)
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  hostname text := p_payload->>'host';
  destination uuid := (p_payload->>'toStorefrontApplicationId')::uuid;
  expected bigint := (p_payload->>'expectedRevision')::bigint;
  invocation uuid := (p_payload->>'actionInvocationId')::uuid;
  actor uuid := (p_payload->>'principalId')::uuid;
  application storefront_registry.storefront_applications%rowtype;
  reservation storefront_registry.storefront_host_reservations%rowtype;
  replay storefront_registry.storefront_host_revisions%rowtype;
  next_revision integer;
begin
  perform storefront_registry.assert_host_command(p_tenant_id, p_payload);

  -- Use the application-before-host order of claims and address changes.
  -- Lock both applications in stable order even for simultaneous opposite transfers.
  perform 1 from storefront_registry.storefront_applications a
    where a.tenant_id = p_tenant_id and (a.storefront_application_id = destination or
      a.storefront_application_id = (select h.storefront_application_id
        from storefront_registry.storefront_host_reservations h
        where h.tenant_id = p_tenant_id and h.host = hostname))
    order by a.storefront_application_id for update;
  select * into application from storefront_registry.storefront_applications a
    where a.tenant_id = p_tenant_id and a.storefront_application_id = destination;
  if not found then
    return query select jsonb_build_object('_tag','application_not_found'); return;
  end if;
  if application.storefront_app_id is distinct from p_payload->>'toStorefrontAppId' then
    return query select jsonb_build_object('_tag','application_identity_mismatch'); return;
  end if;
  select * into reservation from storefront_registry.storefront_host_reservations h
    where h.host = hostname and h.tenant_id = p_tenant_id for update;
  if not found then
    return query select jsonb_build_object('_tag','host_not_found'); return;
  end if;

  -- Only a change of holder following a release is a transfer. A claim or
  -- release with the same invocation ID must never count as a successful retry.
  select * into replay from storefront_registry.storefront_host_revisions r
    where r.tenant_id = p_tenant_id and r.action_invocation_id = invocation;
  if found then
    if replay.host = hostname and replay.storefront_application_id = destination
      and replay.state = 'CURRENT' and replay.revision_number - 1 = expected
      and replay.acting_principal_id = actor and replay.reason = p_payload->>'reason'
      and exists (select 1 from storefront_registry.storefront_host_revisions r
        where r.host = hostname and r.tenant_id = p_tenant_id and r.revision_number = expected
          and r.storefront_application_id <> destination and r.state = 'RELEASED') then
      return query select jsonb_build_object('_tag','transferred','changed',false,'host',hostname,
        'revision',replay.revision_number,'storefrontApplicationId',destination);
    else
      return query select jsonb_build_object('_tag','revision_conflict');
    end if;
    return;
  end if;

  if reservation.current_revision is distinct from expected then
    return query select jsonb_build_object('_tag','revision_conflict'); return;
  end if;
  if reservation.state <> 'RELEASED' or reservation.storefront_application_id = destination then
    return query select jsonb_build_object('_tag','host_already_claimed'); return;
  end if;
  if storefront_registry.storefront_application_lifecycle_at(p_tenant_id,destination,clock_timestamp())
      is distinct from 'ACTIVE' then
    return query select jsonb_build_object('_tag','application_not_current'); return;
  end if;
  if (select count(*) from storefront_registry.storefront_host_reservations h
        where h.tenant_id = p_tenant_id and h.storefront_application_id = destination) >= 200 then
    return query select jsonb_build_object('_tag','host_limit_reached'); return;
  end if;

  if not exists (select 1 from storefront_registry.storefront_host_revisions r
       where r.host = hostname and r.tenant_id = p_tenant_id and r.revision_number = expected
         and r.storefront_application_id = reservation.storefront_application_id and r.state = 'RELEASED')
    or exists (select 1 from storefront_registry.storefront_address_revisions r
      where r.tenant_id = p_tenant_id and r.host = hostname)
    or exists (select 1 from storefront_registry.storefront_application_revisions r
      where r.tenant_id = p_tenant_id and (
        r.routing->'languages' @> jsonb_build_array(jsonb_build_object('preferredHost',hostname))
        or r.routing->'siteScopes' @> jsonb_build_array(jsonb_build_object('host',hostname)))) then
    return query select jsonb_build_object('_tag','reservation_preservation_unproven'); return;
  end if;

  next_revision := reservation.current_revision + 1;
  insert into storefront_registry.storefront_host_revisions (
    host, revision_number, state, tenant_id, storefront_application_id, reason,
    action_invocation_id, acting_principal_id, recorded_at
  ) values (
    hostname, next_revision, 'CURRENT', p_tenant_id, destination, p_payload->>'reason',
    invocation, actor, (p_payload->>'recordedAt')::timestamptz
  );
  update storefront_registry.storefront_host_reservations
    set storefront_application_id = destination, state = 'CURRENT', current_revision = next_revision
    where host = hostname and tenant_id = p_tenant_id;
  return query select jsonb_build_object('_tag','transferred','changed',true,'host',hostname,
    'revision',next_revision,'storefrontApplicationId',destination);
end;
$$;
revoke all on function storefront_registry.transfer_storefront_host(uuid,jsonb) from public;
grant execute on function storefront_registry.transfer_storefront_host(uuid,jsonb) to ontos_runtime;
