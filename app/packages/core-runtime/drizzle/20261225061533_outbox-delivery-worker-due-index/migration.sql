-- A claim walks its own worker's pending deliveries in due order. The index on the due time alone goes in the same step:
-- beside the new one, PostgreSQL led a quiet worker through every other worker's queue when its statistics were old. The
-- previous release reads as much without it as with it, because its claim finds the queue by worker and status.
--
-- Fail rather than queue in front of live work: a lock not granted in 5 seconds, or a statement that outlasts 30,
-- rolls the whole migration back.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
-- DROP INDEX needs this lock. Taken first, no claim can hold a row while it waits for the index build. Claims and
-- completions wait until the commit.
LOCK TABLE "core"."outbox_deliveries" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
CREATE INDEX "core_outbox_deliveries_worker_due_idx" ON "core"."outbox_deliveries" ("worker_key","available_at") WHERE "status" = 'pending';--> statement-breakpoint
DROP INDEX "core"."core_outbox_deliveries_pending_idx";--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
