-- Assortment's request login reads its tenant's access scope fences and workload company bindings, as it already
-- reads every other access table the gateway request roles share. Both tables are the demo's own.
ALTER POLICY "access_scope_fences_gateway_request_select" ON "core"."access_scope_fences" TO "assortment_runtime", "party_registry_runtime" USING ("core"."access_scope_fences"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
ALTER POLICY "access_workload_company_bindings_gateway_request_select" ON "core"."access_workload_company_bindings" TO "assortment_runtime", "party_registry_runtime" USING ("core"."access_workload_company_bindings"."tenant_id" = (select trust.current_tenant_id()));
