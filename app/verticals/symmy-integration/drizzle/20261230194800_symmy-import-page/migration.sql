-- Bound both the wait for the table and the time the build can hold up writers.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE INDEX "symmy_import_jobs_page_ix" ON "symmy_integration"."import_jobs" ("tenant_id","legal_entity_id","admitted_at","job_id");--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
