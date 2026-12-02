ALTER TABLE "content"."content_revision" ADD COLUMN "document_format_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "content"."content_revision" ADD CONSTRAINT "content_revision_format_version_ck" CHECK ("document_format_version" >= 1);
--> statement-breakpoint
-- Handwritten from here: Drizzle cannot express triggers.
-- TRUNCATE passes no row trigger, so history refuses it by statement, for every role, also when it arrives by cascade.
CREATE TRIGGER "content_revision_no_truncate" BEFORE TRUNCATE ON "content"."content_revision" FOR EACH STATEMENT EXECUTE FUNCTION "content"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "publication_event_no_truncate" BEFORE TRUNCATE ON "content"."publication_event" FOR EACH STATEMENT EXECUTE FUNCTION "content"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "selection_event_no_truncate" BEFORE TRUNCATE ON "content"."selection_event" FOR EACH STATEMENT EXECUTE FUNCTION "content"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "external_host_event_no_truncate" BEFORE TRUNCATE ON "content"."external_host_event" FOR EACH STATEMENT EXECUTE FUNCTION "content"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "content_change_no_truncate" BEFORE TRUNCATE ON "content"."content_change" FOR EACH STATEMENT EXECUTE FUNCTION "content"."reject_immutable_mutation"();
--> statement-breakpoint
-- The change feed counter and the publication of a variant only move forward, whoever writes.
CREATE FUNCTION "content"."reject_backward_change"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'content change positions and publications only move forward' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "content"."reject_backward_change"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "change_position_forward_only" BEFORE UPDATE ON "content"."change_position" FOR EACH ROW WHEN (NEW."position" < OLD."position") EXECUTE FUNCTION "content"."reject_backward_change"();
--> statement-breakpoint
-- A removed counter would start again from one.
CREATE TRIGGER "change_position_no_removal" BEFORE DELETE OR TRUNCATE ON "content"."change_position" FOR EACH STATEMENT EXECUTE FUNCTION "content"."reject_backward_change"();
--> statement-breakpoint
CREATE TRIGGER "content_variant_forward_only" BEFORE UPDATE ON "content"."content_variant" FOR EACH ROW WHEN (NEW."publication_version" < OLD."publication_version" OR (NEW."publication_state" = 'NEVER_PUBLISHED' AND OLD."publication_state" <> 'NEVER_PUBLISHED')) EXECUTE FUNCTION "content"."reject_backward_change"();
