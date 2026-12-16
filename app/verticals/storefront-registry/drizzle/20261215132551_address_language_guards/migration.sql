-- Every operation on a Storefront takes its application lock before inspecting the latest journal rows.
-- Aliases store a target, never a URL, so a canonical move requires no chain rewrites.
create or replace function storefront_registry.change_storefront_address(p_tenant_id uuid, p_payload jsonb)
returns table (payload jsonb)
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  app_id uuid := (p_payload->'application'->>'storefrontApplicationId')::uuid;
  invocation uuid := (p_payload->>'actionInvocationId')::uuid;
  actor uuid := (p_payload->>'principalId')::uuid;
  address_host text := p_payload->>'host';
  address_path text := p_payload->>'path';
  lang text := p_payload->>'language';
  destination jsonb := p_payload->'target';
  operation text := p_payload->>'disposition';
  route jsonb;
  prefix text;
  namespace text;
  previous storefront_registry.storefront_address_revisions%rowtype;
  canonical storefront_registry.storefront_address_revisions%rowtype;
  current_number integer;
  conflict constant jsonb := jsonb_build_object('_tag', 'conflict');
begin
  if p_tenant_id is null or p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid
    or p_payload->'application'->>'tenantId' is distinct from p_tenant_id::text then
    raise exception 'Storefront address scope mismatch';
  end if;
  perform 1 from storefront_registry.storefront_applications a
  where a.tenant_id = p_tenant_id and a.storefront_application_id = app_id
    and a.storefront_app_id = p_payload->'application'->>'storefrontAppId' for update;
  if not found then return query select conflict; return; end if;

  select r.revision into current_number from storefront_registry.storefront_address_revisions r
  where r.tenant_id = p_tenant_id and r.action_invocation_id = invocation
    and r.storefront_application_id = app_id and r.acting_principal_id = actor and r.host = address_host
    and r.path = address_path and r.target = destination and r.language = lang and r.disposition = operation
    and r.revision = (p_payload->>'expectedRevision')::integer + 1 and r.reason = p_payload->>'reason';
  if found then
    return query select jsonb_build_object('_tag','accepted','changed',false,'revision',current_number);
    return;
  end if;
  select coalesce(max(r.revision),0) into current_number from storefront_registry.storefront_address_revisions r
  where r.tenant_id = p_tenant_id and r.storefront_application_id = app_id;
  if current_number is distinct from (p_payload->>'expectedRevision')::integer or exists (
    select 1 from storefront_registry.storefront_address_revisions r
    where r.tenant_id = p_tenant_id and r.action_invocation_id = invocation
  ) then return query select conflict; return; end if;

  perform 1 from storefront_registry.storefront_host_reservations h
  where h.host = address_host and h.tenant_id = p_tenant_id and h.storefront_application_id = app_id
    and h.state = 'CURRENT' for share;
  if not found then return query select conflict; return; end if;

  select r.* into previous from storefront_registry.storefront_address_revisions r
    where r.host = address_host and r.path = address_path order by r.revision desc limit 1;
  if found and (previous.tenant_id <> p_tenant_id or previous.storefront_application_id <> app_id
    or previous.target <> destination or previous.language <> lang) then
    return query select conflict; return;
  end if;
  select latest.* into canonical from (
    select distinct on (r.host,r.path) r.* from storefront_registry.storefront_address_revisions r
    where r.tenant_id = p_tenant_id and r.storefront_application_id = app_id
      and r.language = lang and r.target = destination
    order by r.host,r.path,r.revision desc
  ) latest where latest.disposition = 'CANONICAL';

  if operation in ('RESERVED','GONE') then
    if previous.disposition is null or
      (operation = 'GONE' and previous.disposition <> 'CANONICAL') or
      (operation = 'RESERVED' and previous.disposition not in ('PERMANENT','TEMPORARY')) then
      return query select conflict; return;
    end if;
  else
    select entry into route from (
      select rev.routing, rev.lifecycle, rev.effective_to from storefront_registry.storefront_application_revisions rev
      where rev.tenant_id = p_tenant_id and rev.storefront_application_id = app_id
        and rev.effective_from <= statement_timestamp() order by rev.revision_number desc limit 1
    ) active, jsonb_array_elements(active.routing->'languages') entry
    where entry->>'language' = lang and active.lifecycle = 'ACTIVE'
      and (active.effective_to is null or active.effective_to > statement_timestamp());
    if route is null or address_path !~ '^(/|(/[a-z0-9]+(-[a-z0-9]+)*)+)$'
      or address_path ~ '^/(api|health|static|upload|assets|_next|storefront)(/|$)' then
      return query select conflict; return;
    end if;
    prefix := coalesce('/' || (route->>'urlSegment'), '');
    -- Disabled languages retain their prefixes. A bare route must never shadow them.
    if prefix = '' and exists (
      select 1 from (
        select rev.routing from storefront_registry.storefront_application_revisions rev
        where rev.tenant_id = p_tenant_id and rev.storefront_application_id = app_id
          and rev.effective_from <= statement_timestamp() order by rev.revision_number desc limit 1
      ) active, jsonb_array_elements(active.routing->'languages') entry
      where entry->>'urlSegment' = split_part(address_path,'/',2)
    ) then return query select conflict; return; end if;
    if exists (
      select 1 from jsonb_each_text(route->'namespaces') family
      where family.value = split_part(substr(address_path,length(prefix)+1),'/',2)
        and family.key is distinct from (case destination->>'kind'
          when 'PRODUCT' then 'product' when 'PRODUCT_CATEGORY' then 'productCategory' when 'CONTENT' then 'content' end)
    ) then return query select conflict; return; end if;
    if operation = 'CANONICAL' then
      namespace := route->'namespaces'->>(case destination->>'kind'
        when 'PRODUCT' then 'product' when 'PRODUCT_CATEGORY' then 'productCategory' when 'CONTENT' then 'content' end);
      if address_host is distinct from route->>'preferredHost'
        or (case when destination->>'kind' = 'HOMEPAGE' then address_path <> coalesce(nullif(prefix,''),'/')
             else namespace is null or address_path !~ ('^' || prefix || '/' || namespace || '/[a-z0-9]+(-[a-z0-9]+)*$')
               or length(split_part(address_path,'/',-1)) > 100 end) then
        return query select conflict; return;
      end if;
    elsif operation not in ('PERMANENT','TEMPORARY') or canonical.host is null
      or previous.disposition = 'CANONICAL' or address_path = '/' or address_path not like prefix || '/%' then
      return query select conflict; return;
    end if;
  end if;

  current_number := current_number + 1;
  insert into storefront_registry.storefront_address_revisions
    (tenant_id, storefront_application_id, revision, host, path, language, target, disposition,
     action_invocation_id, acting_principal_id, reason, recorded_at)
  select p_tenant_id, app_id, current_number, change.host, change.path, lang, destination, change.disposition,
    invocation, actor, p_payload->>'reason', (p_payload->>'recordedAt')::timestamptz
  from (
    select address_host as host, address_path as path, operation as disposition
    union all
    select canonical.host, canonical.path, 'PERMANENT'
    where operation = 'CANONICAL' and canonical.host is not null
      and (canonical.host,canonical.path) <> (address_host,address_path)
  ) change;
  perform storefront_registry.advance_generation(p_tenant_id, invocation, (p_payload->>'recordedAt')::timestamptz);
  return query select jsonb_build_object('_tag','accepted','changed',true,'revision',current_number);
end;
$$;
revoke all on function storefront_registry.change_storefront_address(uuid,jsonb) from public;
grant execute on function storefront_registry.change_storefront_address(uuid,jsonb) to ontos_runtime;
