-- A tenant-scoped start has no session company. Only its own newly inserted Attempt may
-- receive the registration, with the seller admitted by the Action and its original actor.
DROP FUNCTION commerce_customer_context.write_retail_enrollment_registration(uuid, uuid, text);
--> statement-breakpoint
CREATE FUNCTION commerce_customer_context.write_retail_enrollment_registration(
  p_tenant_id uuid, p_attempt_id uuid, p_seller_id uuid, p_actor_id uuid, p_originator_id uuid, p_registration text
) RETURNS TABLE(written boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
DECLARE
  selected_company uuid := nullif(current_setting('ontos.legal_entity_id', true), '')::uuid;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
     OR (selected_company IS NOT NULL AND selected_company IS DISTINCT FROM p_seller_id) THEN
    RAISE EXCEPTION 'verified enrollment scope mismatch' USING ERRCODE = '42501';
  END IF;
  UPDATE commerce_customer_context.portal_enrollment_attempts AS attempt
     SET retail_registration = p_registration::jsonb
   WHERE attempt.tenant_id = p_tenant_id AND attempt.portal_enrollment_attempt_id = p_attempt_id
     AND attempt.journey = 'RETAIL_SELF_ENROLLMENT' AND attempt.target_legal_entity_id = p_seller_id
     AND attempt.created_by_principal_id = p_actor_id AND attempt.originator_action_invocation_id = p_originator_id
     -- Updating an older row can also change xmin. Its creation time must belong to this transaction too.
     AND attempt.xmin = pg_current_xact_id()::xid AND attempt.created_at = transaction_timestamp()
     AND attempt.revision = 1 AND attempt.state = 'IN_PROGRESS'
     AND attempt.last_owner_invocation_id = p_originator_id
     AND p_registration IS NOT NULL
     AND (attempt.retail_registration IS NULL OR attempt.retail_registration = p_registration::jsonb);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'retail registration does not match the original enrollment' USING ERRCODE = '23514';
  END IF;
  RETURN QUERY SELECT true;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.write_retail_enrollment_registration(uuid, uuid, uuid, uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.write_retail_enrollment_registration(uuid, uuid, uuid, uuid, uuid, text) TO ontos_runtime;
