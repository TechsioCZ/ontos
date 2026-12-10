-- OntOS Search writes the shared Core Search document format, not the demo's former v2 payloads (retired by the
-- previous migration), so the document check is the shared foundation's again.
ALTER TABLE "core"."search_index_entries" DROP CONSTRAINT "core_search_index_entries_document_ck";--> statement-breakpoint
ALTER TABLE "core"."search_index_entries" ADD CONSTRAINT "core_search_index_entries_document_ck" CHECK ("core"."search_index_entries"."deleted" or (length(btrim("core"."search_index_entries"."title")) > 0 and length("core"."search_index_entries"."title") <= 300 and length("core"."search_index_entries"."body_text") <= 40000));
