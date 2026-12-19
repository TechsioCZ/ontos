CREATE TABLE "channel_publication"."attempt_item" (
	"attempt_id" uuid,
	"change" text,
	"detail" text,
	"digest" text,
	"effect" text,
	"fact" text,
	"item_key" text NOT NULL,
	"list" text NOT NULL,
	"position" integer,
	"reason" text,
	"target_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "attempt_item_pk" PRIMARY KEY("tenant_id","attempt_id","position"),
	CONSTRAINT "attempt_item_list_ck" CHECK ("list" in ('listed', 'ended', 'collisions', 'fieldNotes', 'ineligible', 'missing', 'unmatchedRules', 'withheld', 'withoutLastmod')),
	CONSTRAINT "attempt_item_effect_ck" CHECK ("effect" in ('HELD_BACK', 'NOTE', 'SETTING')),
	CONSTRAINT "attempt_item_change_ck" CHECK ("change" in ('NEW', 'CHANGED', 'UNCHANGED', 'ENDED', 'UNVERIFIED')),
	CONSTRAINT "attempt_item_shape_ck" CHECK (("effect" is null) = ("list" in ('listed', 'ended')) and ("effect" is null) = ("change" is not null) and ("effect" is null) = ("reason" is null)),
	CONSTRAINT "attempt_item_key_ck" CHECK (length("item_key") between 1 and 2000),
	CONSTRAINT "attempt_item_position_ck" CHECK ("position" >= 0)
);
--> statement-breakpoint
ALTER TABLE "channel_publication"."attempt_item" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "attempt_item_key_idx" ON "channel_publication"."attempt_item" ("tenant_id","attempt_id","item_key");--> statement-breakpoint
CREATE INDEX "attempt_item_group_idx" ON "channel_publication"."attempt_item" ("tenant_id","attempt_id","effect","reason");--> statement-breakpoint
CREATE INDEX "attempt_item_target_idx" ON "channel_publication"."attempt_item" ("tenant_id","target_id");--> statement-breakpoint
ALTER TABLE "channel_publication"."attempt_item" ADD CONSTRAINT "attempt_item_attempt_fk" FOREIGN KEY ("tenant_id","attempt_id") REFERENCES "channel_publication"."generation_attempt"("tenant_id","id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "attempt_item_tenant_select" ON "channel_publication"."attempt_item" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("channel_publication"."attempt_item"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "attempt_item_tenant_insert" ON "channel_publication"."attempt_item" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("channel_publication"."attempt_item"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "attempt_item_tenant_update" ON "channel_publication"."attempt_item" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("channel_publication"."attempt_item"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("channel_publication"."attempt_item"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "attempt_item_tenant_delete" ON "channel_publication"."attempt_item" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("channel_publication"."attempt_item"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);