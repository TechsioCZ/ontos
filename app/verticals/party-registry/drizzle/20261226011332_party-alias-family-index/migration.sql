SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
CREATE INDEX "party_aliases_canonical_idx" ON "party"."party_aliases" ("tenant_id","canonical_party_id");
