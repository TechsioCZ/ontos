-- T2-3 / AD-6: External Obligation evidence is typed (ACKNOWLEDGEMENT | APPROVAL | EXECUTION_EFFECT) and an obligation may name
-- the owner Privacy handed it to. A reference stored before this migration was never typed, so nothing proves it was an effect:
-- it becomes an ACKNOWLEDGEMENT with no issuer, target or time. An ACHIEVED or PARTIAL obligation that held only such
-- references can no longer state an effect: it moves, as one visible revision, to INDETERMINATE and must be evidenced again.
-- The number of such obligations is reported as a NOTICE.
-- The table forces row level security and its policies name only the runtime role, so the migration role (the owner, without
-- BYPASSRLS) would see no row: the count and both UPDATEs would report 0 and leave every legacy obligation untyped. Forcing is
-- lifted for this migration only and restored at its end, as the communications migration 20261208220400 does.
ALTER TABLE "privacy"."external_obligations" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $$
DECLARE
  untyped_effect_count integer;
BEGIN
  SELECT count(*) INTO untyped_effect_count
  FROM "privacy"."external_obligations"
  WHERE "obligation_record" ? 'evidenceRefs'
    AND "obligation_record"->>'executionStatus' IN ('ACHIEVED', 'PARTIAL');
  RAISE NOTICE 'privacy.external_obligations: % ACHIEVED/PARTIAL obligation(s) held only untyped evidence and become INDETERMINATE', untyped_effect_count;
END $$;
--> statement-breakpoint
UPDATE "privacy"."external_obligations" AS obligation
SET
  "obligation_record" = (obligation."obligation_record" - 'evidenceRefs')
    || jsonb_build_object(
      'evidence',
      coalesce(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'issuerRef', NULL,
              'kind', 'ACKNOWLEDGEMENT',
              'observedAt', NULL,
              'ref', legacy.ref,
              'targetRef', NULL
            )
            ORDER BY legacy.position
          )
          FROM jsonb_array_elements_text(obligation."obligation_record"->'evidenceRefs') WITH ORDINALITY AS legacy(ref, position)
        ),
        '[]'::jsonb
      ),
      'responsibleOwnerRef', NULL
    )
WHERE obligation."obligation_record" ? 'evidenceRefs'
  AND obligation."obligation_record"->>'executionStatus' NOT IN ('ACHIEVED', 'PARTIAL');
--> statement-breakpoint
UPDATE "privacy"."external_obligations" AS obligation
SET
  "obligation_record" = (obligation."obligation_record" - 'evidenceRefs')
    || jsonb_build_object(
      'evidence',
      coalesce(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'issuerRef', NULL,
              'kind', 'ACKNOWLEDGEMENT',
              'observedAt', NULL,
              'ref', legacy.ref,
              'targetRef', NULL
            )
            ORDER BY legacy.position
          )
          FROM jsonb_array_elements_text(obligation."obligation_record"->'evidenceRefs') WITH ORDINALITY AS legacy(ref, position)
        ),
        '[]'::jsonb
      ),
      'executionStatus', 'INDETERMINATE',
      'reason', 'Was ' || (obligation."obligation_record"->>'executionStatus')
        || ', recorded before evidence was typed: no execution effect evidence proves the stated effect'
        || coalesce('. Earlier reason: ' || (obligation."obligation_record"->>'reason'), ''),
      'responsibleOwnerRef', NULL,
      'revision', obligation."revision" + 1,
      'updatedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ),
  "revision" = obligation."revision" + 1,
  "status" = 'INDETERMINATE',
  "updated_at" = now()
WHERE obligation."obligation_record" ? 'evidenceRefs'
  AND obligation."obligation_record"->>'executionStatus' IN ('ACHIEVED', 'PARTIAL');
--> statement-breakpoint
ALTER TABLE "privacy"."external_obligations" FORCE ROW LEVEL SECURITY;
