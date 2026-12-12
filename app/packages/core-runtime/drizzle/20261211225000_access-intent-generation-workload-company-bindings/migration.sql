-- The demo line's company workload bindings are access intent too: they advance the tenant's access intent generation
-- like every other access intent table (migration access-intent-generations).
CREATE TRIGGER "access_workload_company_bindings_intent_generation_insert" AFTER INSERT ON "core"."access_workload_company_bindings" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_workload_company_bindings_intent_generation_update" AFTER UPDATE ON "core"."access_workload_company_bindings" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_workload_company_bindings_intent_generation_delete" AFTER DELETE ON "core"."access_workload_company_bindings" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
