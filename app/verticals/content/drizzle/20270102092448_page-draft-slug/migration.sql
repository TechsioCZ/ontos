ALTER TABLE "content"."content_variant" ADD COLUMN "draft_slug" text;
GRANT UPDATE ("draft_slug") ON TABLE "content"."content_variant" TO "ontos_runtime";
