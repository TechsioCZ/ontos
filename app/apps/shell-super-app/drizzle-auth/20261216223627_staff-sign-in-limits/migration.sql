CREATE TABLE "auth"."staff_sign_in_limits" (
	"subject_digest" text PRIMARY KEY,
	"attempts" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "auth_staff_sign_in_limits_expiry_idx" ON "auth"."staff_sign_in_limits" ("expires_at");