ALTER TABLE "commerce_cart"."carts" ADD COLUMN "inactivity_class" text DEFAULT 'RETAIL' NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_cart"."carts" ADD COLUMN "last_intent_change_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_cart"."carts" ADD COLUMN "status" text DEFAULT 'OPEN' NOT NULL;--> statement-breakpoint
-- The backfill is the one change of these columns the identity and consistency guards must not see; they are enabled
-- again below, before any runtime write, with the identity guard that names the columns a Cart may still change.
ALTER TABLE "commerce_cart"."carts" DISABLE TRIGGER USER;--> statement-breakpoint
-- Existing Carts take their class from the holder and scope key, their status from the head revision, and the head
-- revision's own time as the last change of purchase intent: never earlier than the true one, so no Cart is closed early.
UPDATE "commerce_cart"."carts" AS cart SET
	"inactivity_class" = CASE
		WHEN cart."guest_session_ref" IS NOT NULL THEN 'GUEST'
		WHEN cart."scope_key" LIKE '%|12:COUNTERPARTY|%' THEN 'COUNTERPARTY'
		ELSE 'RETAIL'
	END,
	"status" = head."status",
	"last_intent_change_at" = (head."encoded_cart"->>'recordedAt')::timestamptz
FROM "commerce_cart"."cart_revisions" AS head
WHERE head."tenant_id" = cart."tenant_id" AND head."cart_id" = cart."cart_id" AND head."revision_id" = cart."current_revision_id";--> statement-breakpoint
ALTER TABLE "commerce_cart"."carts" ENABLE TRIGGER USER;--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_cart.guard_cart_head_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, commerce_cart, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'carts' THEN
    IF to_jsonb(NEW)->>'open_scope_key' IS NOT NULL AND to_jsonb(NEW)->>'open_scope_key' IS DISTINCT FROM to_jsonb(OLD)->>'open_scope_key' THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Cart open scope can only be released';
    END IF;
    IF to_jsonb(OLD)->>'status' = 'CLOSED' AND to_jsonb(NEW)->>'status' IS DISTINCT FROM 'CLOSED' THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'A CLOSED Cart never reopens';
    END IF;
    IF NEW.last_intent_change_at < OLD.last_intent_change_at THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'The last change of purchase intent never moves back';
    END IF;
  END IF;
  IF (to_jsonb(NEW) - CASE WHEN TG_TABLE_NAME = 'carts' THEN ARRAY['current_revision_id', 'open_scope_key', 'status', 'last_intent_change_at'] ELSE ARRAY['revision_id'] END) IS DISTINCT FROM (to_jsonb(OLD) - CASE WHEN TG_TABLE_NAME = 'carts' THEN ARRAY['current_revision_id', 'open_scope_key', 'status', 'last_intent_change_at'] ELSE ARRAY['revision_id'] END) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Cart identity and preparation context are immutable';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE INDEX "carts_open_inactivity_idx" ON "commerce_cart"."carts" ("tenant_id","legal_entity_id","inactivity_class","last_intent_change_at","cart_id") WHERE "status" = 'OPEN';--> statement-breakpoint
ALTER TABLE "commerce_cart"."carts" ADD CONSTRAINT "carts_status_ck" CHECK ("status" in ('OPEN', 'CLOSED'));--> statement-breakpoint
ALTER TABLE "commerce_cart"."carts" ADD CONSTRAINT "carts_inactivity_class_ck" CHECK ("inactivity_class" in ('COUNTERPARTY', 'GUEST', 'RETAIL'));