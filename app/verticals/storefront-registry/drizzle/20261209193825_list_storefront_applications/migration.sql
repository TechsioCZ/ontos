-- One page of the tenant's Storefront applications in application id order, after `p_after_storefront_application_id`
-- when given, or the one application `p_storefront_application_id`: the staff LIST read and the OntOS Search staff
-- entries show each with its current revision. `version` is the current revision, which grows with every revision.
create function storefront_registry.list_storefront_applications(
  p_tenant_id uuid,
  p_after_storefront_application_id uuid,
  p_storefront_application_id uuid,
  p_limit integer
) returns table (payload jsonb)
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  if p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id', true), '')::uuid then
    raise exception 'Tenant scope mismatch' using errcode = '42501';
  end if;
  return query
  select jsonb_build_object(
    'allowedChannels', revision.allowed_channels,
    'lifecycle', revision.lifecycle,
    'storefrontAppId', application.storefront_app_id,
    'storefrontApplicationId', application.storefront_application_id,
    'version', application.current_revision::text
  )
  from storefront_registry.storefront_applications as application
  join storefront_registry.storefront_application_revisions as revision
    on revision.tenant_id = application.tenant_id
   and revision.storefront_application_id = application.storefront_application_id
   and revision.revision_number = application.current_revision
  where application.tenant_id = p_tenant_id
    and (p_storefront_application_id is null or application.storefront_application_id = p_storefront_application_id)
    and (p_after_storefront_application_id is null
      or application.storefront_application_id > p_after_storefront_application_id)
  order by application.storefront_application_id
  limit greatest(1, least(p_limit, 201));
end;
$$;
--> statement-breakpoint
revoke all on function storefront_registry.list_storefront_applications(uuid, uuid, uuid, integer) from public;
--> statement-breakpoint
grant execute on function storefront_registry.list_storefront_applications(uuid, uuid, uuid, integer) to ontos_runtime;
