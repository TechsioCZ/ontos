ALTER TABLE "demo_merchandise"."market_settings" DROP CONSTRAINT "demo_merchandise_market_currency";--> statement-breakpoint
ALTER TABLE "demo_merchandise"."market_settings" ADD CONSTRAINT "demo_merchandise_market_currency" CHECK ("currency" ~ '^[A-Z]{3}$');
