-- Valid Pricing Quotations of one verified purchase subject at one instant (E29 #2000, #898).
-- The Quotation table stays append-only; this routine only reads it, under the same Tenant and company row-level
-- security as the other Quotation routines. The caller (Pricing's purchase-purpose answer) matches the exact priced
-- content itself; this routine narrows by subject and by the half-open validity interval [valid_from, valid_until).
CREATE FUNCTION pricing.find_valid_pricing_quotations_v1(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_subject_kind text,
  p_subject_key text,
  p_at timestamptz
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Pricing Quotation scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_subject_kind IS NULL OR p_subject_kind NOT IN ('GUEST', 'AUTHENTICATED')
    OR p_subject_key IS NULL OR length(p_subject_key) NOT BETWEEN 1 AND 300 OR p_subject_key <> btrim(p_subject_key)
    OR p_at IS NULL
  THEN
    RAISE EXCEPTION 'Pricing Quotation subject lookup is invalid' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
    SELECT jsonb_build_object(
      'outcome', 'FOUND',
      'quotations', coalesce(jsonb_agg(found.quotation ORDER BY found.issued_at DESC, found.quotation_ref), '[]'::jsonb)
    )
    FROM (
      SELECT stored.quotation, stored.issued_at, stored.quotation_ref
        FROM pricing.pricing_quotations AS stored
       WHERE stored.tenant_id = p_tenant_id
         AND stored.legal_entity_id = p_legal_entity_id
         AND stored.valid_from <= p_at
         AND p_at < stored.valid_until
         AND stored.quotation -> 'binding' -> 'subject' ->> 'kind' = p_subject_kind
         AND (CASE p_subject_kind
                WHEN 'GUEST' THEN stored.quotation -> 'binding' -> 'subject' ->> 'guestSessionRef'
                ELSE stored.quotation -> 'binding' -> 'subject' -> 'subjectRef' ->> 'resourceId'
              END) = p_subject_key
       ORDER BY stored.issued_at DESC, stored.quotation_ref
       LIMIT 20
    ) AS found;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION pricing.find_valid_pricing_quotations_v1(uuid, uuid, text, text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION pricing.find_valid_pricing_quotations_v1(uuid, uuid, text, text, timestamptz) TO ontos_runtime;
