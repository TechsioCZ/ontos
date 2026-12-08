-- The staff search source of Storefront applications (OntOS Search, F-8): the head revision of
-- applications of the transaction's Tenant, read by the owner's runtime only through this routine.
-- One application (`storefrontApplicationId`) or one keyset page in ascending application id
-- after `afterStorefrontApplicationId`, at most `limit` (1 to 200) rows.
create or replace function storefront_registry.read_storefront_application_staff_index_heads(
  p_tenant_id uuid,
  p_payload jsonb
) returns table (payload jsonb)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_limit integer := (p_payload->>'limit')::integer;
  v_application_id uuid := (p_payload->>'storefrontApplicationId')::uuid;
  v_after_id uuid := (p_payload->>'afterStorefrontApplicationId')::uuid;
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Tenant scope mismatch';
  end if;
  if v_limit is null or v_limit < 1 or v_limit > 200 then
    raise exception 'Storefront application staff index page limit is invalid';
  end if;

  return query
  select jsonb_build_object(
    'allowedChannels', revision.allowed_channels,
    'lifecycle', revision.lifecycle,
    'revision', revision.revision_number,
    'storefrontAppId', application.storefront_app_id,
    'storefrontApplicationId', application.storefront_application_id,
    'tenantId', application.tenant_id
  )
  from storefront_registry.storefront_applications application
  join storefront_registry.storefront_application_revisions revision
    on revision.tenant_id = application.tenant_id
   and revision.storefront_application_id = application.storefront_application_id
   and revision.revision_number = application.current_revision
  where application.tenant_id = p_tenant_id
    and (v_application_id is null or application.storefront_application_id = v_application_id)
    and (v_after_id is null or application.storefront_application_id > v_after_id)
  order by application.storefront_application_id
  limit v_limit;
end;
$$;

revoke all on function storefront_registry.read_storefront_application_staff_index_heads(uuid, jsonb) from public;
grant execute on function storefront_registry.read_storefront_application_staff_index_heads(uuid, jsonb) to ontos_runtime;
