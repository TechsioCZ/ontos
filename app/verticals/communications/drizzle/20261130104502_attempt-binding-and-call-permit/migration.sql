CREATE TABLE "communications"."delivery_attempt_bindings" (
	"account_ref" text NOT NULL,
	"attempt_id" uuid,
	"bound_at" timestamp with time zone NOT NULL,
	"configuration_ref" text NOT NULL,
	"content_digest" text NOT NULL,
	"digest_key_ref" text NOT NULL,
	"environment" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"intent_id" uuid NOT NULL,
	"provider_key" text NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "communications_attempt_bindings_pk" PRIMARY KEY("tenant_id","attempt_id"),
	CONSTRAINT "communications_attempt_bindings_account_ck" CHECK ("account_ref" ~ '^[A-Za-z0-9._-]{1,64}$' and "environment" ~ '^[A-Za-z0-9._-]{1,64}$'),
	CONSTRAINT "communications_attempt_bindings_identity_ck" CHECK ("provider_key" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$' and "configuration_ref" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$' and "idempotency_key" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$' and "content_digest" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$' and "digest_key_ref" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$')
);
--> statement-breakpoint
ALTER TABLE "communications"."delivery_attempt_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "communications"."delivery_attempt_calls" (
	"attempt_id" uuid,
	"authorized_at" timestamp with time zone NOT NULL,
	"intent_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "communications_attempt_calls_pk" PRIMARY KEY("tenant_id","attempt_id")
);
--> statement-breakpoint
ALTER TABLE "communications"."delivery_attempt_calls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "communications"."delivery_attempt_bindings" ADD CONSTRAINT "communications_attempt_bindings_attempt_fk" FOREIGN KEY ("tenant_id","intent_id","attempt_id") REFERENCES "communications"."delivery_attempts"("tenant_id","intent_id","attempt_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "communications"."delivery_attempt_calls" ADD CONSTRAINT "communications_attempt_calls_attempt_fk" FOREIGN KEY ("tenant_id","intent_id","attempt_id") REFERENCES "communications"."delivery_attempts"("tenant_id","intent_id","attempt_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "delivery_attempt_bindings_select" ON "communications"."delivery_attempt_bindings" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("communications"."delivery_attempt_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "delivery_attempt_bindings_insert" ON "communications"."delivery_attempt_bindings" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("communications"."delivery_attempt_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "delivery_attempt_bindings_update" ON "communications"."delivery_attempt_bindings" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("communications"."delivery_attempt_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("communications"."delivery_attempt_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "delivery_attempt_bindings_delete" ON "communications"."delivery_attempt_bindings" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("communications"."delivery_attempt_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "delivery_attempt_calls_select" ON "communications"."delivery_attempt_calls" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("communications"."delivery_attempt_calls"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "delivery_attempt_calls_insert" ON "communications"."delivery_attempt_calls" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("communications"."delivery_attempt_calls"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "delivery_attempt_calls_update" ON "communications"."delivery_attempt_calls" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("communications"."delivery_attempt_calls"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("communications"."delivery_attempt_calls"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "delivery_attempt_calls_delete" ON "communications"."delivery_attempt_calls" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("communications"."delivery_attempt_calls"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);