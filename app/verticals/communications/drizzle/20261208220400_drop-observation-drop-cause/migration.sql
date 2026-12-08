-- AD-5 (T3-27): the #1402 owner contract no longer names a drop cause. A drop by the provider's own suppression list is a
-- DROPPED_BY_PROVIDER like any other; the provider's subtype stays in the provider's own evidence. Rows written since
-- 20261205124136 keep their failure class and lose only `dropCause`, so the closed evidence check of 20261119175110 holds
-- again. The append-only guard is lifted for this one rewrite only, as `seal-source-provisioning-locations` does.
ALTER TABLE "communications"."provider_observations" DROP CONSTRAINT "communications_observations_evidence_ck";
--> statement-breakpoint
ALTER TABLE "communications"."provider_observations" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "communications"."provider_observations" DISABLE TRIGGER "communications_observations_append_only";
--> statement-breakpoint
UPDATE "communications"."provider_observations" SET "evidence" = "evidence" - 'dropCause' WHERE "evidence" ? 'dropCause';
--> statement-breakpoint
ALTER TABLE "communications"."provider_observations" ENABLE TRIGGER "communications_observations_append_only";
--> statement-breakpoint
ALTER TABLE "communications"."provider_observations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "communications"."provider_observations" ADD CONSTRAINT "communications_observations_evidence_ck" CHECK (jsonb_typeof("evidence") = 'object' and ("evidence" - array['basis', 'failureClass', 'kind']) = '{}'::jsonb and "evidence" ->> 'kind' = "kind" and ("evidence" ->> 'basis') in ('PROVIDER_EVENT', 'RECONCILIATION') and (("kind" = 'DELIVERY_FAILED') = (("evidence" ->> 'failureClass') is not null)) and ("kind" <> 'DELIVERY_FAILED' or ("evidence" ->> 'failureClass') in ('BOUNCED_PERMANENT', 'BOUNCED_TRANSIENT', 'DROPPED_BY_PROVIDER')));
