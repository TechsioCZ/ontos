CREATE SCHEMA "availability";
--> statement-breakpoint
CREATE TABLE "availability"."gateway_assertion_redemptions" (
	"audience" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"issuer" text NOT NULL,
	"jti" uuid NOT NULL,
	"redeemed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "availability_gateway_redemptions_identity_uk" UNIQUE("issuer","audience","jti")
);
--> statement-breakpoint
CREATE INDEX "availability_gateway_redemptions_expiry_idx" ON "availability"."gateway_assertion_redemptions" ("expires_at");--> statement-breakpoint
GRANT USAGE ON SCHEMA "availability" TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "availability"."gateway_assertion_redemptions" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "availability"."gateway_assertion_redemptions" TO ontos_runtime;
