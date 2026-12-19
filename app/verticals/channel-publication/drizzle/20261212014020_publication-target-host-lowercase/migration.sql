-- The domain's site host is lower case, so the database refuses another spelling of a scope.
ALTER TABLE "channel_publication"."publication_target" ADD CONSTRAINT "publication_target_host_lowercase_ck" CHECK ("site_host" = lower("site_host"));--> statement-breakpoint
-- The second statement changes nothing in the database: the part-name check already carries this expression. The
-- Drizzle snapshot of `lifecycle-artifact-bounds` recorded an earlier length bound, and this restates the check so the
-- snapshot and the schema agree again.
ALTER TABLE "channel_publication"."revision_artifact" DROP CONSTRAINT "revision_artifact_name_chars_ck", ADD CONSTRAINT "revision_artifact_name_chars_ck" CHECK ("name" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$');