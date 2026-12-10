CREATE SCHEMA "commerce_search";
--> statement-breakpoint
CREATE TABLE "commerce_search"."gateway_assertion_redemptions" (
	"audience" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"issuer" text NOT NULL,
	"jti" uuid NOT NULL,
	CONSTRAINT "commerce_search_gateway_redemptions_identity_uk" UNIQUE("issuer","audience","jti")
);
--> statement-breakpoint
CREATE INDEX "commerce_search_gateway_redemptions_expiry_idx" ON "commerce_search"."gateway_assertion_redemptions" ("expires_at");
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."gateway_assertion_redemptions" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT USAGE ON SCHEMA "commerce_search" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "commerce_search"."gateway_assertion_redemptions" TO ontos_runtime;
