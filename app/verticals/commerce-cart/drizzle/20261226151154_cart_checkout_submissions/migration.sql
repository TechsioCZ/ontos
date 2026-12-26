CREATE TABLE "commerce_cart"."cart_checkout_reviews" (
	"cart_id" uuid,
	"evidence" jsonb NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"review" jsonb NOT NULL,
	"review_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "cart_checkout_reviews_pk" PRIMARY KEY("tenant_id","cart_id"),
	CONSTRAINT "cart_checkout_reviews_shape_ck" CHECK (jsonb_typeof("review") = 'object' and "review"->>'reviewId' = "review_id"::text and octet_length("review"::text) <= 262144 and jsonb_typeof("evidence") = 'array' and jsonb_array_length("evidence") <= 100 and octet_length("evidence"::text) <= 262144)
);
--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_checkout_reviews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_cart"."cart_checkout_submissions" (
	"action_invocation_id" uuid NOT NULL,
	"candidate" jsonb NOT NULL,
	"cart_id" uuid NOT NULL,
	"closing_revision_id" uuid NOT NULL,
	"evidence" jsonb NOT NULL,
	"holder_guest_session_ref" text,
	"holder_principal_id" uuid,
	"legal_entity_id" uuid NOT NULL,
	"order_commitment_time" timestamp with time zone NOT NULL,
	"review" jsonb NOT NULL,
	"review_id" uuid NOT NULL,
	"scope_key" text NOT NULL,
	"source_revision_id" uuid NOT NULL,
	"submission_id" uuid,
	"tenant_id" uuid,
	CONSTRAINT "cart_checkout_submissions_pk" PRIMARY KEY("tenant_id","submission_id"),
	CONSTRAINT "cart_checkout_submissions_cart_uk" UNIQUE("tenant_id","cart_id"),
	CONSTRAINT "cart_checkout_submissions_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "cart_checkout_submissions_review_uk" UNIQUE("tenant_id","review_id"),
	CONSTRAINT "cart_checkout_submissions_holder_ck" CHECK (("holder_principal_id" is not null) <> ("holder_guest_session_ref" is not null) and ("holder_guest_session_ref" is null or char_length("holder_guest_session_ref") between 1 and 300) and char_length("scope_key") between 1 and 1500),
	CONSTRAINT "cart_checkout_submissions_shape_ck" CHECK (jsonb_typeof("review") = 'object' and "review"->>'reviewId' = "review_id"::text and octet_length("review"::text) <= 262144 and jsonb_typeof("evidence") = 'array' and jsonb_array_length("evidence") <= 100 and octet_length("evidence"::text) <= 262144 and jsonb_typeof("candidate") = 'object' and octet_length("candidate"::text) <= 2097152)
);
--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_checkout_submissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_checkout_reviews" ADD CONSTRAINT "cart_checkout_reviews_revision_fk" FOREIGN KEY ("tenant_id","legal_entity_id","cart_id","revision_id") REFERENCES "commerce_cart"."cart_revisions"("tenant_id","legal_entity_id","cart_id","revision_id");--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_checkout_submissions" ADD CONSTRAINT "cart_checkout_submissions_source_fk" FOREIGN KEY ("tenant_id","legal_entity_id","cart_id","source_revision_id") REFERENCES "commerce_cart"."cart_revisions"("tenant_id","legal_entity_id","cart_id","revision_id");--> statement-breakpoint
ALTER TABLE "commerce_cart"."cart_checkout_submissions" ADD CONSTRAINT "cart_checkout_submissions_closing_fk" FOREIGN KEY ("tenant_id","legal_entity_id","cart_id","closing_revision_id") REFERENCES "commerce_cart"."cart_revisions"("tenant_id","legal_entity_id","cart_id","revision_id");--> statement-breakpoint
CREATE POLICY "cart_checkout_reviews_scope_select" ON "commerce_cart"."cart_checkout_reviews" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_cart"."cart_checkout_reviews"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_checkout_reviews"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_checkout_reviews_scope_insert" ON "commerce_cart"."cart_checkout_reviews" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_cart"."cart_checkout_reviews"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_checkout_reviews"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_checkout_reviews_scope_update" ON "commerce_cart"."cart_checkout_reviews" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_cart"."cart_checkout_reviews"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_checkout_reviews"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_cart"."cart_checkout_reviews"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_checkout_reviews"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_checkout_reviews_scope_delete" ON "commerce_cart"."cart_checkout_reviews" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_cart"."cart_checkout_reviews"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_checkout_reviews"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_checkout_submissions_scope_select" ON "commerce_cart"."cart_checkout_submissions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_cart"."cart_checkout_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_checkout_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_checkout_submissions_scope_insert" ON "commerce_cart"."cart_checkout_submissions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_cart"."cart_checkout_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_checkout_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_checkout_submissions_scope_update" ON "commerce_cart"."cart_checkout_submissions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_cart"."cart_checkout_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_checkout_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_cart"."cart_checkout_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_checkout_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "cart_checkout_submissions_scope_delete" ON "commerce_cart"."cart_checkout_submissions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_cart"."cart_checkout_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_cart"."cart_checkout_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
-- A Checkout review is written only on the Cart's current OPEN revision and never moves to another Cart. Writing it is
-- not a Cart change: it creates no revision and moves no inactivity clock. The function stays INVOKER under forced
-- owner RLS and reads only Cart tables.
CREATE FUNCTION commerce_cart.check_cart_checkout_review() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, commerce_cart, pg_temp AS $$
BEGIN
  IF (TG_OP = 'UPDATE' AND (NEW.tenant_id, NEW.legal_entity_id, NEW.cart_id) IS DISTINCT FROM (OLD.tenant_id, OLD.legal_entity_id, OLD.cart_id))
    OR NOT EXISTS (
      SELECT 1 FROM commerce_cart.carts c
        JOIN commerce_cart.cart_revisions r
          ON r.tenant_id = c.tenant_id AND r.legal_entity_id = c.legal_entity_id AND r.cart_id = c.cart_id
            AND r.revision_id = c.current_revision_id
      WHERE c.tenant_id = NEW.tenant_id AND c.legal_entity_id = NEW.legal_entity_id AND c.cart_id = NEW.cart_id
        AND c.current_revision_id = NEW.revision_id AND c.status = 'OPEN' AND r.status = 'OPEN'
    )
  THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A Checkout review names the current OPEN revision of its own Cart';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER cart_checkout_reviews_open_revision BEFORE INSERT OR UPDATE ON commerce_cart.cart_checkout_reviews
  FOR EACH ROW EXECUTE FUNCTION commerce_cart.check_cart_checkout_review();
--> statement-breakpoint
-- A frozen direct submission binds exactly one OPEN source revision and the one closing revision its own Action
-- invocation wrote, for the holder and the Cart Scope the Cart is held in. Its candidate states every source occurrence
-- independently, in order, with the requested quantity and unit unchanged and the resulting quantity the Catalog
-- preparation recorded (else the requested one): no rounding, no merge, no stand-in Principal. A Cart with an approved
-- FINAL_CART_CANDIDATE.v1 has no direct submission; the v1 record and its own trigger stay unchanged.
CREATE FUNCTION commerce_cart.check_cart_checkout_submission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, commerce_cart, pg_temp AS $$
DECLARE
  source commerce_cart.cart_revisions%ROWTYPE;
  closed commerce_cart.cart_revisions%ROWTYPE;
  canonical commerce_cart.carts%ROWTYPE;
  candidate jsonb;
BEGIN
  SELECT * INTO source FROM commerce_cart.cart_revisions
    WHERE tenant_id = NEW.tenant_id AND legal_entity_id = NEW.legal_entity_id
      AND cart_id = NEW.cart_id AND revision_id = NEW.source_revision_id;
  SELECT * INTO closed FROM commerce_cart.cart_revisions
    WHERE tenant_id = NEW.tenant_id AND legal_entity_id = NEW.legal_entity_id
      AND cart_id = NEW.cart_id AND revision_id = NEW.closing_revision_id;
  SELECT * INTO canonical FROM commerce_cart.carts
    WHERE tenant_id = NEW.tenant_id AND legal_entity_id = NEW.legal_entity_id AND cart_id = NEW.cart_id;
  candidate := NEW.candidate;
  IF source.status IS DISTINCT FROM 'OPEN' OR closed.status IS DISTINCT FROM 'CLOSED'
    OR closed.previous_revision_id IS DISTINCT FROM source.revision_id
    OR closed.revision_number IS DISTINCT FROM source.revision_number + 1
    OR closed.action_invocation_id IS DISTINCT FROM NEW.action_invocation_id
    OR canonical.status IS DISTINCT FROM 'CLOSED'
    OR canonical.current_revision_id IS DISTINCT FROM NEW.closing_revision_id
    OR canonical.scope_key IS DISTINCT FROM NEW.scope_key
    OR canonical.creator_principal_id IS DISTINCT FROM NEW.holder_principal_id
    OR canonical.guest_session_ref IS DISTINCT FROM NEW.holder_guest_session_ref
    OR candidate->'cartRef' IS DISTINCT FROM source.encoded_cart->'cartRef'
    OR candidate->'sourceRevision' IS DISTINCT FROM jsonb_build_object('revision', source.revision_number, 'revisionId', source.revision_id)
    OR candidate->'closingRevision' IS DISTINCT FROM jsonb_build_object('revision', closed.revision_number, 'revisionId', closed.revision_id)
    OR jsonb_typeof(candidate->'occurrences') IS DISTINCT FROM 'array'
    OR jsonb_array_length(source.encoded_cart->'entries') NOT BETWEEN 1 AND 500
    OR jsonb_array_length(candidate->'occurrences') IS DISTINCT FROM jsonb_array_length(source.encoded_cart->'entries')
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(source.encoded_cart->'entries') WITH ORDINALITY e(value, position)
        LEFT JOIN commerce_cart.cart_selection_preparations p
          ON p.tenant_id = NEW.tenant_id AND p.cart_id = NEW.cart_id AND p.selection_id::text = e.value->>'selectionId'
      WHERE candidate->'occurrences'->(e.position::int - 1)->>'occurrenceId' IS DISTINCT FROM e.value->>'selectionId'
        OR candidate->'occurrences'->(e.position::int - 1)->'selection' IS DISTINCT FROM e.value->'selection'
        OR candidate->'occurrences'->(e.position::int - 1)->'requested'->>'amount' IS DISTINCT FROM e.value->'quantity'->>'amount'
        OR candidate->'occurrences'->(e.position::int - 1)->'requested'->'unitRef' IS DISTINCT FROM e.value->'quantity'->'unitRef'
        OR candidate->'occurrences'->(e.position::int - 1)->'resulting'->'unitRef' IS DISTINCT FROM e.value->'quantity'->'unitRef'
        OR candidate->'occurrences'->(e.position::int - 1)->'resulting'->>'amount' IS DISTINCT FROM coalesce(p.preparation->>'resultingAmount', e.value->'quantity'->>'amount')
    )
    OR EXISTS (
      SELECT 1 FROM commerce_cart.final_cart_candidates f WHERE f.tenant_id = NEW.tenant_id AND f.cart_id = NEW.cart_id
    )
  THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A Checkout submission must bind one exact closed source revision, its holder and its occurrences';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER cart_checkout_submissions_population_consistency AFTER INSERT ON commerce_cart.cart_checkout_submissions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_cart.check_cart_checkout_submission();
--> statement-breakpoint
-- A submission is evidence of what the customer confirmed and when: the runtime reads and appends it and never changes
-- it. It stays immutable (fail closed): a later ANONYMIZE or DELETE needs Privacy's Disposition Decision (#1781, #1978)
-- and its own reviewed change of this guard. Nothing here claims an erasure.
CREATE TRIGGER cart_checkout_submissions_immutable BEFORE UPDATE OR DELETE ON commerce_cart.cart_checkout_submissions
  FOR EACH ROW EXECUTE FUNCTION commerce_cart.reject_immutable_change();
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE commerce_cart.cart_checkout_reviews TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE commerce_cart.cart_checkout_submissions TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE commerce_cart.cart_checkout_reviews FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE commerce_cart.cart_checkout_submissions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_cart.check_cart_checkout_review() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_cart.check_cart_checkout_submission() FROM PUBLIC;
