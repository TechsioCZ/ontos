-- One Tenant's Domain Events commit in the order of their sequence numbers. The database takes the order lock itself, before
-- it draws the number, so every writer follows one rule: an Action, a Worker completion, an accepted invitation, and a
-- container of the previous release that still runs beside this one. No writer locks the Tenant row FOR UPDATE for it.
--
-- 1. KEY SHARE on the Tenant row, the lock the event's foreign key takes anyway, but before the order lock. A lifecycle
--    change holds that row FOR UPDATE and then writes its own event, so the opposite order could deadlock with it.
-- 2. The Tenant's order lock, held to COMMIT.
-- 3. A number drawn under that lock. The column default drew one before this trigger ran; that number is discarded, so
--    the sequence has gaps, which it always permitted.
--
-- Creating the trigger waits for every transaction that already wrote an event and never queues for more than a moment.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE FUNCTION core.order_domain_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  PERFORM 1 FROM core.tenants AS tenant WHERE tenant.tenant_id = NEW.tenant_id FOR KEY SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended('core.domain-event-order:' || NEW.tenant_id::text, 0));
  NEW.tenant_sequence_no := nextval('core.domain_event_tenant_sequence_no_seq'::regclass);
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION core.order_domain_event() FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER core_domain_events_order
BEFORE INSERT ON core.domain_events
FOR EACH ROW EXECUTE FUNCTION core.order_domain_event();
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
