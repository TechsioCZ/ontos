-- Main widened the kind in 20261201155203_access-declaration-changed, which demo never applied. Main's catalog diff
-- (#2249) records a changed declaration meaning as its own kind. Widening the list cannot fail on existing rows.
ALTER TABLE "core"."access_change_items" DROP CONSTRAINT "access_change_items_kind_ck", ADD CONSTRAINT "access_change_items_kind_ck" CHECK ("kind" in ('new', 'renamed', 'split', 'removed', 'risk_changed', 'declaration_changed'));
