-- Every source write looks its own record up; without these it reads every decision, receipt and Party of the tenant.
-- Locks: each ADD COLUMN rewrites its table under ACCESS EXCLUSIVE, DROP INDEX takes ACCESS EXCLUSIVE without a scan,
-- and CREATE INDEX blocks writes (SHARE). All are held to the end of the migration transaction, so apply it between
-- imports. Rewrite and index build measured 0.3 s for 13,500 decisions and 54,000 receipts.
ALTER TABLE "party"."party_match_decisions" ADD COLUMN "source_record_id" text GENERATED ALWAYS AS (jsonb_path_query_first("evidence_evaluation", '$.evidence[*] ? (@.kind == "CLIENT_SOURCE_ASSERTION").recordId') #>> '{}') STORED;--> statement-breakpoint
ALTER TABLE "party"."party_source_effect_receipts" ADD COLUMN "source_record_id" text GENERATED ALWAYS AS ("source_reference" ->> 'recordId') STORED;--> statement-breakpoint
DROP INDEX "party"."party_parties_current_name_idx";--> statement-breakpoint
CREATE INDEX "party_parties_current_name_idx" ON "party"."parties" ("tenant_id","current_display_name");--> statement-breakpoint
CREATE INDEX "party_corrections_contact_idx" ON "party"."party_corrections" ("tenant_id","contact_point_id") WHERE "contact_point_id" is not null;--> statement-breakpoint
CREATE INDEX "party_match_decisions_source_record_idx" ON "party"."party_match_decisions" ("tenant_id","source_record_id") WHERE "source_record_id" is not null;--> statement-breakpoint
CREATE INDEX "party_source_effect_receipts_source_record_idx" ON "party"."party_source_effect_receipts" ("tenant_id","source_record_id");