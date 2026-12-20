CREATE POLICY "assortment_rule_revisions_source_visibility_insert" ON "assortment"."assortment_rule_revisions" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_rule_revisions"."tenant_id" = (select trust.current_tenant_id())
      and (select trust.current_legal_entity_id()) is not null
      and starts_with("assortment"."assortment_rule_revisions"."provenance_ref", 'source-visibility:')
      and "assortment"."assortment_rule_revisions"."purpose" = 'VISIBILITY' and "assortment"."assortment_rule_revisions"."selector_kind" = 'PRODUCT');--> statement-breakpoint
CREATE POLICY "assortment_stable_rules_source_visibility_insert" ON "assortment"."assortment_stable_rules" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_stable_rules"."tenant_id" = (select trust.current_tenant_id())
      and (select trust.current_legal_entity_id()) is not null
      and starts_with("assortment"."assortment_stable_rules"."provenance_ref", 'source-visibility:')
      and starts_with("assortment"."assortment_stable_rules"."stable_code", 'source-visibility.'));