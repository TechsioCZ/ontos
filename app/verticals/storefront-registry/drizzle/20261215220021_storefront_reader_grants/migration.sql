CREATE TABLE "storefront_registry"."storefront_reader_revisions" (
	"reader_revision_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"storefront_application_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"revision" integer NOT NULL,
	"reader_principal_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storefront_reader_revision_uk" UNIQUE("tenant_id","storefront_application_id","purpose","revision"),
	CONSTRAINT "storefront_reader_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "storefront_reader_revision_ck" CHECK ("revision" > 0),
	CONSTRAINT "storefront_reader_purpose_ck" CHECK ("purpose" in ('SEARCH','PUBLICATION')),
	CONSTRAINT "storefront_reader_operation_ck" CHECK ("operation" in ('GRANT','REVOKE'))
);
--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_reader_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "storefront_reader_identity_idx" ON "storefront_registry"."storefront_reader_revisions" ("tenant_id","reader_principal_id");--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_reader_revisions" ADD CONSTRAINT "storefront_reader_application_fk" FOREIGN KEY ("tenant_id","storefront_application_id") REFERENCES "storefront_registry"."storefront_applications"("tenant_id","storefront_application_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "storefront_reader_tenant_select" ON "storefront_registry"."storefront_reader_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("storefront_registry"."storefront_reader_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_reader_tenant_insert" ON "storefront_registry"."storefront_reader_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("storefront_registry"."storefront_reader_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_reader_tenant_update" ON "storefront_registry"."storefront_reader_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("storefront_registry"."storefront_reader_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("storefront_registry"."storefront_reader_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_reader_tenant_delete" ON "storefront_registry"."storefront_reader_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("storefront_registry"."storefront_reader_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);
--> statement-breakpoint
alter table storefront_registry.storefront_reader_revisions force row level security;
revoke all on table storefront_registry.storefront_reader_revisions from public, ontos_runtime;
create trigger storefront_reader_revisions_append_only
before update or delete on storefront_registry.storefront_reader_revisions
for each row execute function storefront_registry.reject_revision_mutation();

-- Core admits the workload for this Tenant. The Registry binds its purpose to one application.
-- A principal may serve several applications but may never switch from Search to publication.
create function storefront_registry.manage_storefront_reader(p_tenant_id uuid, p_payload jsonb)
returns table(payload jsonb)
language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  identity_json jsonb := p_payload->'application';
  app_id uuid := (identity_json->>'storefrontApplicationId')::uuid;
  reader_id uuid := (p_payload->>'readerPrincipalId')::uuid;
  intended text := p_payload->>'purpose';
  command text := p_payload->>'operation';
  expected integer := (p_payload->>'expectedRevision')::integer;
  invocation uuid := (p_payload->>'actionInvocationId')::uuid;
  actor uuid := (p_payload->>'principalId')::uuid;
  prior storefront_registry.storefront_reader_revisions%rowtype;
  rejected constant jsonb := jsonb_build_object('_tag','conflict');
begin
  if p_tenant_id is null or p_tenant_id is distinct from nullif(current_setting('ontos.tenant_id',true),'')::uuid
     or identity_json->>'tenantId' is distinct from p_tenant_id::text
     or intended is null or intended not in ('SEARCH','PUBLICATION')
     or command is null or command not in ('GRANT','REVOKE') or reader_id is null or actor is null or invocation is null then
    return query select rejected; return;
  end if;
  perform 1 from storefront_registry.storefront_applications a
    where a.tenant_id=p_tenant_id and a.storefront_application_id=app_id
      and a.storefront_app_id=identity_json->>'storefrontAppId' for update;
  if not found then return query select rejected; return; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_tenant_id::text || ':' || reader_id::text,0));
  select * into prior from storefront_registry.storefront_reader_revisions r
    where r.tenant_id=p_tenant_id and r.action_invocation_id=invocation;
  if found then
    if prior.storefront_application_id=app_id and prior.purpose=intended and prior.operation=command
       and prior.reader_principal_id=reader_id and prior.acting_principal_id=actor
       and prior.reason=p_payload->>'reason' and prior.revision=expected+1 then
      return query select jsonb_build_object('_tag','accepted','changed',false,'revision',prior.revision);
    else return query select rejected; end if;
    return;
  end if;
  select * into prior from storefront_registry.storefront_reader_revisions r
    where r.tenant_id=p_tenant_id and r.storefront_application_id=app_id and r.purpose=intended
    order by r.revision desc limit 1;
  if expected is distinct from coalesce(prior.revision,0)
     or (command='REVOKE' and (prior.operation is distinct from 'GRANT' or prior.reader_principal_id is distinct from reader_id))
     or (command='GRANT' and (prior.operation='GRANT' or exists (
       select 1 from storefront_registry.storefront_reader_revisions r
       where r.tenant_id=p_tenant_id and r.reader_principal_id=reader_id and r.purpose<>intended
     ))) then
    return query select rejected; return;
  end if;
  insert into storefront_registry.storefront_reader_revisions
    (tenant_id,storefront_application_id,purpose,revision,reader_principal_id,operation,
     action_invocation_id,acting_principal_id,reason,recorded_at)
    values (p_tenant_id,app_id,intended,expected+1,reader_id,command,invocation,actor,
      p_payload->>'reason',(p_payload->>'recordedAt')::timestamptz);
  return query select jsonb_build_object('_tag','accepted','changed',true,'revision',expected+1);
end;
$$;
revoke all on function storefront_registry.manage_storefront_reader(uuid,jsonb) from public;
grant execute on function storefront_registry.manage_storefront_reader(uuid,jsonb) to ontos_runtime;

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
