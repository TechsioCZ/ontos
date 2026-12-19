-- Each Storefront application revision states which of its allowed channels publish offers to anyone (#1720).
-- Register and revise record the statement, a revision that omits it publishes none, and the Current read and the
-- Tenant list answer it.
create or replace function storefront_registry.assert_revision_payload(p_payload jsonb, p_allow_terminal boolean)
returns void language plpgsql immutable
set search_path = pg_catalog, pg_temp
as $$
declare
  v_from timestamptz := (p_payload->'effectiveInterval'->>'effectiveFrom')::timestamptz;
  v_to timestamptz := nullif(p_payload->'effectiveInterval'->>'effectiveTo', '')::timestamptz;
  v_channel_count integer;
  v_distinct_channel_count integer;
begin
  if jsonb_typeof(p_payload->'allowedChannels') is distinct from 'array'
    or jsonb_array_length(p_payload->'allowedChannels') = 0 then
    raise exception 'At least one allowed Storefront channel is required';
  end if;
  select count(*), count(distinct value)
    into v_channel_count, v_distinct_channel_count
  from jsonb_array_elements_text(p_payload->'allowedChannels');
  if v_channel_count <> v_distinct_channel_count
    or exists (
      select 1 from jsonb_array_elements_text(p_payload->'allowedChannels') channel(value)
      where channel.value not in ('B2C', 'B2B')
    ) then
    raise exception 'Storefront channels must be unique B2C or B2B values';
  end if;
  if jsonb_typeof(p_payload->'allowedOrigins') is distinct from 'array'
    or jsonb_array_length(p_payload->'allowedOrigins') > 20
    or exists (
      select 1 from jsonb_array_elements(p_payload->'allowedOrigins') origin(value)
      where jsonb_typeof(origin.value) is distinct from 'string'
    )
    or (select count(*) <> count(distinct value) from jsonb_array_elements_text(p_payload->'allowedOrigins')) then
    raise exception 'Storefront allowed origins must be at most 20 unique origins';
  end if;
  if p_payload ? 'publicPublicationChannels' then
    if jsonb_typeof(p_payload->'publicPublicationChannels') is distinct from 'array'
      or (select count(*) <> count(distinct value) from jsonb_array_elements_text(p_payload->'publicPublicationChannels'))
      or not (p_payload->'allowedChannels') @> (p_payload->'publicPublicationChannels') then
      raise exception 'Storefront public publication channels must be unique allowed channels';
    end if;
  end if;
  if v_from is null or (v_to is not null and v_to <= v_from) then
    raise exception 'Storefront effective interval is invalid';
  end if;
  if p_payload->>'lifecycle' not in ('DRAFT', 'ACTIVE', 'SUSPENDED', 'RETIRED')
    or (not p_allow_terminal and p_payload->>'lifecycle' not in ('DRAFT', 'ACTIVE')) then
    raise exception 'Storefront lifecycle is invalid for this operation';
  end if;
  if nullif(btrim(p_payload->>'reason'), '') is null or length(p_payload->>'reason') > 500 then
    raise exception 'Storefront revision reason is invalid';
  end if;
end;
$$;

create or replace function storefront_registry.register_storefront_application(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_application_id uuid;
  v_generation integer;
  v_action_invocation_id uuid := (p_payload->>'actionInvocationId')::uuid;
  v_principal_id uuid := (p_payload->>'principalId')::uuid;
  v_recorded_at timestamptz := (p_payload->>'recordedAt')::timestamptz;
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Tenant scope mismatch';
  end if;
  perform storefront_registry.assert_revision_payload(p_payload, false);

  select revision.storefront_application_id, coalesce(generation.generation, 0)
    into v_application_id, v_generation
  from storefront_registry.storefront_application_revisions revision
  left join storefront_registry.storefront_registry_generations generation using (tenant_id)
  where revision.tenant_id = p_tenant_id and revision.action_invocation_id = v_action_invocation_id;
  if v_application_id is not null then
    return query select jsonb_build_object(
      '_tag', 'reused', 'changed', false, 'generation', v_generation, 'revision', 1,
      'storefrontApplicationId', v_application_id
    );
    return;
  end if;

  insert into storefront_registry.storefront_applications (
    tenant_id, storefront_app_id, current_revision, created_at
  ) values (p_tenant_id, p_payload->>'storefrontAppId', 1, v_recorded_at)
  on conflict (tenant_id, storefront_app_id) do nothing
  returning storefront_application_id into v_application_id;
  if v_application_id is null then
    return query select jsonb_build_object('_tag', 'application_already_registered');
    return;
  end if;

  insert into storefront_registry.storefront_application_revisions (
    tenant_id, storefront_application_id, revision_number, allowed_channels, lifecycle,
    effective_from, effective_to, reason, action_invocation_id, acting_principal_id, recorded_at, allowed_origins,
    public_publication_channels
  ) values (
    p_tenant_id, v_application_id, 1, p_payload->'allowedChannels', p_payload->>'lifecycle',
    (p_payload->'effectiveInterval'->>'effectiveFrom')::timestamptz,
    nullif(p_payload->'effectiveInterval'->>'effectiveTo', '')::timestamptz,
    p_payload->>'reason', v_action_invocation_id, v_principal_id, v_recorded_at, p_payload->'allowedOrigins',
    coalesce(p_payload->'publicPublicationChannels', '[]'::jsonb)
  );
  v_generation := storefront_registry.advance_generation(p_tenant_id, v_action_invocation_id, v_recorded_at);
  return query select jsonb_build_object(
    '_tag', 'created', 'changed', true, 'generation', v_generation, 'revision', 1,
    'storefrontApplicationId', v_application_id
  );
end;
$$;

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

  v_revision := v_application.current_revision + 1;
  insert into storefront_registry.storefront_application_revisions (
    tenant_id, storefront_application_id, revision_number, allowed_channels, lifecycle,
    effective_from, effective_to, reason, action_invocation_id, acting_principal_id, recorded_at, allowed_origins,
    public_publication_channels
  ) values (
    p_tenant_id, v_application_id, v_revision, p_payload->'allowedChannels', p_payload->>'lifecycle',
    (p_payload->'effectiveInterval'->>'effectiveFrom')::timestamptz,
    nullif(p_payload->'effectiveInterval'->>'effectiveTo', '')::timestamptz,
    p_payload->>'reason', v_action_invocation_id, v_principal_id, v_recorded_at, p_payload->'allowedOrigins',
    coalesce(p_payload->'publicPublicationChannels', '[]'::jsonb)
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

create or replace function storefront_registry.read_current_storefront_application(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_application storefront_registry.storefront_applications%rowtype;
  v_revision storefront_registry.storefront_application_revisions%rowtype;
  v_generation integer;
  v_observed_at timestamptz := clock_timestamp();
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Tenant scope mismatch';
  end if;

  select * into v_application
  from storefront_registry.storefront_applications
  where tenant_id = p_tenant_id and storefront_app_id = p_payload->>'storefrontAppId'
    and (
      p_payload->>'expectedStorefrontApplicationId' is null
      or storefront_application_id = (p_payload->>'expectedStorefrontApplicationId')::uuid
    );

  select coalesce(generation, 0) into v_generation
  from storefront_registry.storefront_registry_generations where tenant_id = p_tenant_id;

  if not found or v_application.storefront_application_id is null then
    return query select jsonb_build_object(
      '_tag', 'not_found', 'generation', coalesce(v_generation, 0), 'observedAt', v_observed_at
    );
    return;
  end if;

  -- The latest revision effective at the instant; when none is yet, the latest write, which the caller then finds
  -- outside its effective interval.
  select * into strict v_revision
  from storefront_registry.storefront_application_revisions
  where tenant_id = p_tenant_id
    and storefront_application_id = v_application.storefront_application_id
    and revision_number <= v_application.current_revision
  order by coalesce(effective_from <= (p_payload->>'effectiveAt')::timestamptz, false) desc, revision_number desc
  limit 1;

  return query select jsonb_build_object(
    '_tag', 'found',
    'current', jsonb_build_object(
      'allowedChannels', v_revision.allowed_channels,
      'allowedOrigins', v_revision.allowed_origins,
      'effectiveFrom', v_revision.effective_from,
      -- A later revision scheduled to take effect ends this one's applicability, even when it has no explicit end.
      'effectiveTo', (
        select min(boundary) from (
          select v_revision.effective_to as boundary
          union all
          select later.effective_from
          from storefront_registry.storefront_application_revisions later
          where later.tenant_id = p_tenant_id
            and later.storefront_application_id = v_application.storefront_application_id
            and later.revision_number > v_revision.revision_number
            and later.revision_number <= v_application.current_revision
            and later.effective_from > v_revision.effective_from
        ) boundaries
      ),
      'generation', coalesce(v_generation, 0),
      'lifecycle', v_revision.lifecycle,
      'observedAt', least(v_observed_at, (p_payload->>'effectiveAt')::timestamptz),
      'publicPublicationChannels', v_revision.public_publication_channels,
      'revision', v_revision.revision_number,
      'storefrontApplicationId', v_application.storefront_application_id
    )
  );
end;
$$;

create or replace function storefront_registry.read_storefront_applications(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_at timestamptz := (p_payload->>'at')::timestamptz;
  v_observed_at timestamptz;
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Tenant scope mismatch';
  end if;
  if v_at is null then
    raise exception 'Storefront application list instant is required';
  end if;
  v_observed_at := least(clock_timestamp(), v_at);

  return query
  with bounded as (
    select application.storefront_application_id, application.storefront_app_id, revision.revision_number,
      revision.allowed_channels, revision.allowed_origins, revision.lifecycle, revision.effective_from,
      revision.effective_to, revision.public_publication_channels
    from storefront_registry.storefront_applications application
    join storefront_registry.storefront_application_revisions revision
      on revision.tenant_id = application.tenant_id
     and revision.storefront_application_id = application.storefront_application_id
     and revision.revision_number = application.current_revision
    where application.tenant_id = p_tenant_id
    order by application.storefront_app_id
    limit 200
  )
  select jsonb_build_object(
    'applications', coalesce(
      jsonb_agg(
        jsonb_build_object(
          'allowedChannels', bounded.allowed_channels,
          'allowedOrigins', bounded.allowed_origins,
          'effectiveInterval', jsonb_strip_nulls(jsonb_build_object(
            'effectiveFrom', to_char(bounded.effective_from at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'effectiveTo', to_char(bounded.effective_to at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )),
          'lifecycle', bounded.lifecycle,
          'revision', bounded.revision_number,
          'storefrontAppId', bounded.storefront_app_id,
          'storefrontApplicationRef', jsonb_build_object(
            'moduleId', 'commerce.storefront-registry',
            'resourceId', bounded.storefront_application_id::text,
            'resourceType', 'commerce.storefront-registry.storefront-application',
            'tenantId', p_tenant_id::text
          )
        ) || case
          when jsonb_array_length(bounded.public_publication_channels) > 0
            then jsonb_build_object('publicPublicationChannels', bounded.public_publication_channels)
          else '{}'::jsonb
        end
        order by bounded.storefront_app_id
      ),
      '[]'::jsonb
    ),
    'observedAt', to_char(v_observed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )
  from bounded;
end;
$$;
