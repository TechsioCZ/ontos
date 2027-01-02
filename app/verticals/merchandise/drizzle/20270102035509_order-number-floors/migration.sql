-- Adds one column with a constant default: no row is rewritten and no order number changes.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "demo_merchandise"."catalog_heads" ADD COLUMN "order_number_floors" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
-- Whoever writes the column, a floor never sinks and never disappears.
CREATE FUNCTION "demo_merchandise"."keep_order_number_floors"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  series text;
  floor_number text;
BEGIN
  FOR series, floor_number IN SELECT key, value FROM jsonb_each_text(OLD.order_number_floors) LOOP
    IF coalesce((NEW.order_number_floors ->> series)::bigint, -1) < floor_number::bigint THEN
      RAISE EXCEPTION 'The order number floor of % can only rise from %', series, floor_number
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "demo_merchandise"."keep_order_number_floors"() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER "keep_order_number_floors"
  BEFORE UPDATE OF "order_number_floors" ON "demo_merchandise"."catalog_heads"
  FOR EACH ROW EXECUTE FUNCTION "demo_merchandise"."keep_order_number_floors"();--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;
