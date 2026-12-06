-- Typed Drizzle owns the tables, constraints and Tenant policies of the preceding generated migration. Forced
-- row-level security, schema and table privileges, the append-only triggers and the two revision pointer foreign keys
-- are this migration's only job. The runtime role gets no DELETE or TRUNCATE on a business table; UPDATE is granted
-- only on the columns the lifecycle changes, so identity columns stay as inserted.
-- A variant and its revisions reference each other. A head or published pointer names a revision of the same variant
-- of the same Tenant, never another variant's.
ALTER TABLE "content"."content_variant" ADD CONSTRAINT "content_variant_head_fk" FOREIGN KEY ("tenant_id","id","head_revision_id") REFERENCES "content"."content_revision"("tenant_id","variant_id","id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "content"."content_variant" ADD CONSTRAINT "content_variant_published_fk" FOREIGN KEY ("tenant_id","id","published_revision_id") REFERENCES "content"."content_revision"("tenant_id","variant_id","id") ON DELETE RESTRICT;
--> statement-breakpoint
REVOKE ALL ON SCHEMA "content" FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA "content" TO "ontos_runtime";
--> statement-breakpoint
-- The replay ledger carries no Tenant scope, so it has no RLS; the runtime role may only read, insert and expire rows.
REVOKE ALL ON TABLE "content"."gateway_assertion_redemptions" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "content"."gateway_assertion_redemptions" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "content"."content" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "content"."content" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "content"."content" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("internal_name", "version") ON TABLE "content"."content" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "content"."content_variant" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "content"."content_variant" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "content"."content_variant" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("head_revision_id", "published_revision_id", "publication_state", "publication_version") ON TABLE "content"."content_variant" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "content"."content_revision" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "content"."content_revision" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "content"."content_revision" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "content"."publication_event" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "content"."publication_event" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "content"."publication_event" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "content"."use_selection" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "content"."use_selection" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "content"."use_selection" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("choice", "variant_id", "version") ON TABLE "content"."use_selection" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "content"."selection_event" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "content"."selection_event" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "content"."selection_event" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "content"."external_host" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "content"."external_host" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "content"."external_host" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("allowed", "version") ON TABLE "content"."external_host" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "content"."external_host_event" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "content"."external_host_event" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "content"."external_host_event" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "content"."change_position" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "content"."change_position" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "content"."change_position" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("position") ON TABLE "content"."change_position" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "content"."content_change" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "content"."content_change" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "content"."content_change" TO "ontos_runtime";
--> statement-breakpoint
-- Revisions and history are facts: no role may rewrite or remove one, the table owner included.
CREATE FUNCTION "content"."reject_immutable_mutation"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'content revisions and history are append-only' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "content"."reject_immutable_mutation"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "content_revision_append_only" BEFORE UPDATE OR DELETE ON "content"."content_revision" FOR EACH ROW EXECUTE FUNCTION "content"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "publication_event_append_only" BEFORE UPDATE OR DELETE ON "content"."publication_event" FOR EACH ROW EXECUTE FUNCTION "content"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "selection_event_append_only" BEFORE UPDATE OR DELETE ON "content"."selection_event" FOR EACH ROW EXECUTE FUNCTION "content"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "external_host_event_append_only" BEFORE UPDATE OR DELETE ON "content"."external_host_event" FOR EACH ROW EXECUTE FUNCTION "content"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "content_change_append_only" BEFORE UPDATE OR DELETE ON "content"."content_change" FOR EACH ROW EXECUTE FUNCTION "content"."reject_immutable_mutation"();
