-- The router classifies the first segment before looking up an unprefixed address.
-- Keep the closed ISO 639-1 set and tag shape aligned with Foundation host/language-tag.ts.
-- A namespace of this bare route takes precedence. A different language's namespaces
-- cannot make an alias safe because that language can be disabled independently.
create or replace function storefront_registry.language_claims_segment(
  p_languages jsonb, p_bare_route jsonb, p_segment text
) returns boolean
language sql immutable strict
set search_path = pg_catalog, pg_temp
as $$
  select exists (
    select 1 from jsonb_array_elements(p_languages) entry
    where entry->>'urlSegment' = p_segment
  ) or (
    p_segment ~ '^[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|[0-9]{3}))?$'
    and not exists (
      select 1 from jsonb_each_text(p_bare_route->'namespaces') family where family.value = p_segment
    )
    and (
      split_part(p_segment, '-', 1) = any(string_to_array(
        'aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en ' ||
        'eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ' ||
        'ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ' ||
        'ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st ' ||
        'su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu', ' '))
      or exists (
        select 1 from jsonb_array_elements(p_languages) entry
        where lower(split_part(entry->>'language', '-', 1)) = split_part(p_segment, '-', 1)
      )
    )
  )
$$;
--> statement-breakpoint
revoke all on function storefront_registry.language_claims_segment(jsonb,jsonb,text) from public;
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
  languages jsonb;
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
    select entry, active.routing->'languages' into route, languages from (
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
          or (not (planned ? 'urlSegment') and storefront_registry.language_claims_segment(
            future.routing->'languages', planned, split_part(address_path,'/',2)
          )))
    ) then return query select conflict; return; end if;
    prefix := coalesce('/' || (route->>'urlSegment'), '');
    if prefix = '' and storefront_registry.language_claims_segment(
      languages, route, split_part(address_path,'/',2)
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
  v_language text := p_payload->>'language';
  v_operation text := p_payload->>'operation';
  v_old jsonb;
  v_next jsonb;
  v_languages jsonb;
  v_position integer;
  v_routing jsonb;
  v_conflict constant jsonb := jsonb_build_object('_tag', 'routing_address_conflict');
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid
    or p_payload->'storefrontApplicationRef'->>'tenantId' is distinct from p_tenant_id::text
    or p_payload->'storefrontApplicationRef'->>'moduleId' is distinct from 'commerce.storefront-registry'
    or p_payload->'storefrontApplicationRef'->>'resourceType' is distinct from 'commerce.storefront-registry.storefront-application' then
    raise exception 'Storefront application scope mismatch';
  end if;


  select * into v_replay from storefront_registry.storefront_application_revisions
  where tenant_id = p_tenant_id and action_invocation_id = v_action_invocation_id;
  if v_replay.storefront_application_revision_id is not null then
    if v_replay.storefront_application_id is distinct from v_application_id
       or v_replay.acting_principal_id is distinct from v_principal_id
       or v_replay.revision_number is distinct from v_expected_revision + 1
       or v_replay.reason is distinct from p_payload->>'reason'
       or (v_operation is not null and v_replay.routing->'languages' is distinct from p_payload->'languages') then
      return query select v_conflict;
      return;
    end if;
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

  -- The action validates the proposed set as a whole. Only one route may differ.
  -- The language capability cannot revise lifecycle, timing, origins, scope or publication policy.
  if v_operation is not null then
    v_routing := v_current.routing;
    v_languages := v_routing->'languages';
    select value, (ordinality - 1)::integer into v_old, v_position
    from jsonb_array_elements(v_languages) with ordinality
    where value->>'language' = v_language;
    select value into v_next from jsonb_array_elements(p_payload->'languages')
    where value->>'language' = v_language;

    if v_next is null or v_next->'enabled' is null or v_operation not in ('CREATE','PREPARE','ENABLE','DISABLE')
      or (v_operation = 'CREATE' and (v_old is not null or v_next->'enabled' <> 'false'::jsonb))
      or (v_operation <> 'CREATE' and v_old is null)
      or (v_operation = 'PREPARE' and (v_old = v_next or v_next->'enabled' is distinct from v_old->'enabled'))
      or (v_operation in ('ENABLE','DISABLE') and (
        v_next - 'enabled' is distinct from v_old - 'enabled'
        or v_next->'enabled' is distinct from to_jsonb(v_operation = 'ENABLE')
        or v_next->'enabled' = v_old->'enabled'
      )) then
      return query select v_conflict;
      return;
    end if;
    if v_operation = 'CREATE' then
      if v_languages = '[]'::jsonb and p_payload ? 'defaultLanguage' then
        v_routing := v_routing || jsonb_build_object('defaultLanguage', v_language);
      end if;
      v_languages := v_languages || jsonb_build_array(v_next);
    else
      v_languages := jsonb_set(v_languages, array[v_position::text], v_next);
    end if;
    if v_languages is distinct from p_payload->'languages'
       or v_routing->'defaultLanguage' is distinct from p_payload->'defaultLanguage' then
      return query select v_conflict;
      return;
    end if;
    p_payload := p_payload || jsonb_build_object(
      'allowedChannels', v_current.allowed_channels, 'allowedOrigins', v_current.allowed_origins,
      'lifecycle', v_current.lifecycle, 'effectiveInterval', jsonb_build_object(
        'effectiveFrom', v_current.effective_from, 'effectiveTo', v_current.effective_to),
      'routing', jsonb_set(v_routing, '{languages}', v_languages)
    );
  elsif p_payload ? 'routing' and p_payload#>'{routing,languages}' is distinct from v_current.routing->'languages' then
    -- The general application Action may set metadata but cannot create, edit, remove or enable languages.
    return query select v_conflict;
    return;
  end if;
  perform storefront_registry.assert_revision_payload(p_payload, true);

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
          -- A new namespace must not turn an existing free-form alias into a typed path.
          or exists (
            select 1 from jsonb_each_text(new_route->'namespaces') family
            where family.value = split_part(address.path, '/', case when new_route ? 'urlSegment' then 3 else 2 end)
              and family.value is distinct from old_route->'namespaces'->>family.key
          )
          or (not (new_route ? 'urlSegment') and storefront_registry.language_claims_segment(
            p_payload->'routing'->'languages', new_route, split_part(address.path, '/', 2)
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
