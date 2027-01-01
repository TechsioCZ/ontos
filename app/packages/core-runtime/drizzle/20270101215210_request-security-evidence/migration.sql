ALTER TABLE "core"."action_invocations" ADD COLUMN "request_evidence" jsonb;--> statement-breakpoint
ALTER TABLE "core"."data_access_events" ADD COLUMN "request_evidence" jsonb;