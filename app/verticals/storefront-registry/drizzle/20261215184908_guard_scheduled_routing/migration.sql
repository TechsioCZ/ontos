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

  if operation = 'CANONICAL' and previous.disposition = 'CANONICAL' then
    return query select jsonb_build_object('_tag','accepted','changed',false,'revision',current_number);
    return;
  end if;

  -- A canonical move may not take over a confirmed redirect or a retired reservation.
  if operation = 'CANONICAL' and previous.disposition is not null then
    return query select conflict; return;
  end if;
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
    -- A revision scheduled before this write could not inspect the new address.
    -- Ignore schedules superseded by a higher, already effective revision.
    if exists (
      select 1 from storefront_registry.storefront_application_revisions future
      left join jsonb_array_elements(future.routing->'languages') planned
        on planned->>'language' = lang
      where future.tenant_id = p_tenant_id and future.storefront_application_id = app_id
        and future.effective_from > statement_timestamp()
        and not exists (
          select 1 from storefront_registry.storefront_application_revisions newer
          where newer.tenant_id = p_tenant_id and newer.storefront_application_id = app_id
            and newer.revision_number > future.revision_number and newer.effective_from <= future.effective_from
        )
        and (planned is null or planned->>'urlSegment' is distinct from route->>'urlSegment'
          or planned->'namespaces' is distinct from route->'namespaces'
          or (not (planned ? 'urlSegment') and exists (
            select 1 from jsonb_array_elements(future.routing->'languages') other
            where other->>'urlSegment' = split_part(address_path,'/',2)
          )))
    ) then return query select conflict; return; end if;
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
        and (address_path !~ ('^' || prefix || '/' || family.value || '/[a-z0-9]+(-[a-z0-9]+)*$')
          or length(split_part(address_path,'/',-1)) > 100
          or family.key is distinct from (case destination->>'kind'
          when 'PRODUCT' then 'product' when 'PRODUCT_CATEGORY' then 'productCategory' when 'CONTENT' then 'content' end))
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
--> statement-breakpoint
-- The credential's tenant is supplied by Core. Point reads and complete inventory are for
-- administration and reconciliation only. Neither constitutes permission to publish a target.
create or replace function storefront_registry.read_storefront_addresses(p_tenant_id uuid, p_payload jsonb)
returns table (payload jsonb)
language plpgsql stable security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  identity_json jsonb := p_payload->'application';
  app_id uuid := (identity_json->>'storefrontApplicationId')::uuid;
  q jsonb := p_payload->'query';
  area jsonb := q->'area';
  prefix text := area->>'pathPrefix';
  page_size integer := (q->>'limit')::integer;
  cursor_base jsonb;
  profile_number integer;
  host_number integer;
  current_number integer;
  page jsonb;
  hit jsonb;
  canonical jsonb;
  conflict constant jsonb := jsonb_build_object('_tag','CONFLICT');
begin
  if p_tenant_id is null or p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid
    or identity_json->>'tenantId' is distinct from p_tenant_id::text then
    raise exception 'Storefront address scope mismatch';
  end if;
  select a.current_revision into profile_number from storefront_registry.storefront_applications a
  where a.tenant_id = p_tenant_id and a.storefront_application_id = app_id
    and a.storefront_app_id = identity_json->>'storefrontAppId';
  if not found then return query select jsonb_build_object('_tag','INVALID_REQUEST'); return; end if;
  select coalesce(max(r.revision),0) into current_number from storefront_registry.storefront_address_revisions r
  where r.tenant_id = p_tenant_id and r.storefront_application_id = app_id;

  if q->>'_tag' = 'INVENTORY' then
    select h.current_revision into host_number from storefront_registry.storefront_host_reservations h
    where h.tenant_id = p_tenant_id and h.storefront_application_id = app_id and h.host = area->>'host';
    if not found or page_size is null or page_size not between 1 and 200 or prefix is null then
      return query select jsonb_build_object('_tag','INVALID_REQUEST'); return;
    end if;
    cursor_base := jsonb_build_object('application',identity_json,'area',area,'hostRevision',host_number,
      'profileRevision',profile_number,'revision',current_number);
    if q ? 'cursor' and ((q->'cursor') - 'after') is distinct from cursor_base then
      return query select conflict; return;
    end if;
    select coalesce(jsonb_agg(to_jsonb(item) order by item.path collate "C"),'[]'::jsonb) into page
    from (
      select distinct on (r.path collate "C") r.host,r.path,r.language,r.target,r.disposition,r.revision
      from storefront_registry.storefront_address_revisions r
      where r.tenant_id = p_tenant_id and r.storefront_application_id = app_id and r.host = area->>'host'
        and (prefix = '/' or r.path = prefix or starts_with(r.path,prefix || '/'))
        and r.path collate "C" > coalesce(q->'cursor'->>'after','')
      order by r.path collate "C",r.revision desc limit page_size + 1
    ) item;
    if jsonb_array_length(page) > page_size then
      return query select jsonb_build_object('_tag','PAGE','revision',current_number,'addresses',page - page_size,
        'cursor', cursor_base || jsonb_build_object('after',page->(page_size - 1)->>'path'));
    else
      return query select jsonb_build_object('_tag','COMPLETE','revision',current_number,'addresses',page);
    end if;
    return;
  end if;

  if q->>'_tag' = 'ADDRESS' then
    select to_jsonb(item) into hit from (
      select r.host,r.path,r.language,r.target,r.disposition,r.revision from storefront_registry.storefront_address_revisions r
      where r.tenant_id = p_tenant_id and r.storefront_application_id = app_id
        and r.host = q->>'host' and r.path = q->>'path' order by r.revision desc limit 1
    ) item;
    -- Only the bound page resolver asks for an alternate. Exact inventory reads
    -- never fall back. Reject ambiguous paths across current hosts.
    if hit is null and p_payload ? 'alternateLanguage' then
      select case when count(distinct candidate.target) = 1
        and (bool_and(candidate.disposition = 'TEMPORARY') or bool_and(candidate.disposition <> 'TEMPORARY'))
        then jsonb_agg(to_jsonb(candidate) order by candidate.revision desc, candidate.host)->0 end into hit
      from (
        select distinct on (r.host) r.host,r.path,r.language,r.target,r.disposition,r.revision
        from storefront_registry.storefront_address_revisions r
        join storefront_registry.storefront_host_reservations h
          on h.tenant_id = r.tenant_id and h.storefront_application_id = r.storefront_application_id
            and h.host = r.host and h.state = 'CURRENT'
        where r.tenant_id = p_tenant_id and r.storefront_application_id = app_id
          and r.path = q->>'path' and r.language = p_payload->>'alternateLanguage'
        order by r.host,r.revision desc
      ) candidate where candidate.disposition in ('CANONICAL','TEMPORARY','PERMANENT');
    end if;
  elsif q->>'_tag' = 'TARGET' then
    hit := q;
  else
    return query select conflict; return;
  end if;
  select to_jsonb(item) into canonical from (
    select distinct on (r.host,r.path) r.host,r.path,r.language,r.target,r.disposition,r.revision
    from storefront_registry.storefront_address_revisions r
    where r.tenant_id = p_tenant_id and r.storefront_application_id = app_id
      and r.language = hit->>'language' and r.target = hit->'target'
    order by r.host,r.path,r.revision desc
  ) item where item.disposition = 'CANONICAL';
  if q->>'_tag' = 'TARGET' then
    hit := canonical;
    if hit is null then
      select to_jsonb(item) into hit from (
        select r.host,r.path,r.language,r.target,r.disposition,r.revision
        from storefront_registry.storefront_address_revisions r
        where r.tenant_id = p_tenant_id and r.storefront_application_id = app_id
          and r.language = q->>'language' and r.target = q->'target'
          and r.disposition in ('GONE','CANONICAL')
        order by r.revision desc limit 1
      ) item where item.disposition = 'GONE';
    end if;
  end if;
  if hit is null then
    return query select jsonb_build_object('_tag','UNKNOWN','revision',current_number);
  else
    return query select jsonb_build_object('_tag','FOUND','address',hit,'revision',current_number) ||
      case when canonical is null or hit->>'disposition' in ('RESERVED','GONE') then '{}'::jsonb
        else jsonb_build_object('canonical',canonical) end;
  end if;
end;
$$;
