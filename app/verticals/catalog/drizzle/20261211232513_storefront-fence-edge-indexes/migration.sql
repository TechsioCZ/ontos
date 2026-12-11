-- The next source boundary (catalog.search_source_next_boundary), which every storefront search's fence statement
-- reads through catalog.guest_search_fence, asks each revision table for the Tenant's earliest edge after now. Without
-- an index led by the Tenant and the edge column, each of its twelve reads walked every revision row of the Tenant.
CREATE INDEX "catalog_attribute_definition_revisions_effective_at_edge_idx" ON "catalog"."attribute_definition_revisions" ("tenant_id","effective_at");--> statement-breakpoint
CREATE INDEX "catalog_commercial_gtin_assignment_revisions_edge_idx" ON "catalog"."commercial_gtin_assignment_revisions" ("tenant_id","effective_at");--> statement-breakpoint
CREATE INDEX "catalog_commercial_sku_assignment_revisions_edge_idx" ON "catalog"."commercial_sku_assignment_revisions" ("tenant_id","effective_at");--> statement-breakpoint
CREATE INDEX "catalog_configuration_unit_revisions_effective_from_edge_idx" ON "catalog"."configuration_unit_revisions" ("tenant_id","effective_from");--> statement-breakpoint
CREATE INDEX "catalog_configuration_unit_revisions_effective_to_edge_idx" ON "catalog"."configuration_unit_revisions" ("tenant_id","effective_to") WHERE "effective_to" is not null;--> statement-breakpoint
CREATE INDEX "catalog_controlled_attribute_value_revisions_edge_idx" ON "catalog"."controlled_attribute_value_revisions" ("tenant_id","effective_at");--> statement-breakpoint
CREATE INDEX "catalog_discovery_field_grant_revisions_effective_from_edge_idx" ON "catalog"."discovery_field_grant_revisions" ("tenant_id","effective_from");--> statement-breakpoint
CREATE INDEX "catalog_discovery_field_grant_revisions_effective_to_edge_idx" ON "catalog"."discovery_field_grant_revisions" ("tenant_id","effective_to") WHERE "effective_to" is not null;--> statement-breakpoint
CREATE INDEX "catalog_package_content_revisions_effective_at_edge_idx" ON "catalog"."package_content_revisions" ("tenant_id","effective_at");--> statement-breakpoint
CREATE INDEX "catalog_package_option_role_revisions_effective_at_edge_idx" ON "catalog"."package_option_role_revisions" ("tenant_id","effective_at");--> statement-breakpoint
CREATE INDEX "catalog_product_type_revisions_effective_at_edge_idx" ON "catalog"."product_type_revisions" ("tenant_id","effective_at");--> statement-breakpoint
CREATE INDEX "catalog_products_retired_effective_at_edge_idx" ON "catalog"."products" ("tenant_id","retired_effective_at") WHERE "retired_effective_at" is not null;