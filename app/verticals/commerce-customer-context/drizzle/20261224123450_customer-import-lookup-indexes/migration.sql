-- What a customer import looks up by profile, found by an index instead of a read of the whole company.
--
-- CREATE INDEX takes a SHARE lock on saved_addresses: address writes wait until this migration commits, reads do not.
-- It runs in the migration transaction, so it cannot be concurrent; a hundred thousand addresses take well under a
-- second. Replacing a routine locks no table.
-- Fail rather than queue in front of live work: a lock not granted in 5 seconds, or a statement that outlasts 30,
-- rolls the whole migration back.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
CREATE INDEX "ccc_saved_addresses_profile_idx" ON "commerce_customer_context"."saved_addresses" ("tenant_id","legal_entity_id","customer_profile_id");
--> statement-breakpoint
-- A resource reference is text and a stored identity is a uuid. Comparing the stored uuid as text cannot use its index,
-- and row security never offers such a comparison to one. A reference that is no uuid names no row.
CREATE FUNCTION commerce_customer_context.resource_uuid(p_resource_id text) RETURNS uuid
LANGUAGE plpgsql STABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
BEGIN
  IF pg_input_is_valid(p_resource_id, 'uuid') THEN
    RETURN p_resource_id::uuid;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.resource_uuid(text) FROM PUBLIC;
--> statement-breakpoint
DO $migration$
DECLARE
  v_change record;
  v_definition text;
BEGIN
  FOR v_change IN
    SELECT * FROM (VALUES
      ('add_saved_address',
       'profile.customer_profile_id::text = p_profile_resource_id',
       'profile.customer_profile_id = commerce_customer_context.resource_uuid(p_profile_resource_id)'),
      ('update_saved_address',
       'profile.customer_profile_id::text = p_profile_resource_id',
       'profile.customer_profile_id = commerce_customer_context.resource_uuid(p_profile_resource_id)'),
      ('remove_saved_address',
       'profile.customer_profile_id::text = p_profile_resource_id',
       'profile.customer_profile_id = commerce_customer_context.resource_uuid(p_profile_resource_id)'),
      ('inspect_price_group_profile',
       'profile.customer_profile_id::text = p_profile_id',
       'profile.customer_profile_id = commerce_customer_context.resource_uuid(p_profile_id)'),
      ('assign_price_group',
       'profile.customer_profile_id::text = p_profile_id',
       'profile.customer_profile_id = commerce_customer_context.resource_uuid(p_profile_id)'),
      ('bind_price_group_assignment_compatibility_evidence',
       'assignment.customer_price_group_assignment_id::text = p_assignment_id',
       'assignment.customer_price_group_assignment_id = commerce_customer_context.resource_uuid(p_assignment_id)'),
      ('read_price_group_assignment_compatibility_evidence',
       'assignment.customer_price_group_assignment_id::text = p_assignment_id',
       'assignment.customer_price_group_assignment_id = commerce_customer_context.resource_uuid(p_assignment_id)'),
      ('record_customer_price_group_assignment_receipt',
       'a.customer_price_group_assignment_id::text=p_receipt->''assignmentRef''->>''resourceId''',
       'a.customer_price_group_assignment_id=commerce_customer_context.resource_uuid(p_receipt->''assignmentRef''->>''resourceId'')')
    ) AS changes(routine_name, scanned, indexed)
  LOOP
    SELECT pg_catalog.pg_get_functiondef(routine.oid)
      INTO STRICT v_definition
      FROM pg_catalog.pg_proc AS routine
     WHERE routine.pronamespace = 'commerce_customer_context'::pg_catalog.regnamespace
       AND routine.proname = v_change.routine_name;
    IF pg_catalog.array_length(pg_catalog.string_to_array(v_definition, v_change.scanned), 1) <> 2 THEN
      RAISE EXCEPTION 'Commerce Customer Context routine % does not match the expected deployed contract',
        v_change.routine_name USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(v_definition, v_change.scanned, v_change.indexed);
  END LOOP;
END;
$migration$;
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
