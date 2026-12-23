-- A combined upgrade reaches 20261218221150 before demo's 20261219215346 release-actor backfill.
-- The platform role identifies the release job, including for an archived Tenant. Never change a recorded key.
UPDATE "core"."principals" SET "system_workload_key" = 'core.access-release'
WHERE "kind" = 'system' AND "platform_role" = 'access_release_actor' AND "system_workload_key" IS NULL;
--> statement-breakpoint
-- 20261127100100 deliberately skipped archived enrollments. Require both the original enrollment name and
-- its revoked binding: the Symmy executor can also have held other workloads. Unknown principals must still
-- fail the following constraint rather than being assigned a guessed identity.
WITH "declared" ("workload_key") AS (
  VALUES ('integration.symmy.execute-symmy-job'), ('commerce.inventory.source-provision'), ('core.media.integrity')
)
UPDATE "core"."principals" AS p SET "system_workload_key" = d."workload_key"
FROM "declared" AS d
WHERE p."kind" = 'system' AND p."platform_role" IS NULL AND p."status" = 'archived'
  AND p."system_workload_key" IS NULL AND p."display_name" = 'System workload ' || d."workload_key"
  AND EXISTS (
    SELECT 1 FROM "core"."access_workload_bindings" AS b
    WHERE b."tenant_id" = p."tenant_id" AND b."principal_id" = p."principal_id"
      AND b."workload_key" = d."workload_key" AND b."status" = 'revoked'
  );
