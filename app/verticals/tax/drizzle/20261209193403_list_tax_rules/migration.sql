-- One page of the session's Tax Rules in Tax Rule id order, after `p_after_tax_rule_id` when given, or the one Tax
-- Rule `p_tax_rule_id`, or the Tax Rule of the revision `p_tax_rule_revision_id`: the staff LIST read and the OntOS
-- Search staff entries show each with its latest revision. A company-selected session lists its legal entity's rules
-- only; the tenant-wide session of the OntOS Search first build lists every legal entity's rules of the tenant.
-- `version` counts the rule's append-only revisions, end facts and corrections, so it grows with every change.
CREATE FUNCTION "tax"."list_tax_rules"(
  p_tenant_id uuid,
  p_after_tax_rule_id uuid,
  p_tax_rule_id uuid,
  p_tax_rule_revision_id uuid,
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
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tax operation scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT jsonb_build_object(
    'jurisdiction', revision.jurisdiction,
    'legalEntityId', rule.legal_entity_id,
    'meaningKind', rule.meaning_kind,
    'ratePercent', revision.rate_percent,
    'stableCode', rule.stable_code,
    'taxClassificationCode', revision.tax_classification_code,
    'taxRuleId', rule.tax_rule_id,
    'version', (
      (SELECT count(*) FROM "tax"."tax_rule_revisions" AS counted
       WHERE counted.tenant_id = rule.tenant_id AND counted.legal_entity_id = rule.legal_entity_id
         AND counted.tax_rule_id = rule.tax_rule_id)
      + (SELECT count(*) FROM "tax"."tax_rule_revision_end_facts" AS end_fact
         INNER JOIN "tax"."tax_rule_revisions" AS ended
           ON ended.tenant_id = end_fact.tenant_id AND ended.legal_entity_id = end_fact.legal_entity_id
          AND ended.tax_rule_revision_id = end_fact.tax_rule_revision_id
         WHERE ended.tenant_id = rule.tenant_id AND ended.legal_entity_id = rule.legal_entity_id
           AND ended.tax_rule_id = rule.tax_rule_id)
    )::text
  )
  FROM "tax"."tax_rules" AS rule
  CROSS JOIN LATERAL (
    SELECT latest.jurisdiction, latest.rate_percent, latest.tax_classification_code
    FROM "tax"."tax_rule_revisions" AS latest
    WHERE latest.tenant_id = rule.tenant_id
      AND latest.legal_entity_id = rule.legal_entity_id
      AND latest.tax_rule_id = rule.tax_rule_id
    ORDER BY latest.revision_number DESC
    LIMIT 1
  ) AS revision
  WHERE rule.tenant_id = p_tenant_id
    AND (v_legal_entity_id IS NULL OR rule.legal_entity_id = v_legal_entity_id)
    AND (p_tax_rule_id IS NULL OR rule.tax_rule_id = p_tax_rule_id)
    AND (p_tax_rule_revision_id IS NULL OR EXISTS (
      SELECT 1 FROM "tax"."tax_rule_revisions" AS named
      WHERE named.tenant_id = rule.tenant_id AND named.legal_entity_id = rule.legal_entity_id
        AND named.tax_rule_id = rule.tax_rule_id AND named.tax_rule_revision_id = p_tax_rule_revision_id
    ))
    AND (p_after_tax_rule_id IS NULL OR rule.tax_rule_id > p_after_tax_rule_id)
  ORDER BY rule.tax_rule_id
  LIMIT greatest(1, least(p_limit, 201));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "tax"."list_tax_rules"(uuid, uuid, uuid, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "tax"."list_tax_rules"(uuid, uuid, uuid, uuid, integer) TO "ontos_runtime";
