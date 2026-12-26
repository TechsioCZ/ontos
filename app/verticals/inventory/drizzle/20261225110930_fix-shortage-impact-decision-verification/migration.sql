-- `GREATEST` is a SQL expression, not a function of `pg_catalog`: `pg_catalog.greatest(...)` made every evaluation of the
-- decision-set check fail with "function pg_catalog.greatest(numeric, integer) does not exist", so no determinate
-- Reservation shortage impact could ever commit (and no Stock Correction with it). The check is otherwise unchanged.
CREATE OR REPLACE FUNCTION "inventory"."verify_reservation_shortage_impact_decisions"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, inventory
AS $$
DECLARE
  impact "inventory"."reservation_shortage_impacts"%ROWTYPE;
  stored_count integer;
BEGIN
  SELECT stored.*
  INTO impact
  FROM "inventory"."reservation_shortage_impacts" AS stored
  WHERE stored.tenant_id = NEW.tenant_id
    AND stored.change_kind = NEW.change_kind
    AND stored.change_id = NEW.change_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      CONSTRAINT = 'inventory_reservation_shortage_impacts_exact_decisions_ck',
      MESSAGE = 'Reservation shortage decisions require one exact parent impact';
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO stored_count
  FROM "inventory"."reservation_shortage_impact_decisions" AS decision
  WHERE decision.tenant_id = impact.tenant_id
    AND decision.change_kind = impact.change_kind
    AND decision.change_id = impact.change_id;

  IF stored_count IS DISTINCT FROM impact.decision_count
    OR (
      impact.status = 'DETERMINATE'
      AND (
        EXISTS (
          SELECT 1
          FROM "inventory"."reservation_shortage_impact_decisions" AS decision
          WHERE decision.tenant_id = impact.tenant_id
            AND decision.change_kind = impact.change_kind
            AND decision.change_id = impact.change_id
            AND (
              decision.decision NOT IN ('HONORABLE', 'SHORTAGE')
              OR decision.priority_ordinal IS NULL
              OR decision.affected_amount IS NULL
            )
        )
        OR (
          SELECT pg_catalog.count(DISTINCT decision.priority_ordinal)
          FROM "inventory"."reservation_shortage_impact_decisions" AS decision
          WHERE decision.tenant_id = impact.tenant_id
            AND decision.change_kind = impact.change_kind
            AND decision.change_id = impact.change_id
        ) IS DISTINCT FROM impact.decision_count
        OR (
          SELECT coalesce(pg_catalog.min(decision.priority_ordinal), 1)
          FROM "inventory"."reservation_shortage_impact_decisions" AS decision
          WHERE decision.tenant_id = impact.tenant_id
            AND decision.change_kind = impact.change_kind
            AND decision.change_id = impact.change_id
        ) IS DISTINCT FROM 1
        OR (
          SELECT coalesce(pg_catalog.max(decision.priority_ordinal), 0)
          FROM "inventory"."reservation_shortage_impact_decisions" AS decision
          WHERE decision.tenant_id = impact.tenant_id
            AND decision.change_kind = impact.change_kind
            AND decision.change_id = impact.change_id
        ) IS DISTINCT FROM impact.decision_count
        OR (
          SELECT pg_catalog.count(DISTINCT decision.rank_issued_at)
          FROM "inventory"."reservation_shortage_impact_decisions" AS decision
          WHERE decision.tenant_id = impact.tenant_id
            AND decision.change_kind = impact.change_kind
            AND decision.change_id = impact.change_id
        ) IS DISTINCT FROM impact.decision_count
        OR EXISTS (
          SELECT 1
          FROM (
            SELECT
              decision.decision,
              decision.priority_ordinal,
              pg_catalog.row_number() OVER (
                ORDER BY decision.rank_issued_at, decision.confirmation_id
              ) AS expected_ordinal,
              pg_catalog.sum(decision.affected_amount) OVER (
                ORDER BY decision.priority_ordinal
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
              ) AS cumulative_amount
            FROM "inventory"."reservation_shortage_impact_decisions" AS decision
            WHERE decision.tenant_id = impact.tenant_id
              AND decision.change_kind = impact.change_kind
              AND decision.change_id = impact.change_id
          ) AS ordered
          WHERE ordered.priority_ordinal IS DISTINCT FROM ordered.expected_ordinal
            OR ordered.decision IS DISTINCT FROM CASE
              WHEN ordered.cumulative_amount
                <= GREATEST(impact.available_amount - impact.fenced_amount, 0)
              THEN 'HONORABLE'
              ELSE 'SHORTAGE'
            END
        )
      )
    )
    OR (
      impact.status = 'INDETERMINATE'
      AND (
        impact.decision_count < 2
        OR EXISTS (
          SELECT 1
          FROM "inventory"."reservation_shortage_impact_decisions" AS decision
          WHERE decision.tenant_id = impact.tenant_id
            AND decision.change_kind = impact.change_kind
            AND decision.change_id = impact.change_id
            AND (
              decision.decision IS DISTINCT FROM 'ORDER_UNRESOLVABLE'
              OR decision.priority_ordinal IS NOT NULL
              OR decision.affected_amount IS NOT NULL
            )
        )
        OR (
          SELECT pg_catalog.count(DISTINCT decision.rank_issued_at)
          FROM "inventory"."reservation_shortage_impact_decisions" AS decision
          WHERE decision.tenant_id = impact.tenant_id
            AND decision.change_kind = impact.change_kind
            AND decision.change_id = impact.change_id
        ) >= impact.decision_count
      )
    )
  THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      CONSTRAINT = 'inventory_reservation_shortage_impacts_exact_decisions_ck',
      MESSAGE = 'Reservation shortage decisions must exactly cover the authoritative rank without gaps or skips';
  END IF;

  RETURN NULL;
END;
$$;
