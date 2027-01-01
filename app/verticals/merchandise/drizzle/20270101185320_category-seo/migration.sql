SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "demo_merchandise"."categories" ADD COLUMN "seo_description" text;--> statement-breakpoint
ALTER TABLE "demo_merchandise"."categories" ADD COLUMN "seo_title" text;