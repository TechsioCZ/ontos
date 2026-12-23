ALTER POLICY "assortment_rule_revisions_source_visibility_insert" ON "assortment"."assortment_rule_revisions" TO "assortment_runtime" WITH CHECK ("assortment"."assortment_rule_revisions"."tenant_id" = (select trust.current_tenant_id())
      and (select trust.current_legal_entity_id()) is not null
      and starts_with("assortment"."assortment_rule_revisions"."provenance_ref", 'source-visibility:')
      and "assortment"."assortment_rule_revisions"."purpose" = 'VISIBILITY' and "assortment"."assortment_rule_revisions"."selector_kind" = 'PRODUCT' and "assortment"."assortment_rule_revisions"."revision_number" = 1
        and exists (select 1 from "assortment"."assortment_stable_rules"
          where "assortment"."assortment_stable_rules"."tenant_id" = "assortment"."assortment_rule_revisions"."tenant_id"
            and "assortment"."assortment_stable_rules"."stable_rule_id" = "assortment"."assortment_rule_revisions"."stable_rule_id"
            and starts_with("assortment"."assortment_stable_rules"."stable_code", 'source-visibility.')));