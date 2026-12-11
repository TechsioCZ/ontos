-- Existing staff entries used JavaScript Date milliseconds. Start existing Projects above that entire range.
ALTER TABLE "projects"."projects" ADD COLUMN "revision" bigint DEFAULT 8640000000000001 NOT NULL;
--> statement-breakpoint
ALTER TABLE "projects"."projects" ALTER COLUMN "revision" SET DEFAULT 1;
