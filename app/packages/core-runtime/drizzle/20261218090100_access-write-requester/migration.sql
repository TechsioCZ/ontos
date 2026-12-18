-- Main added this column in 20261211223024_access-write-requester, which demo never applied.
-- Who asked for an access write is a fact of its own beside the executor and the subject. Null means nobody is
-- on record for the change (every row written before this column), never that the executor or subject asked.

ALTER TABLE "core"."access_write_provenance" ADD COLUMN "requester_principal_id" uuid;
