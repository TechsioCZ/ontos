-- Every revision records its public publication channels again (#1720, #2385): every definition of this
-- routine since 20261215174102 left the column out, so each revision withdrew the public grant.
-- A language operation keeps the Current grant; a general revision states it, and a silent one publishes none.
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
      'publicPublicationChannels', v_current.public_publication_channels,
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
    effective_from, effective_to, reason, action_invocation_id, acting_principal_id, recorded_at, allowed_origins, routing,
    public_publication_channels
  ) values (
    p_tenant_id, v_application_id, v_revision, p_payload->'allowedChannels', p_payload->>'lifecycle',
    (p_payload->'effectiveInterval'->>'effectiveFrom')::timestamptz,
    nullif(p_payload->'effectiveInterval'->>'effectiveTo', '')::timestamptz,
    p_payload->>'reason', v_action_invocation_id, v_principal_id, v_recorded_at, p_payload->'allowedOrigins',
    coalesce(p_payload->'routing', v_current.routing), coalesce(p_payload->'publicPublicationChannels', '[]'::jsonb)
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
