-- The access intent generation of each tenant (staff search fast path, issue #1599): every statement that writes a
-- tenant's access intent advances the tenant's counter in the writer's own transaction, so a decision memoized from
-- that intent is current exactly while the counter it was taken at is unchanged, with no lag: the advance commits
-- with the write. One statement trigger per event and table; the transition table names the tenants it wrote.
-- Exempt (ACCESS_INTENT_GENERATION_EXEMPT_TABLES): the global release catalog, the decision logs, the write journal
-- and the scope fences, which every memo check reads live.
CREATE TABLE "core"."access_intent_generations" (
	"tenant_id" uuid PRIMARY KEY,
	"generation" bigint NOT NULL,
	CONSTRAINT "core_access_intent_generations_positive_ck" CHECK ("generation" > 0)
);
--> statement-breakpoint
ALTER TABLE "core"."access_intent_generations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."access_projection_tokens" (
	"projection_token" text NOT NULL,
	"tenant_id" uuid PRIMARY KEY,
	CONSTRAINT "access_projection_tokens_token_ck" CHECK (length("projection_token") between 1 and 1000)
);
--> statement-breakpoint
ALTER TABLE "core"."access_projection_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."access_intent_generations" ADD CONSTRAINT "access_intent_generations_tenant_id_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."access_projection_tokens" ADD CONSTRAINT "access_projection_tokens_tenant_id_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "core_access_intent_generations_shared_runtime_all" ON "core"."access_intent_generations" AS PERMISSIVE FOR ALL TO "ontos_runtime" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "access_projection_tokens_select" ON "core"."access_projection_tokens" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."access_projection_tokens"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "access_projection_tokens_insert" ON "core"."access_projection_tokens" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."access_projection_tokens"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "access_projection_tokens_update" ON "core"."access_projection_tokens" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."access_projection_tokens"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("core"."access_projection_tokens"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "access_projection_tokens_delete" ON "core"."access_projection_tokens" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."access_projection_tokens"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "access_projection_tokens_gateway_request_select" ON "core"."access_projection_tokens" AS PERMISSIVE FOR SELECT TO "assortment_runtime", "party_registry_runtime" USING ("core"."access_projection_tokens"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE FUNCTION core.advance_access_intent_generation() RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  INSERT INTO core.access_intent_generations AS generations (tenant_id, generation)
  SELECT DISTINCT written.tenant_id, 1 FROM written_rows AS written
  ON CONFLICT (tenant_id) DO UPDATE SET generation = generations.generation + 1;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION core.advance_access_intent_generation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "access_scopes_intent_generation_insert" AFTER INSERT ON "core"."access_scopes" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_scopes_intent_generation_update" AFTER UPDATE ON "core"."access_scopes" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_scopes_intent_generation_delete" AFTER DELETE ON "core"."access_scopes" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_roles_intent_generation_insert" AFTER INSERT ON "core"."access_roles" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_roles_intent_generation_update" AFTER UPDATE ON "core"."access_roles" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_roles_intent_generation_delete" AFTER DELETE ON "core"."access_roles" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_role_revisions_intent_generation_insert" AFTER INSERT ON "core"."access_role_revisions" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_role_revisions_intent_generation_update" AFTER UPDATE ON "core"."access_role_revisions" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_role_revisions_intent_generation_delete" AFTER DELETE ON "core"."access_role_revisions" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_delegations_intent_generation_insert" AFTER INSERT ON "core"."access_delegations" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_delegations_intent_generation_update" AFTER UPDATE ON "core"."access_delegations" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_delegations_intent_generation_delete" AFTER DELETE ON "core"."access_delegations" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_assignments_intent_generation_insert" AFTER INSERT ON "core"."access_assignments" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_assignments_intent_generation_update" AFTER UPDATE ON "core"."access_assignments" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_assignments_intent_generation_delete" AFTER DELETE ON "core"."access_assignments" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_grant_incarnations_intent_generation_insert" AFTER INSERT ON "core"."access_grant_incarnations" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_grant_incarnations_intent_generation_update" AFTER UPDATE ON "core"."access_grant_incarnations" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_grant_incarnations_intent_generation_delete" AFTER DELETE ON "core"."access_grant_incarnations" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_change_items_intent_generation_insert" AFTER INSERT ON "core"."access_change_items" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_change_items_intent_generation_update" AFTER UPDATE ON "core"."access_change_items" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_change_items_intent_generation_delete" AFTER DELETE ON "core"."access_change_items" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_change_decisions_intent_generation_insert" AFTER INSERT ON "core"."access_change_decisions" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_change_decisions_intent_generation_update" AFTER UPDATE ON "core"."access_change_decisions" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_change_decisions_intent_generation_delete" AFTER DELETE ON "core"."access_change_decisions" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_agent_connections_intent_generation_insert" AFTER INSERT ON "core"."access_agent_connections" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_agent_connections_intent_generation_update" AFTER UPDATE ON "core"."access_agent_connections" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_agent_connections_intent_generation_delete" AFTER DELETE ON "core"."access_agent_connections" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_consent_snapshots_intent_generation_insert" AFTER INSERT ON "core"."access_consent_snapshots" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_consent_snapshots_intent_generation_update" AFTER UPDATE ON "core"."access_consent_snapshots" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_consent_snapshots_intent_generation_delete" AFTER DELETE ON "core"."access_consent_snapshots" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_frozen_commands_intent_generation_insert" AFTER INSERT ON "core"."access_frozen_commands" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_frozen_commands_intent_generation_update" AFTER UPDATE ON "core"."access_frozen_commands" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_frozen_commands_intent_generation_delete" AFTER DELETE ON "core"."access_frozen_commands" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_proposals_intent_generation_insert" AFTER INSERT ON "core"."access_proposals" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_proposals_intent_generation_update" AFTER UPDATE ON "core"."access_proposals" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_proposals_intent_generation_delete" AFTER DELETE ON "core"."access_proposals" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_mandates_intent_generation_insert" AFTER INSERT ON "core"."access_mandates" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_mandates_intent_generation_update" AFTER UPDATE ON "core"."access_mandates" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_mandates_intent_generation_delete" AFTER DELETE ON "core"."access_mandates" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_mandate_grants_intent_generation_insert" AFTER INSERT ON "core"."access_mandate_grants" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_mandate_grants_intent_generation_update" AFTER UPDATE ON "core"."access_mandate_grants" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_mandate_grants_intent_generation_delete" AFTER DELETE ON "core"."access_mandate_grants" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_memberships_intent_generation_insert" AFTER INSERT ON "core"."access_memberships" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_memberships_intent_generation_update" AFTER UPDATE ON "core"."access_memberships" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_memberships_intent_generation_delete" AFTER DELETE ON "core"."access_memberships" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_teams_intent_generation_insert" AFTER INSERT ON "core"."access_teams" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_teams_intent_generation_update" AFTER UPDATE ON "core"."access_teams" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_teams_intent_generation_delete" AFTER DELETE ON "core"."access_teams" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_team_members_intent_generation_insert" AFTER INSERT ON "core"."access_team_members" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_team_members_intent_generation_update" AFTER UPDATE ON "core"."access_team_members" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_team_members_intent_generation_delete" AFTER DELETE ON "core"."access_team_members" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_workload_bindings_intent_generation_insert" AFTER INSERT ON "core"."access_workload_bindings" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_workload_bindings_intent_generation_update" AFTER UPDATE ON "core"."access_workload_bindings" REFERENCING NEW TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
--> statement-breakpoint
CREATE TRIGGER "access_workload_bindings_intent_generation_delete" AFTER DELETE ON "core"."access_workload_bindings" REFERENCING OLD TABLE AS written_rows FOR EACH STATEMENT EXECUTE FUNCTION core.advance_access_intent_generation();
