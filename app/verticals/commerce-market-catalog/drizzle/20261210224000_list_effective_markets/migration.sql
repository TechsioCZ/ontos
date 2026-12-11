-- One page of the session's Markets in Market id order, after `p_after_market_id` when given, or the one Market
-- `p_market_id`: the staff LIST read and the OntOS Search staff entries show each with its current definition and
-- lifecycle. A company-selected session lists the Markets its legal entity sells in only; the tenant-wide session of
-- the OntOS Search first build lists every seller's Markets of the tenant. `version` is the Market's aggregate
-- revision, which grows with every change.
create or replace function commerce_market_catalog.list_markets(
  p_tenant_id uuid,
  p_after_market_id uuid,
  p_market_id uuid,
  p_limit integer
) returns table (payload jsonb)
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_legal_entity_id uuid := nullif(current_setting('ontos.legal_entity_id', true), '')::uuid;
begin
  perform commerce_market_catalog.assert_operation_scope(p_tenant_id, v_legal_entity_id);
  return query
  select jsonb_strip_nulls(jsonb_build_object(
    'channels', definition.channels,
    'jurisdictions', (
      select coalesce(jsonb_agg(jurisdiction ->> 'code' order by ordinal), '[]'::jsonb)
      from jsonb_array_elements(definition.jurisdictions) with ordinality as listed(jurisdiction, ordinal)
    ),
    'lifecycle', coalesce(lifecycle.lifecycle, 'ACTIVE'),
    'marketCode', market.business_code,
    'marketId', market.market_id,
    'purpose', definition.purpose,
    'retirementEffectiveAtEpochMillis', floor(extract(epoch from retirement.effective_from) * 1000)::bigint,
    'sellingLegalEntityId', market.selling_legal_entity_id,
    'supportedLocales', definition.supported_locales,
    'version', market.aggregate_revision::text
  ))
  from commerce_market_catalog.markets as market
  join commerce_market_catalog.market_definition_revisions as definition
    on definition.tenant_id = market.tenant_id
   and definition.market_definition_revision_id = market.current_definition_revision_id
  left join lateral (
    select period.lifecycle
    from commerce_market_catalog.market_lifecycle_periods as period
    where period.tenant_id = market.tenant_id and period.market_id = market.market_id
    and period.effective_from <= statement_timestamp()
    and (period.effective_to is null or statement_timestamp() < period.effective_to)
    order by period.effective_from desc
    limit 1
  ) as lifecycle on true
  left join lateral (
    select period.effective_from
    from commerce_market_catalog.market_lifecycle_periods as period
    where period.tenant_id = market.tenant_id and period.market_id = market.market_id
      and period.lifecycle = 'RETIRED'
    order by period.effective_from
    limit 1
  ) as retirement on true
  where market.tenant_id = p_tenant_id
    and (v_legal_entity_id is null or market.selling_legal_entity_id = v_legal_entity_id)
    and (p_market_id is null or market.market_id = p_market_id)
    and (p_after_market_id is null or market.market_id > p_after_market_id)
  order by market.market_id
  limit greatest(1, least(p_limit, 201));
end;
$$;
