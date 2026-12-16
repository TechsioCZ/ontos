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
  if not found then return query select conflict; return; end if;
  select coalesce(max(r.revision),0) into current_number from storefront_registry.storefront_address_revisions r
  where r.tenant_id = p_tenant_id and r.storefront_application_id = app_id;

  if q->>'_tag' = 'INVENTORY' then
    select h.current_revision into host_number from storefront_registry.storefront_host_reservations h
    where h.tenant_id = p_tenant_id and h.storefront_application_id = app_id and h.host = area->>'host';
    if not found or page_size is null or page_size not between 1 and 200 or prefix is null then
      return query select conflict; return;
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
  if q->>'_tag' = 'TARGET' then hit := canonical; end if;
  if hit is null then
    return query select jsonb_build_object('_tag','UNKNOWN','revision',current_number);
  else
    return query select jsonb_build_object('_tag','FOUND','address',hit,'revision',current_number) ||
      case when canonical is null or hit->>'disposition' in ('RESERVED','GONE') then '{}'::jsonb
        else jsonb_build_object('canonical',canonical) end;
  end if;
end;
$$;
revoke all on function storefront_registry.read_storefront_addresses(uuid,jsonb) from public;
grant execute on function storefront_registry.read_storefront_addresses(uuid,jsonb) to ontos_runtime;
