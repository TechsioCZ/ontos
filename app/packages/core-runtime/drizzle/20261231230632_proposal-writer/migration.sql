ALTER TABLE "core"."media_proposal_images" ADD COLUMN "settled_writer_hash" text;--> statement-breakpoint
ALTER TABLE "core"."media_proposal_images" DROP CONSTRAINT "core_media_proposal_images_lifecycle_ck", ADD CONSTRAINT "core_media_proposal_images_lifecycle_ck" CHECK (("execution_invocation_id" is null) = ("reader_id" is null) and
      ("reader_id" is null or ("proposal_id" is not null and "released_at" is null)) and
      (("released_at" is not null and "proposal_id" is null) = ("settled_writer_hash" is not null)) and
      ("settled_writer_hash" is null or "settled_writer_hash" ~ '^[0-9a-f]{64}$'));