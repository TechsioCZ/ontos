-- The Tenant's release actor records its one job, the release job core.access-release, as its system workload key
-- (install/release-full-access.ts, RELEASE_ACTOR_WORKLOAD_KEY), and the release steps now refuse one that records none.
-- Release actors written before that record none: record the job on each of them, archived ones included. One release
-- actor per Tenant (core_principals_release_actor_uk), and no module can declare the key, so no other Principal holds
-- it. Every other row is left as it is, nothing is deleted, and running it again changes nothing. Main's
-- 20261218221150_system-principal-workload-required requires a key on every system principal, so this must have run
-- on a database before that migration reaches it.
UPDATE "core"."principals" SET "system_workload_key" = 'core.access-release'
WHERE "platform_role" = 'access_release_actor' AND "kind" = 'system' AND "system_workload_key" IS NULL;
