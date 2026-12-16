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

    if exists (
      select 1 from jsonb_array_elements(p_payload->'routing'->'siteScopes') area
      where not exists (
        select 1 from storefront_registry.storefront_host_reservations h
        where h.tenant_id = p_tenant_id and h.storefront_application_id = v_application_id
          and h.host = area->>'host' and h.state = 'CURRENT'
      )
    ) then
      return query select jsonb_build_object('_tag', 'routing_host_not_current');
      return;
    end if;

    -- Address writes take this same application lock. Disablement and preferred-host
    -- changes preserve assignments, but a namespace edit must never strand them.
    if exists (
      select 1
      from storefront_registry.storefront_address_revisions address
      left join jsonb_array_elements(v_current.routing->'languages') old_route
        on old_route->>'language' = address.language
      left join jsonb_array_elements(p_payload->'routing'->'languages') new_route
        on new_route->>'language' = address.language
      where address.tenant_id = p_tenant_id and address.storefront_application_id = v_application_id
        and (new_route is null or old_route is null
          or new_route->>'urlSegment' is distinct from old_route->>'urlSegment'
          or exists (
            select 1 from jsonb_each_text(old_route->'namespaces') family
            where family.value = split_part(address.path, '/', case when old_route ? 'urlSegment' then 3 else 2 end)
              and family.value is distinct from new_route->'namespaces'->>family.key
          )
          or (not (new_route ? 'urlSegment') and exists (
            select 1 from jsonb_array_elements(p_payload->'routing'->'languages') other
            where other->>'urlSegment' = split_part(address.path, '/', 2)
          )))
    ) then
      return query select jsonb_build_object('_tag', 'routing_address_conflict');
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
      select case when count(*) = 1 then jsonb_agg(to_jsonb(candidate))->0 end into hit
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
--> statement-breakpoint
-- A new preferred host directs future assignments. Existing canonicals stay on their claimed host until explicitly moved.
-- Only the Read supplies actor identity, from Core's verified principal. This routine
-- observes application scope, live hosts and assignments in one statement snapshot.
create or replace function storefront_registry.read_scoped_storefront_addresses(p_tenant_id uuid, p_payload jsonb)
returns table(payload jsonb)
language plpgsql stable security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  identity_json jsonb := p_payload->'application';
  app_id uuid := (identity_json->>'storefrontApplicationId')::uuid;
  actor text := p_payload->>'readerPrincipalId';
  q jsonb := p_payload->'query';
  profile storefront_registry.storefront_application_revisions%rowtype;
  destination text;
  current_hosts jsonb;
  result jsonb;
  links jsonb;
  denied constant jsonb := jsonb_build_object('_tag','DENIED');
begin
  if p_tenant_id is null or p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid
     or identity_json->>'tenantId' is distinct from p_tenant_id::text then
    return query select denied; return;
  end if;
  select r.* into profile
  from storefront_registry.storefront_applications a
  join storefront_registry.storefront_application_revisions r
    on a.tenant_id=r.tenant_id and a.storefront_application_id=r.storefront_application_id
  where a.tenant_id=p_tenant_id and a.storefront_application_id=app_id
    and a.storefront_app_id=identity_json->>'storefrontAppId'
    and r.revision_number<=a.current_revision and r.effective_from<=statement_timestamp()
  order by r.revision_number desc limit 1;
  if not found or (actor is not null and
    (actor is distinct from profile.routing#>>'{readers,publication}' and
      (q->>'_tag' is distinct from 'LINKS' or actor is distinct from profile.routing#>>'{readers,search}'))) then
    return query select denied; return;
  end if;
  if actor is not null or q->>'_tag' in ('LINKS','PROFILE') then
    if storefront_registry.storefront_application_lifecycle_at(p_tenant_id,app_id,statement_timestamp()) is distinct from 'ACTIVE' then
      return query select denied; return;
    end if;
  end if;
  -- A publication principal cannot invent an inventory boundary. An authorized
  -- staff read still needs access to released hosts for historical accounting.
  if actor is not null and q->>'_tag' = 'INVENTORY' and not exists (
    select 1 from jsonb_array_elements(profile.routing->'siteScopes') scope
    join storefront_registry.storefront_host_reservations h on h.host = scope->>'host'
    where scope = q->'area' and h.tenant_id = p_tenant_id and h.storefront_application_id = app_id
      and h.state = 'CURRENT'
  ) then
    return query select denied; return;
  end if;
  if q->>'_tag' not in ('LINKS','PROFILE') then
    return query select r.payload from storefront_registry.read_storefront_addresses(p_tenant_id,p_payload) r;
    return;
  end if;
  select jsonb_build_object('application',identity_json,'profileRevision',profile.revision_number,
    'revision',coalesce(max(r.revision),0)) into result
    from storefront_registry.storefront_address_revisions r
    where r.tenant_id=p_tenant_id and r.storefront_application_id=app_id;
  select coalesce(jsonb_agg(h.host order by h.host),'[]'::jsonb) into current_hosts
    from storefront_registry.storefront_host_reservations h
    where h.tenant_id=p_tenant_id and h.storefront_application_id=app_id and h.state='CURRENT';
  if q->>'_tag'='PROFILE' then
    return query select result || jsonb_build_object('_tag','PROFILE','hosts',current_hosts,'routing',profile.routing-'readers'-'siteScopes',
      'siteScopes', coalesce((select jsonb_agg(scope) from jsonb_array_elements(profile.routing->'siteScopes') scope
        where current_hosts ? (scope->>'host')), '[]'::jsonb));
    return;
  end if;
  -- Search requests links only for its previously verified B2C hits. No history,
  -- alias, disabled language, released host or retired row leaves this projection.
  select route->>'preferredHost' into destination from jsonb_array_elements(profile.routing->'languages') route
    where route->>'language'=q->>'language' and route->'enabled'='true'::jsonb
      and current_hosts ? (route->>'preferredHost') and profile.allowed_channels ? 'B2C';
  select coalesce(jsonb_agg(jsonb_build_object('productId',entry.target#>>'{productRef,resourceId}',
    'url',case when entry.host='localhost' then 'http://' else 'https://' end || entry.host || entry.path)
    order by entry.path),'[]'::jsonb) into links from (
      select distinct on (r.host,r.path) r.host,r.path,r.target,r.disposition
      from storefront_registry.storefront_address_revisions r
      where r.tenant_id=p_tenant_id and r.storefront_application_id=app_id and destination is not null and current_hosts ? r.host
        and r.language=q->>'language' and r.target->>'kind'='PRODUCT'
        and r.target#>>'{productRef,tenantId}'=p_tenant_id::text
        and q->'productIds' ? (r.target#>>'{productRef,resourceId}')
      order by r.host,r.path,r.revision desc
    ) entry where entry.disposition='CANONICAL';
  -- A verified Variant may be selected only with the parameter configured for this application.
  if profile.routing->>'variantParameter' is not null then
    result := result || jsonb_build_object('variantParameter',profile.routing->>'variantParameter');
  end if;
  return query select result || jsonb_build_object('_tag','LINKS','language',q->>'language','links',links);
end;
$$;
