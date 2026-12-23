-- The B2B projection snapshot: the Guest projection snapshot's B2B sibling. A discovery build asks Market Catalog for
-- the exact B2B Market tuple of one storefront and seller with the same evidence a business buyer's admission certifies:
-- the seller-restricted, subject-free predicate on the B2B Channel at the statement instant. It is a routine of its own,
-- so the Guest B2C routine and every B2C answer stay unchanged.
create function commerce_market_catalog.read_b2b_projection_market_snapshot(
  p_tenant_id uuid,
  p_selling_legal_entity_id uuid,
  p_storefront_app_id text
)
returns table(payload jsonb)
language plpgsql
security invoker
set search_path = pg_catalog, pg_temp
as $$
begin
  if p_selling_legal_entity_id is null
     or p_selling_legal_entity_id is distinct from nullif(current_setting('ontos.legal_entity_id', true), '')::uuid then
    raise exception using errcode = '42501', message = 'b2b projection seller scope mismatch';
  end if;

  return query
    select snapshot.payload
    from commerce_market_catalog.read_market_eligibility_snapshot(
      p_tenant_id,
      jsonb_build_object(
        'channel', 'B2B',
        'effectiveAt', statement_timestamp(),
        'sellingLegalEntityId', p_selling_legal_entity_id,
        'storefrontAppId', p_storefront_app_id
      )
    ) snapshot;
end;
$$;
--> statement-breakpoint
revoke all on function commerce_market_catalog.read_b2b_projection_market_snapshot(uuid, uuid, text) from public;
--> statement-breakpoint
grant execute on function commerce_market_catalog.read_b2b_projection_market_snapshot(uuid, uuid, text) to ontos_runtime;
