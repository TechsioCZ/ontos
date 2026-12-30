-- The purposes of an address are looked up by the address; without this every such read scans the whole table.
-- Bound both the wait for the table and the time the build can hold up writers.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE INDEX "party_contact_point_purposes_contact_idx" ON "party"."party_contact_point_purposes" ("tenant_id","contact_point_id");--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
