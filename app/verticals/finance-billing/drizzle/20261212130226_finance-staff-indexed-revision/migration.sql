ALTER TABLE "finance_billing"."finance_states" ADD COLUMN "staff_indexed_revision" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- Every existing ledger is filled by the staff search first build; only later worker saves need a catch-up.
UPDATE "finance_billing"."finance_states" SET "staff_indexed_revision" = "revision";
