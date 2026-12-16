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
    return query select result || jsonb_build_object('_tag','PROFILE','hosts',current_hosts,'routing',profile.routing-'readers');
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
revoke all on function storefront_registry.read_scoped_storefront_addresses(uuid,jsonb) from public;
grant execute on function storefront_registry.read_scoped_storefront_addresses(uuid,jsonb) to ontos_runtime;
