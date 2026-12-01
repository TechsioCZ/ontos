-- A provider block applies to the ORIGINAL endpoint only (#1655 AC5). Two historical snapshots of one contact reference carry no
-- contact revision, so the earlier read took them for one endpoint: a bounce of one blocked the other. `worker_read_handoff_context`
-- only, same signature and grants: the earlier message must also carry the very same original contact evidence (its kind with its
-- snapshot reference or revision). The provider key is deliberately not compared: only a permanent bounce reported by the
-- recipient's mail server blocks, which is a fact about the address whichever account sent to it; a provider's own drop or
-- suppression (DROPPED_BY_PROVIDER) never blocks. Forward only: no earlier migration is changed.
CREATE OR REPLACE FUNCTION "communications"."worker_read_handoff_context"(p_tenant_id uuid, p_intent_id uuid)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM "communications"."assert_worker_scope"(p_tenant_id);
  RETURN QUERY
  SELECT jsonb_build_object('intents', coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'intentId', member."intent_id",
    'slotKey', member."slot_key",
    'providerBlockRef', (
      SELECT latest."observation_id"
      FROM (
        SELECT observation."observation_id", observation."kind"
        FROM "communications"."provider_observations" AS observation
        JOIN "communications"."message_intents" AS earlier
          ON earlier."tenant_id" = observation."tenant_id" AND earlier."intent_id" = observation."intent_id"
        WHERE observation."tenant_id" = member."tenant_id"
          AND member."endpoint_pin" IS NOT NULL
          AND earlier."endpoint_pin" IS NOT NULL
          AND (earlier."endpoint_pin" -> 'contactRef') = (member."endpoint_pin" -> 'contactRef')
          AND (earlier."endpoint_pin" ->> 'channel') = (member."endpoint_pin" ->> 'channel')
          AND (earlier."endpoint_pin" ->> 'contactRevision') IS NOT DISTINCT FROM (member."endpoint_pin" ->> 'contactRevision')
          AND (earlier."original_binding" -> 'originalContact' -> 'evidence')
            IS NOT DISTINCT FROM (member."original_binding" -> 'originalContact' -> 'evidence')
          AND (observation."kind" = 'DELIVERY_PROVEN'
            OR (observation."kind" = 'DELIVERY_FAILED' AND (observation."evidence" ->> 'failureClass') = 'BOUNCED_PERMANENT'))
        ORDER BY observation."recorded_seq" DESC
        LIMIT 1) AS latest
      WHERE latest."kind" = 'DELIVERY_FAILED')))
    ORDER BY member."intent_id"), '[]'::jsonb))
  FROM "communications"."message_intents" AS member
  JOIN "communications"."message_intents" AS self
    ON self."tenant_id" = member."tenant_id" AND self."request_id" = member."request_id" AND self."type_id" = member."type_id"
  WHERE self."tenant_id" = p_tenant_id AND self."intent_id" = p_intent_id;
END;
$$;
