-- The per-item record of an attempt (#1742, #1739). Rows are written once by the attempt that states them and removed
-- when no Read compares them any more, so the runtime role reads, inserts and deletes and never updates them.
ALTER TABLE "channel_publication"."attempt_item" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."attempt_item" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "channel_publication"."attempt_item" TO "ontos_runtime";
