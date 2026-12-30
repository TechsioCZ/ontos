-- Every governed read asks the whole release history for its own field groups. Without these indexes it parsed every
-- entry of every release, so each deployment made every read slower.
--
-- Fail rather than queue in front of live work: a lock not granted in 5 seconds, or a statement that outlasts 30,
-- rolls the whole migration back. Reads go on during the build; only a publication waits.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
CREATE INDEX "access_catalog_entries_parent_ix" ON "core"."access_catalog_entries" (("entry_json"->>'parentKey'),"catalog_snapshot_id");--> statement-breakpoint
CREATE INDEX "access_catalog_entries_renamed_ix" ON "core"."access_catalog_entries" ("capability_key") WHERE "entry_json"->'lineage'->'renamedFrom' is not null;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
