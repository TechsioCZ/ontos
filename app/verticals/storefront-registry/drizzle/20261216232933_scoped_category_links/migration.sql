CREATE INDEX "storefront_address_canonical_target_idx" ON "storefront_registry"."storefront_address_revisions" ("tenant_id","storefront_application_id","language","target") WHERE "disposition" = 'CANONICAL' and "target"->>'kind' in ('PRODUCT', 'PRODUCT_CATEGORY');
--> statement-breakpoint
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
  categories boolean := q ? 'categoryIds';
  requested_ids jsonb := case when categories then q->'categoryIds' else q->'productIds' end;
  ref_key text := case when categories then 'categoryRef' else 'productRef' end;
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
  if not found or (actor is not null and not exists (
    select 1 from (
      select distinct on (r.purpose) r.purpose, r.operation, r.reader_principal_id
      from storefront_registry.storefront_reader_revisions r
      where r.tenant_id=p_tenant_id and r.storefront_application_id=app_id
      order by r.purpose,r.revision desc
    ) current_grant
    where current_grant.operation='GRANT' and current_grant.reader_principal_id=actor::uuid
      and (current_grant.purpose='PUBLICATION' or q->>'_tag'='LINKS')
  )) then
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
  if q->>'_tag' is distinct from 'LINKS' or categories = (q ? 'productIds')
     or jsonb_typeof(requested_ids) is distinct from 'array' then
    return query select denied; return;
  end if;
  if jsonb_array_length(requested_ids) not between 1 and 100 or exists (
    select 1 from jsonb_array_elements(requested_ids) id where jsonb_typeof(id) <> 'string'
  ) then
    return query select denied; return;
  end if;
  -- Search requests links only for its previously verified B2C hits. No history,
  -- alias, disabled language, released host or retired row leaves this projection.
  select route->>'preferredHost' into destination from jsonb_array_elements(profile.routing->'languages') route
    where route->>'language'=q->>'language' and route->'enabled'='true'::jsonb
      and current_hosts ? (route->>'preferredHost') and profile.allowed_channels ? 'B2C'
      and (not categories or route->'servesProductCategories'='true'::jsonb);
  -- Reserving a Category path does not mean this storefront can serve it. Without
  -- the current language's explicit declaration even an empty batch is undecided.
  if categories and destination is null then
    return query select jsonb_build_object('_tag','UNAVAILABLE'); return;
  end if;
  -- Seek just the requested typed canonicals. The path journal is append-only:
  -- a later reservation, redirect or retirement supersedes that canonical.
  select coalesce(jsonb_agg(jsonb_build_object(
    case when categories then 'categoryId' else 'productId' end,entry.target->ref_key->>'resourceId',
    'url',case when entry.host='localhost' then 'http://' else 'https://' end || entry.host || entry.path)
    order by entry.path),'[]'::jsonb) into links
  from storefront_registry.storefront_address_revisions entry
  where entry.tenant_id=p_tenant_id and entry.storefront_application_id=app_id
    and destination is not null and current_hosts ? entry.host and entry.language=q->>'language'
    and entry.disposition='CANONICAL' and entry.target->>'kind' in ('PRODUCT','PRODUCT_CATEGORY')
    and entry.target = any(array(
      select jsonb_build_object('kind',case when categories then 'PRODUCT_CATEGORY' else 'PRODUCT' end,
        ref_key,jsonb_build_object('moduleId','commerce.catalog','tenantId',p_tenant_id::text,
          'resourceType',case when categories then 'commerce.catalog.product-category' else 'commerce.catalog.product' end,
          'resourceId',requested.id))
      from jsonb_array_elements_text(requested_ids) as requested(id)
    ))
    and not exists (
      select 1 from storefront_registry.storefront_address_revisions newer
      where newer.tenant_id=p_tenant_id and newer.storefront_application_id=app_id
        and newer.host=entry.host and newer.path=entry.path and newer.revision>entry.revision
    );
  if categories then
    return query select result || jsonb_build_object('_tag','CATEGORY_LINKS','language',q->>'language','links',links);
    return;
  end if;
  -- A verified Variant may be selected only with the parameter configured for this application.
  if profile.routing->>'variantParameter' is not null then
    result := result || jsonb_build_object('variantParameter',profile.routing->>'variantParameter');
  end if;
  return query select result || jsonb_build_object('_tag','LINKS','language',q->>'language','links',links);
end;
$$;
