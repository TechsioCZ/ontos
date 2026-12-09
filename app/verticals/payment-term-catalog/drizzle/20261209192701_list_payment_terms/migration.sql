-- One page of the session's Payment Terms in Payment Term id order, after `p_after_payment_term_id` when given, or the
-- one Payment Term `p_payment_term_id`: the staff LIST read and the OntOS Search staff entries show each with its
-- latest revision. A company-selected session lists its legal entity's terms only; the tenant-wide session of the
-- OntOS Search first build lists every legal entity's terms of the tenant. `version` counts the term's append-only
-- revisions, lifecycle events and aliases, so it grows with every change.
CREATE FUNCTION "payment_term_catalog"."list_payment_terms"(
  p_tenant_id uuid,
  p_after_payment_term_id uuid,
  p_payment_term_id uuid,
  p_limit integer
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_legal_entity_id uuid := nullif(current_setting('ontos.legal_entity_id', true), '')::uuid;
BEGIN
  PERFORM "payment_term_catalog"."assert_operation_scope"(p_tenant_id, v_legal_entity_id);
  RETURN QUERY
  SELECT jsonb_build_object(
    'aliased', EXISTS (
      SELECT 1 FROM "payment_term_catalog"."payment_term_aliases" AS alias_record
      WHERE alias_record.tenant_id = term.tenant_id
        AND alias_record.legal_entity_id = term.legal_entity_id
        AND alias_record.alias_payment_term_id = term.payment_term_id
    ),
    'code', term.business_code,
    'description', revision.explanation,
    'legalEntityId', term.legal_entity_id,
    'lifecycleState', term.lifecycle_state,
    'name', revision.display_name,
    'paymentTermId', term.payment_term_id,
    'version', (
      (SELECT count(*) FROM "payment_term_catalog"."payment_term_revisions" AS counted
       WHERE counted.tenant_id = term.tenant_id AND counted.legal_entity_id = term.legal_entity_id
         AND counted.payment_term_id = term.payment_term_id)
      + (SELECT count(*) FROM "payment_term_catalog"."payment_term_lifecycle_events" AS lifecycle_event
         WHERE lifecycle_event.tenant_id = term.tenant_id AND lifecycle_event.legal_entity_id = term.legal_entity_id
           AND lifecycle_event.payment_term_id = term.payment_term_id)
      + (SELECT count(*) FROM "payment_term_catalog"."payment_term_aliases" AS alias_record
         WHERE alias_record.tenant_id = term.tenant_id AND alias_record.legal_entity_id = term.legal_entity_id
           AND alias_record.alias_payment_term_id = term.payment_term_id)
    )::text
  )
  FROM "payment_term_catalog"."payment_terms" AS term
  CROSS JOIN LATERAL (
    SELECT latest.display_name, latest.explanation
    FROM "payment_term_catalog"."payment_term_revisions" AS latest
    WHERE latest.tenant_id = term.tenant_id
      AND latest.legal_entity_id = term.legal_entity_id
      AND latest.payment_term_id = term.payment_term_id
    ORDER BY latest.revision_number DESC
    LIMIT 1
  ) AS revision
  WHERE term.tenant_id = p_tenant_id
    AND (v_legal_entity_id IS NULL OR term.legal_entity_id = v_legal_entity_id)
    AND (p_payment_term_id IS NULL OR term.payment_term_id = p_payment_term_id)
    AND (p_after_payment_term_id IS NULL OR term.payment_term_id > p_after_payment_term_id)
  ORDER BY term.payment_term_id
  LIMIT greatest(1, least(p_limit, 201));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "payment_term_catalog"."list_payment_terms"(uuid, uuid, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "payment_term_catalog"."list_payment_terms"(uuid, uuid, uuid, integer) TO "ontos_runtime";
