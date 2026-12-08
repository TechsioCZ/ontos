ALTER TABLE "commerce_auth"."communication_issuance" ADD COLUMN "released_content_digest" text;--> statement-breakpoint
ALTER TABLE "commerce_auth"."user" DROP COLUMN "verification_possible_submissions";--> statement-breakpoint
ALTER TABLE "commerce_auth"."user" DROP COLUMN "verification_refused_submissions";--> statement-breakpoint
ALTER TABLE "commerce_auth"."user" DROP COLUMN "verification_send_claimed";